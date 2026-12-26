import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";

import { Client, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { mcpPhaseBudgetRecovery } from "../../dist/config/mcpStartupBudgets.js";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";
import { completeEvidenceClient } from "./complete-evidence.mjs";
import { createOwnedMcpStdioTransport } from "./owned-mcp-stdio.mjs";

const RSS_SAMPLE_INTERVAL_MS = 10;
const MAXIMUM_PROFILE_BUFFER_BYTES = 2 * 1_024 * 1_024;
const MAXIMUM_PROFILE_MODULES = 10_000;

async function withStartupClient(
  { name, command, args, environment, onStderr },
  probe,
) {
  const transport = await createOwnedMcpStdioTransport(
    {
      command,
      arguments: args,
      hostEnvironment: getDefaultEnvironment(),
      env: environment,
      expectedCommand: null,
      sweepTokenOwnedProcesses: true,
    },
    onStderr,
  );
  const client = completeEvidenceClient(new Client({ name, version: "1.0.0" }));
  return withVerifierCleanup(
    () => probe(client, transport),
    [() => client.close(), () => transport.close()],
  );
}

export async function measureMcpStartup({
  command,
  args,
  environment,
  policy,
}) {
  return withStartupClient(
    { name: "package-startup-probe", command, args, environment },
    async (client, transport) => {
      const rss = createLinuxRssSampler(() => transport.pid);
      const startedAt = performance.now();
      const firstCatalog = armFirstCatalogDeadline(
        policy.firstCatalog,
        startedAt,
      );
      try {
        rss.start();
        await awaitPhaseWithinFirstCatalog(
          policy.initialize,
          firstCatalog,
          (timeout) => client.connect(transport, { timeout }),
        );
        const initializedAt = performance.now();
        const tools = await awaitPhaseWithinFirstCatalog(
          policy.toolsList,
          firstCatalog,
          (timeout) =>
            client.listTools(undefined, {
              timeout,
            }),
        );
        const listedAt = performance.now();
        rss.stop();
        const measurement = {
          process_started_to_initialized_ms: elapsed(startedAt, initializedAt),
          initialized_to_tools_list_ms: elapsed(initializedAt, listedAt),
          process_started_to_tools_list_ms: elapsed(startedAt, listedAt),
          listed_tool_count: tools.tools.length,
          rss: rss.result(),
        };
        assertStartupBudgets(measurement, policy);
        return measurement;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        const stderr = transport.diagnostics()?.stderr ?? "";
        throw new Error(
          `packaged MCP startup probe failed: ${detail}${stderr.length === 0 ? "" : `\n${stderr}`}`,
          { cause },
        );
      } finally {
        firstCatalog.clear();
        rss.stop();
      }
    },
  );
}

export async function profileMcpModuleLoading({
  command,
  args,
  environment,
  policy,
  packageName,
}) {
  const profile = createEsmModuleProfileCollector(packageName);
  const decoder = new StringDecoder("utf8");
  return withStartupClient(
    {
      name: "package-module-profile",
      command,
      args,
      environment: { ...environment, NODE_DEBUG: "esm" },
      onStderr(chunk) {
        if (typeof chunk === "string") profile.append(chunk);
        else if (Buffer.isBuffer(chunk)) profile.append(decoder.write(chunk));
      },
    },
    async (client, transport) => {
      await withPhaseBudget(policy.doctor, () =>
        client.connect(transport, {
          timeout: policy.doctor.milliseconds,
        }),
      );
      await withPhaseBudget(policy.toolsList, () =>
        client.listTools(undefined, {
          timeout: policy.toolsList.milliseconds,
        }),
      );
      return profile.result();
    },
  );
}

export const parseLinuxVmRssBytes = (status) => {
  const match = /^VmRSS:[ \t]+(\d+)[ \t]+kB[ \t]*$/mu.exec(status);
  if (match === null) return null;
  const bytes = Number(match[1]) * 1_024;
  return Number.isSafeInteger(bytes) ? bytes : null;
};

export const createEsmModuleProfileCollector = (packageName = "rea-agents") => {
  const modules = new Set();
  let buffer = "";
  let skipping = false;
  let bufferedBytes = 0;
  let debugLines = 0;
  let truncated = false;
  const consume = (line) => {
    if (line.startsWith("ESM ")) debugLines += 1;
    for (const match of line.matchAll(/file:\/\/\/[^\s'",}\])]+/gu)) {
      if (modules.has(match[0])) continue;
      if (modules.size >= MAXIMUM_PROFILE_MODULES) {
        truncated = true;
        break;
      }
      modules.add(match[0]);
    }
  };
  return {
    append(chunk) {
      // Bound one unfinished diagnostic line, independent of transport chunking.
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf("\n", start);
        if (!skipping) {
          const part = chunk.slice(start, end < 0 ? chunk.length : end);
          bufferedBytes += Buffer.byteLength(part);
          if (bufferedBytes > MAXIMUM_PROFILE_BUFFER_BYTES) {
            truncated = true;
            skipping = true;
            buffer = "";
          } else buffer += part;
        }
        if (end < 0) break;
        if (!skipping) consume(buffer);
        buffer = "";
        skipping = false;
        bufferedBytes = 0;
        start = end + 1;
      }
    },
    result() {
      if (buffer.length > 0) {
        consume(buffer);
        bufferedBytes = 0;
        buffer = "";
      }
      const values = [...modules];
      const packageSegment = `/node_modules/${packageName}/`;
      return {
        supported: true,
        method: "node-debug-esm",
        unique_file_modules: values.length,
        unique_package_modules: values.filter((value) =>
          value.includes(packageSegment),
        ).length,
        unique_dependency_modules: values.filter(
          (value) =>
            value.includes("/node_modules/") && !value.includes(packageSegment),
        ).length,
        debug_lines: debugLines,
        truncated,
      };
    },
  };
};

const createLinuxRssSampler = (pid) => {
  if (process.platform !== "linux")
    return {
      start() {},
      stop() {},
      result: () => ({
        supported: false,
        method: null,
        peak_bytes: null,
      }),
    };
  let peakBytes = null;
  let timer;
  const sample = () => {
    const currentPid = pid();
    if (currentPid === null) return;
    try {
      const current = parseLinuxVmRssBytes(
        readFileSync(`/proc/${String(currentPid)}/status`, "utf8"),
      );
      if (current !== null && (peakBytes === null || current > peakBytes))
        peakBytes = current;
    } catch {
      // The short-lived child may exit between resolving its PID and reading.
    }
  };
  return {
    start() {
      sample();
      timer = setInterval(sample, RSS_SAMPLE_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      sample();
    },
    result: () => ({
      supported: true,
      method: "linux-proc-status-vmrss-sampled",
      peak_bytes: peakBytes,
    }),
  };
};

const withPhaseBudget = async (budget, operation) => {
  try {
    return await operation();
  } catch (cause) {
    if (
      !(cause instanceof SdkError) ||
      cause.code !== SdkErrorCode.RequestTimeout
    )
      throw cause;
    throw new Error(`${cause.message} ${mcpPhaseBudgetRecovery(budget)}`, {
      cause,
    });
  }
};

const firstCatalogBudgetExceeded = (budget) =>
  new Error(
    `packaged MCP exceeded the first-catalog phase budget. ${mcpPhaseBudgetRecovery(budget)}`,
  );

const armFirstCatalogDeadline = (budget, startedAt) => {
  const deadline = startedAt + budget.milliseconds;
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(
      resolve,
      Math.max(1, Math.ceil(deadline - performance.now())),
    );
  });
  return {
    budget,
    deadline,
    expired,
    clear() {
      clearTimeout(timer);
    },
  };
};

const phaseRequestTimeout = (phase, deadline) => {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return 0;
  return Math.max(1, Math.min(phase.milliseconds, Math.ceil(remaining)));
};

const awaitPhaseWithinFirstCatalog = async (phase, firstCatalog, operation) => {
  const timeout = phaseRequestTimeout(phase, firstCatalog.deadline);
  if (timeout === 0) throw firstCatalogBudgetExceeded(firstCatalog.budget);
  const remaining = firstCatalog.deadline - performance.now();
  const budget = remaining < phase.milliseconds ? firstCatalog.budget : phase;
  const pending = withPhaseBudget(budget, () => operation(timeout)).then(
    (value) => ({ kind: "fulfilled", value }),
    (cause) => ({ kind: "rejected", cause }),
  );
  const outcome = await Promise.race([
    pending,
    firstCatalog.expired.then(() => ({ kind: "expired" })),
  ]);
  if (outcome.kind === "expired")
    throw firstCatalogBudgetExceeded(firstCatalog.budget);
  if (outcome.kind === "rejected") throw outcome.cause;
  return outcome.value;
};

const assertStartupBudgets = (measurement, policy) => {
  if (
    measurement.process_started_to_initialized_ms >
    policy.initialize.milliseconds
  )
    throw new Error(
      `packaged MCP exceeded the initialize phase budget. ${mcpPhaseBudgetRecovery(policy.initialize)}`,
    );
  if (measurement.initialized_to_tools_list_ms > policy.toolsList.milliseconds)
    throw new Error(
      `packaged MCP exceeded the tools/list phase budget. ${mcpPhaseBudgetRecovery(policy.toolsList)}`,
    );
  if (
    measurement.process_started_to_tools_list_ms >
    policy.firstCatalog.milliseconds
  )
    throw firstCatalogBudgetExceeded(policy.firstCatalog);
};

const elapsed = (startedAt, completedAt) =>
  Math.round((completedAt - startedAt) * 100) / 100;

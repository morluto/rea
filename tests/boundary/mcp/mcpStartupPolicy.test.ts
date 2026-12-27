import { describe, expect, it, vi } from "vitest";

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setInterval } from "node:timers/promises";
import { performance } from "node:perf_hooks";

import { Client } from "@modelcontextprotocol/client";
import * as verifier from "../../../scripts/lib/owned-mcp-stdio.mjs";
import { createPackageVerifierCommands } from "../../../scripts/lib/verify-package-commands.mjs";

import { settledCause } from "../../support/lifecycleHarness.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { testWaitDeadline } from "../../support/testWait.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../../../src/domain/analysisResourceLimits.js";

import {
  createEsmModuleProfileCollector,
  measureMcpStartup,
  parseLinuxVmRssBytes,
  profileMcpModuleLoading,
} from "../../../scripts/lib/mcp-startup-probe.mjs";
import {
  resolveMcpStartupBudgets,
  type McpPhaseBudget,
} from "../../../src/config/mcpStartupBudgets.js";
import { mcpDoctorDeadlineRecovery } from "../../../src/config/mcpStartupPolicy.js";

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const expectPhaseText = (text: string, budget: McpPhaseBudget) => {
  expect(text).toContain(budget.setting);
  expect(text).toContain(budget.phase);
  expect(text).toContain(`${String(budget.milliseconds)} ms`);
  expect(text).toContain(`source ${budget.source}`);
  expect(text).toContain(`default ${String(budget.defaultMilliseconds)} ms`);
  expect(text).toContain(`floor ${String(budget.floorMilliseconds)} ms`);
  expect(text).toContain(`maximum ${String(budget.maximumMilliseconds)} ms`);
  expect(text).toContain("then restart REA");
};

const expectThrownBudget = async (
  pending: Promise<unknown>,
  budget: McpPhaseBudget,
): Promise<string> => {
  const failure = await settledCause(pending);
  expect(failure).toBeInstanceOf(Error);
  const message = errorMessage(failure);
  expectPhaseText(message, budget);
  return message;
};

describe("MCP startup policy", () => {
  it("distinguishes the doctor budget from Codex client guidance", () => {
    const budget = resolveMcpStartupBudgets({}).doctor;
    const doctor = mcpDoctorDeadlineRecovery(budget);
    expectPhaseText(doctor, budget);
    expect(doctor).toContain(
      "Codex startup_timeout_sec of 30 seconds is client guidance",
    );
    expect(doctor).toContain(
      "REA does not enforce that figure as this deadline",
    );
  });

  it("parses Linux resident memory without accepting other fields", () => {
    expect(
      parseLinuxVmRssBytes("Name:\tnode\nVmRSS:\t  12345 kB\nThreads:\t7\n"),
    ).toBe(12_641_280);
    expect(parseLinuxVmRssBytes("VmRSS:\n123 kB\n")).toBeNull();
    expect(parseLinuxVmRssBytes("VmRSS: 9999999999999999 kB\n")).toBeNull();
    expect(parseLinuxVmRssBytes("VmSize:\t12345 kB\n")).toBeNull();
  });

  it("profiles unique file-backed ESM modules without retaining paths", () => {
    const collector = createEsmModuleProfileCollector();
    collector.append(
      "ESM 1: Storing file:///opt/node_modules/rea-agents/dist/main.js\n" +
        "ESM 1: Translating StandardModule file:///opt/node_modules/rea-agents/dist/main.js\n" +
        "ESM 1: Storing file:///opt/rea/node_modules/zod/index.js",
    );

    expect(collector.result()).toEqual({
      supported: true,
      method: "node-debug-esm",
      unique_file_modules: 2,
      unique_package_modules: 1,
      unique_dependency_modules: 1,
      debug_lines: 3,
      truncated: false,
    });
  });
});

const refusalChild = resolve("tests/fixtures/verifier-mcp-failure.mjs");
const probeChild = resolve("tests/fixtures/mcpStartupProbeChild.mjs");

const probePolicy = (
  overrides: Partial<{
    initializeBudgetMs: number;
    toolsListBudgetMs: number;
    firstCatalogBudgetMs: number;
    doctorDeadlineMs: number;
  }> = {},
) => {
  const generous = 30_000;
  return resolveMcpStartupBudgets({
    REA_MCP_INITIALIZE_BUDGET_MS: String(
      overrides.initializeBudgetMs ?? generous,
    ),
    REA_MCP_TOOLS_LIST_BUDGET_MS: String(
      overrides.toolsListBudgetMs ?? generous,
    ),
    REA_MCP_FIRST_CATALOG_BUDGET_MS: String(
      overrides.firstCatalogBudgetMs ?? generous,
    ),
    REA_MCP_DOCTOR_DEADLINE_MS: String(overrides.doctorDeadlineMs ?? generous),
  });
};

it("counts a module once across split and intact UTF-8 writes", async () => {
  const diagnostic = Buffer.from(
    "ESM 1: Storing file:///opt/node_modules/fixture-package/café.mjs\n",
  );
  const split = diagnostic.indexOf(0xc3) + 1;
  const create = verifier.createOwnedMcpStdioTransport;
  const factory = vi
    .spyOn(verifier, "createOwnedMcpStdioTransport")
    .mockImplementationOnce(async (options) => {
      options.onStderr?.(diagnostic.subarray(0, split));
      options.onStderr?.(diagnostic.subarray(split));
      options.onStderr?.(diagnostic);
      return create(options);
    });

  try {
    const profile = await profileMcpModuleLoading({
      command: process.execPath,
      args: [probeChild],
      environment: { ...process.env, REA_MCP_PROBE_MODE: "serve" },
      policy: probePolicy(),
      packageName: "fixture-package",
    });
    expect(profile.unique_package_modules).toBe(1);
    expect(profile.truncated).toBe(false);
  } finally {
    factory.mockRestore();
  }
});

it("counts early module lines and keeps late diagnostics from owned probe children", async () => {
  const probe = {
    command: process.execPath,
    args: [probeChild],
    policy: probePolicy(),
  };
  const environment = {
    ...process.env,
    REA_PROCESS_RUN_ID: "fixture-unowned",
    REA_MCP_PROBE_SPLIT_DIAGNOSTIC: "1",
  };
  const profile = await profileMcpModuleLoading({
    ...probe,
    environment: { ...environment, REA_MCP_PROBE_MODE: "serve" },
    packageName: "fixture-package",
  });
  expect(profile.unique_package_modules).toBe(1);
  expect(profile.truncated).toBe(false);

  await expect(
    measureMcpStartup({
      ...probe,
      environment: { ...environment, REA_MCP_PROBE_MODE: "fail" },
    }),
  ).rejects.toThrow("file:///opt/node_modules/fixture-package/café.mjs");
});

describe.each([
  { name: "startup timing", run: measureMcpStartup },
  { name: "module profile", run: profileMcpModuleLoading },
])("$name cleanup", ({ run }) => {
  it.each(["initialize", "discovery"])(
    "owns and closes the verifier when %s fails",
    async (mode) => {
      const folder = await createTestTempDirectory("rea-startup-owner-");
      const ownership = join(folder, "ownership.txt");
      const exit = join(folder, "exit.txt");
      await expect(
        run({
          command: process.execPath,
          args: [refusalChild],
          environment: {
            REA_TEST_FAILURE_MODE: mode,
            REA_TEST_OWNERSHIP_MARKER: ownership,
            REA_TEST_EXIT_MARKER: exit,
          },
          policy: probePolicy(),
          packageName: "fixture-package",
        }),
      ).rejects.toThrow(`intentional ${mode} failure`);
      expect(await readFile(exit, "utf8")).toBe("exited");
      expect(await readFile(ownership, "utf8")).toBe("owned");
    },
  );

  it.each(["success", "failure"] as const)(
    "keeps and retries each close failure after %s",
    async (outcome) => {
      const released = vi.fn(async () => {});
      const commands = await createPackageVerifierCommands({
        workspace: {
          path: await createTestTempDirectory("rea-retry-package-"),
          close: released,
        },
      });
      const primary = new Error("connection failed");
      const clientFailure = new Error("client cleanup failed");
      const transportFailure = new Error("transport cleanup failed");
      const connect = vi.spyOn(Client.prototype, "connect");
      if (outcome === "failure") connect.mockRejectedValueOnce(primary);
      else connect.mockResolvedValueOnce(undefined);
      const list = vi
        .spyOn(Client.prototype, "listTools")
        .mockResolvedValue({ tools: [] });
      const clientClose = vi.spyOn(Client.prototype, "close");
      if (outcome === "success")
        clientClose.mockRejectedValueOnce(clientFailure);
      else
        clientClose.mockImplementationOnce(() => {
          throw clientFailure;
        });
      const transport = await verifier.createOwnedMcpStdioTransport({
        command: process.execPath,
        arguments: [probeChild],
      });
      const factory = vi
        .spyOn(verifier, "createOwnedMcpStdioTransport")
        .mockResolvedValueOnce(transport);
      const transportClose = vi
        .spyOn(transport, "close")
        .mockRejectedValueOnce(transportFailure);
      try {
        const failure = await settledCause(
          run({
            command: process.execPath,
            args: [probeChild],
            environment: {},
            commands,
            policy: probePolicy(),
            packageName: "fixture-package",
          }),
        );
        expect(clientClose).toHaveBeenCalledOnce();
        expect(transportClose).toHaveBeenCalledOnce();
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) throw failure;
        expect(failure.errors.slice(-2)).toEqual([
          clientFailure,
          transportFailure,
        ]);
        if (outcome === "success") {
          expect(failure.errors).toHaveLength(2);
          expect(failure.cause).toBeUndefined();
          expect(list).toHaveBeenCalledOnce();
        } else {
          expect(failure.errors).toHaveLength(3);
          expect(failure.cause).toBe(failure.errors[0]);
          if (run === measureMcpStartup)
            expect(failure.cause).toMatchObject({ cause: primary });
          else expect(failure.cause).toBe(primary);
          expect(list).not.toHaveBeenCalled();
        }
        expect(released).not.toHaveBeenCalled();
        await commands.close();
        expect(clientClose).toHaveBeenCalledTimes(2);
        expect(transportClose).toHaveBeenCalledTimes(2);
        expect(released).toHaveBeenCalledOnce();
      } finally {
        factory.mockRestore();
        transportClose.mockRestore();
        clientClose.mockRestore();
        list.mockRestore();
        connect.mockRestore();
        await commands.close();
      }
    },
  );
});

describe("packaged MCP startup probe failures", () => {
  it("names the initialize budget when that phase times out", async () => {
    const budgetMs = 200;
    const policy = probePolicy({ initializeBudgetMs: budgetMs });
    await expectThrownBudget(
      measureMcpStartup({
        command: process.execPath,
        args: [probeChild],
        environment: { ...process.env, REA_MCP_PROBE_MODE: "hang" },
        policy,
      }),
      policy.initialize,
    );
  });

  it("names the tools/list budget when that phase times out", async () => {
    const budgetMs = 200;
    const policy = probePolicy({ toolsListBudgetMs: budgetMs });
    await expectThrownBudget(
      measureMcpStartup({
        command: process.execPath,
        args: [probeChild],
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: "initialize-then-hang",
        },
        policy,
      }),
      policy.toolsList,
    );
  });

  it("does not add timeout guidance to an unrelated startup failure", async () => {
    try {
      await measureMcpStartup({
        command: process.execPath,
        args: [probeChild],
        environment: { ...process.env, REA_MCP_PROBE_MODE: "fail" },
        policy: probePolicy(),
      });
      throw new Error("expected the unrelated probe failure");
    } catch (cause) {
      const message = errorMessage(cause);
      expect(message).toContain("unrelated probe failure");
      expect(message).not.toContain("expected the unrelated probe failure");
      for (const budget of Object.values(probePolicy()))
        expect(message).not.toContain(budget.setting);
    }
  });

  it("names the doctor deadline when module profiling cannot initialize", async () => {
    const budgetMs = 200;
    const policy = probePolicy({ doctorDeadlineMs: budgetMs });
    await expectThrownBudget(
      profileMcpModuleLoading({
        command: process.execPath,
        args: [probeChild],
        environment: { ...process.env, REA_MCP_PROBE_MODE: "hang" },
        policy,
        packageName: "rea-agents",
      }),
      policy.doctor,
    );
  });

  it("names the tools/list budget when module profiling passes initialize", async () => {
    const budgetMs = 200;
    const policy = probePolicy({ toolsListBudgetMs: budgetMs });
    await expectThrownBudget(
      profileMcpModuleLoading({
        command: process.execPath,
        args: [probeChild],
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: "initialize-then-hang",
        },
        policy,
        packageName: "rea-agents",
      }),
      policy.toolsList,
    );
  });

  it("keeps a remote tools/list refusal separate from a module-profile deadline", async () => {
    const message = "upstream catalog cache timed out before this connection";
    const policy = probePolicy();
    await expect(
      profileMcpModuleLoading({
        command: process.execPath,
        args: [probeChild],
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: "refuse-list",
          REA_MCP_PROBE_ERROR_MESSAGE: message,
        },
        policy,
        packageName: "rea-agents",
      }),
    ).rejects.toMatchObject({ code: -32601, message });
  });
});

describe("packaged MCP first-catalog budget while a phase is pending", () => {
  it.each([
    [
      "initialize",
      "hang",
      { initializeBudgetMs: MAX_NODE_TIMER_DELAY_MS },
      "REA_MCP_INITIALIZE_BUDGET_MS",
    ],
    [
      "tools/list",
      "initialize-then-hang",
      { toolsListBudgetMs: MAX_NODE_TIMER_DELAY_MS },
      "REA_MCP_TOOLS_LIST_BUDGET_MS",
    ],
  ] as const)(
    "stops a pending %s at the first-catalog budget",
    async (method, mode, phaseOverride, phaseSetting) => {
      const root = await createTestTempDirectory("rea-mcp-startup-");
      const marker = "pending-request";
      const path = join(root, marker);
      const policy = probePolicy({
        ...phaseOverride,
        firstCatalogBudgetMs: 800,
      });
      const readiness = new AbortController();
      const signal = AbortSignal.any([
        readiness.signal,
        AbortSignal.timeout(testWaitDeadline()),
      ]);
      const pendingMethod = (async () => {
        for await (const _ of setInterval(20, undefined, { signal })) {
          const requested = await readFile(path, {
            encoding: "utf8",
            signal,
          }).catch((cause: unknown) => {
            if (
              cause instanceof Error &&
              "code" in cause &&
              cause.code === "ENOENT"
            )
              return "";
            throw cause;
          });
          if (requested.length > 0) return requested;
        }
        return undefined;
      })();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => Date.now());
      const operation = measureMcpStartup({
        command: process.execPath,
        args: [probeChild],
        environment: {
          ...process.env,
          REA_MCP_PROBE_MODE: mode,
          REA_MCP_PROBE_READY_PATH: path,
        },
        policy,
      });
      const settled = settledCause(operation);
      try {
        expect(await Promise.race([pendingMethod, settled])).toBe(method);
        await vi.advanceTimersByTimeAsync(policy.firstCatalog.milliseconds);
        const message = await expectThrownBudget(
          operation,
          policy.firstCatalog,
        );
        expect(message).not.toContain(phaseSetting);
      } finally {
        readiness.abort();
        await vi.advanceTimersByTimeAsync(policy.firstCatalog.milliseconds);
        await settled;
        clock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("returns the catalog when every phase finishes inside its budget", async () => {
    const measurement = await measureMcpStartup({
      command: process.execPath,
      args: [probeChild],
      environment: { ...process.env, REA_MCP_PROBE_MODE: "serve" },
      policy: probePolicy(),
    });
    expect(measurement.listed_tool_count).toBe(0);
    expect(measurement.process_started_to_initialized_ms).toBeGreaterThan(0);
    expect(measurement.process_started_to_tools_list_ms).toBeGreaterThan(0);
    expect(measurement.process_started_to_tools_list_ms).toBeLessThan(30_000);
  });
});

it("keeps complete diagnostic lines in a chunk larger than the line budget", () => {
  const collector = createEsmModuleProfileCollector();
  collector.append(
    "ESM 1: Storing file:///opt/node_modules/rea-agents/main.js\n" +
      "x".repeat(2 * 1024 * 1024) +
      "\nESM 2: file:///dep.js",
  );
  const first = collector.result();
  expect(first).toMatchObject({
    unique_file_modules: 2,
    unique_package_modules: 1,
    debug_lines: 2,
    truncated: false,
  });
  expect(collector.result()).toEqual(first);
});

it("discards the rest of an oversized UTF-8 diagnostic before resuming", () => {
  const collector = createEsmModuleProfileCollector();
  collector.append("界".repeat(700000));
  collector.append("file:///discarded.js\nESM 2: file:///kept.js\n");
  expect(collector.result()).toMatchObject({
    unique_file_modules: 1,
    debug_lines: 1,
    truncated: true,
  });
});

it("does not report lost modules for a repeat at the unique URL limit", () => {
  const collector = createEsmModuleProfileCollector();
  collector.append(
    Array.from({ length: 10000 }, (_, index) => `file:///${index}.js\n`).join(
      "",
    ),
  );
  collector.append("file:///0.js\n");
  expect(collector.result().truncated).toBe(false);
  collector.append("file:///new.js\n");
  expect(collector.result().truncated).toBe(true);
});

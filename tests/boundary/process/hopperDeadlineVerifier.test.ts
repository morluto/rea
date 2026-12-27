import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";

const entry = new URL(
  "../../../scripts/verify-real-hopper-deadlines.mjs",
  import.meta.url,
).href;

const modules = {
  "node:os": 'export const platform = () => probe.platform ?? "darwin";',
  "../dist/application/BinaryTargetResolver.js":
    "export const parseBinaryTarget = async () => ({ ok: true, value: {} });",
  "../dist/resources/ArtifactResourceScope.js": String.raw`
    export class ArtifactResourceScope {
      async close() {
        process.stderr.write("profile close\n");
        if (probe.cleanupFails) throw new Error("profile cleanup refused");
      }
    }
  `,
  "../dist/resources/AnalysisCleanupLease.js":
    "export const AnalysisCleanupLease = {};",
  "../dist/hopper/HopperAnalysisProfile.js":
    "export const resolveHopperAnalysisProfile = async () => ({ ok: true, value: { profile: { parameters: { loader: { arguments: [] } } } } });",
  "../dist/hopper/BridgeLauncher.js":
    "export class HopperApplicationLauncher {}",
  "../dist/hopper/HopperProviderMetadata.js":
    "export const HOPPER_PROVIDER_IDENTITY = {};",
  "./lib/real-hopper-fixture.mjs":
    "export const loadRealHopperFixtureTargets = async () => ({ primary: { path: probe.source } });",
  "../dist/hopper/HopperSessionValues.js":
    "export const HOPPER_SHUTDOWN_TIMEOUT_MS = 15;",
  "../dist/hopper/HopperClient.js": String.raw`
    const success = (value) => ({ ok: true, value });
    const timeout = (providerState, operation, requestId) => ({
      ok: false,
      error: { _tag: "HopperTimeoutError", providerState, operation, requestId },
    });
    export class HopperClient {
      activity = null;
      async callTool(operation) {
        switch (operation) {
          case "list_procedures": return success([{ address: "0x1000" }]);
          case "comment": return success("unchanged");
          case "set_comment": return timeout("not_started", operation, 5);
          case "analyze_function": {
            if (probe.mode === "completed") return success({});
            if (probe.mode === "not dispatched") return timeout("not_started", operation, 8);
            if (["matching", "foreign", "other operation", "waiting"].includes(probe.mode)) {
              this.activity = {
                requestId: probe.mode === "foreign" ? 9 : 8,
                operation: probe.mode === "other operation" ? "different_operation" : operation,
                callerState: probe.mode === "waiting" ? "waiting" : "timed_out",
              };
            }
            return timeout("busy", operation, 8);
          }
          case "health":
            process.stderr.write("restart-capable health\n");
            this.activity = null;
            return success({});
          default: throw new Error("unexpected bridge call " + operation);
        }
      }
      async callToolIfReady(operation, _arguments, { signal } = {}) {
        if (operation !== "health") throw new Error("unexpected ready call");
        process.stderr.write("ready health\n");
        if (probe.unready) return undefined;
        if (probe.healthStalls) {
          if (signal === undefined) throw new Error("missing health deadline");
          const { setTimeout } = await import("node:timers/promises");
          try {
            await setTimeout(1_000, undefined, { signal });
          } catch (error) {
            return { ok: false, error };
          }
          throw new Error("health probe outlived its deadline");
        }
        if (!probe.keepsActivity) this.activity = null;
        return success({});
      }
      requestActivity() { return this.activity; }
      async close() {
        process.stderr.write("client close\n");
        return success(null);
      }
    }
  `,
};

const runner = String.raw`
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";

const { modules, ...probe } = JSON.parse(process.argv[1]);
const println = console.log;
console.log = (message) => {
  if (readdirSync(probe.root).some((name) => name.startsWith("rea-hopper-deadlines-")))
    process.stderr.write("report before fixture release\n");
  println(message);
};

const prelude = "const probe = " + JSON.stringify(probe) + ";";
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== probe.entry) return next(specifier, context);
    if (Object.hasOwn(modules, specifier)) {
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(prelude + modules[specifier]),
      };
    }
    if (specifier.startsWith("../dist/"))
      throw new Error("uncontrolled verifier dependency " + specifier);
    return next(specifier, context);
  },
});
await import(probe.entry);
`;

const runVerifier = async (
  processes: TestProcesses,
  mode: string,
  flags: {
    readonly platform?: NodeJS.Platform;
    readonly unready?: boolean;
    readonly cleanupFails?: boolean;
    readonly keepsActivity?: boolean;
    readonly healthStalls?: boolean;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-hopper-verifier-proof-");
  const source = join(root, "synthetic-input");
  await writeFile(source, "fixture bytes");
  const result = await processes.run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      runner,
      JSON.stringify({ mode, root, source, entry, modules, ...flags }),
    ],
    { env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root } },
  );
  const retained = (await readdir(root)).filter((name) =>
    name.startsWith("rea-hopper-deadlines-"),
  );
  return { ...result, retained };
};

processTest(
  "refuses other platforms before running the Hopper deadline checks",
  async ({ processes }) => {
    const result = await runVerifier(processes, "matching", {
      platform: "linux",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("This lane requires native macOS Hopper");
    expect(result.stderr).not.toContain("client close");
    expect(result.retained).toEqual([]);
  },
);

processTest.for([
  ["completed", "completed_within_deadline", false, "not_observed"],
  ["not dispatched", "not_dispatched", false, "not_observed"],
  ["already drained", "caller_timed_out", null, "not_observed"],
  ["foreign", "caller_timed_out", null, "not_observed"],
  ["other operation", "caller_timed_out", null, "not_observed"],
  ["waiting", "caller_timed_out", null, "not_observed"],
  ["matching", "caller_timed_out", true, "passed"],
] as const)(
  "reports the observed deadline recovery for %s",
  async (
    [mode, activeAnalysis, timedOutRequestRetained, sameBridgeRecovery],
    { processes },
  ) => {
    const result = await runVerifier(processes, mode);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      expiredNativeMutations: "not_applied",
      delayedProgress: "deadline_enforced",
      activeAnalysis,
      timedOutRequestRetained,
      sameBridgeRecovery,
      lateReplyRecovery: "not_observed",
      nativeInterruption: "not_observed",
      cleanShutdown: true,
    });
    expect(
      result.stderr.match(
        /^(?:ready health|restart-capable health|client close|profile close|report before fixture release)$/gmu,
      ),
    ).toEqual(["ready health", "client close", "profile close"]);
    expect(result.retained).toEqual([]);
  },
);

processTest(
  "refuses to claim recovery when only a restart can reach health",
  async ({ processes }) => {
    const result = await runVerifier(processes, "matching", { unready: true });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("existing Hopper bridge");
    expect(result.stderr).not.toContain("restart-capable health");
    expect(result.stderr).toContain("client close\nprofile close");
    expect(result.retained).toEqual([]);
  },
);

processTest(
  "releases the fixture when same-bridge recovery health stalls",
  async ({ processes }) => {
    const result = await runVerifier(processes, "matching", {
      healthStalls: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "ready health\nclient close\nprofile close",
    );
    expect(result.stderr).toContain(
      "Timed out waiting for health on the existing Hopper bridge",
    );
    expect(result.stderr).not.toContain("restart-capable health");
    expect(result.retained).toEqual([]);
  },
);

processTest(
  "publishes no recovery result when health leaves request activity",
  async ({ processes }) => {
    const result = await runVerifier(processes, "matching", {
      keepsActivity: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "ready health\nclient close\nprofile close",
    );
    expect(result.retained).toEqual([]);
  },
);

processTest(
  "publishes no clean result when owned profile cleanup is refused",
  async ({ processes }) => {
    const result = await runVerifier(processes, "matching", {
      cleanupFails: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("client close\nprofile close");
    expect(result.stderr).toContain("profile cleanup refused");
    expect(result.retained).toHaveLength(1);
  },
);

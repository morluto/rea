import { beforeAll, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { DarwinProcessOwnershipInspectionError } from "../../../src/process/DarwinProcessRunTokenReader.js";
import { probeGhidraJava } from "../../../src/ghidra/GhidraJavaProbe.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import {
  observeOwnedProcessGroups,
  prepareProcessOwnershipInspection,
} from "../../../src/process/ProcessOwnershipObservation.js";
import { createInspectionResources } from "../../fixtures/inspectionResources.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";

beforeAll(() => prepareProcessOwnershipInspection());
const posix = it.skipIf(process.platform === "win32");
type Launched = Awaited<ReturnType<typeof spawnOwnedProviderProcess>>;

const expectEmpty = async (launched: Launched) => {
  const { runId, processGroupId } = launched.ownership;
  const observed = await observeOwnedProcessGroups(runId, [processGroupId]);
  expect(observed.get(processGroupId)).toEqual({ state: "empty" });
};

interface JavaProbeSetup {
  readonly program: string;
  readonly timeoutMs?: number;
  readonly controller?: AbortController;
  readonly own?: (launched: Launched) => Launched;
  readonly release?: () => Promise<void> | void;
}

const withFailedJavaProbe = async (
  setup: JavaProbeSetup,
  check: (
    error: Extract<
      Awaited<ReturnType<typeof probeGhidraJava>>,
      { readonly ok: false }
    >["error"],
    launched: Launched,
    resources: ReturnType<typeof createInspectionResources>,
  ) => Promise<void> | void,
) => {
  const resources = createInspectionResources();
  let launched: Launched | undefined;
  try {
    const result = await probeGhidraJava(
      process.execPath,
      {},
      {
        resourceOwner: resources.owner,
        ...(setup.controller === undefined
          ? {}
          : { signal: setup.controller.signal }),
        timeoutMs: setup.timeoutMs ?? 2500,
        launcher: async (input) => {
          launched = await spawnOwnedProviderProcess({
            ...input,
            arguments: ["-e", setup.program],
          });
          return setup.own?.(launched) ?? launched;
        },
      },
    );
    if (result.ok || launched === undefined)
      throw new Error("Expected the launched Java probe to fail");
    await check(result.error, launched, resources);
    await expectEmpty(launched);
  } finally {
    await setup.release?.();
    await resources.close();
    if (launched !== undefined)
      expect(
        (
          await (launched.cleanup?.() ??
            cleanupOwnedProcessGroup(launched.ownership))
        ).cleaned,
      ).toBe(true);
  }
};

const javaReport = (valid: boolean) =>
  `process.stderr.write(${JSON.stringify(
    valid
      ? "java.version = 21.0.1\njava.home = /controlled-java-home\n"
      : "invalid Java report",
  )})`;

posix(
  "cancels an active Java prerequisite with the exact opaque reason and joins cleanup",
  async () => {
    const controller = new AbortController();
    const reason = { request: "cancel Java", cleanup: "opaque caller value" };
    await withFailedJavaProbe(
      {
        program: 'process.stdout.write("READY"); setInterval(() => {}, 1000)',
        controller,
        own: (launched) => {
          launched.process.stdout?.on("data", () => controller.abort(reason));
          return launched;
        },
        release: () => controller.abort(reason),
      },
      (error) => {
        expect(error).toMatchObject({ _tag: "AnalysisCancelledError" });
        expect((error as AnalysisError).cause).toBe(reason);
      },
    );
  },
);

posix(
  "bounds a SIGTERM-resistant prerequisite while the event loop remains responsive",
  async () => {
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 50);
    await withFailedJavaProbe(
      {
        program:
          'process.on("SIGTERM", () => {}); process.stdout.write("READY"); setInterval(() => {}, 1000)',
        timeoutMs: 750,
        release: () => clearTimeout(timer),
      },
      (error) => {
        expect(error).toMatchObject({
          _tag: "GhidraJavaProbeFailure",
          processErrorCode: "ETIMEDOUT",
          output: { stdout: "READY" },
        });
        expect(timerFired).toBe(true);
      },
    );
  },
);

posix.each([true, false])(
  "preserves completed Java output across final-cleanup cancellation (valid: %s)",
  async (valid) => {
    const controller = new AbortController();
    const reason: { cycle?: unknown } = {};
    reason.cycle = reason;
    await withFailedJavaProbe(
      {
        program: javaReport(valid),
        controller,
        own: (launched) => ({
          ...launched,
          cleanup: async () => {
            const cleaned = await cleanupOwnedProcessGroup(launched.ownership);
            controller.abort(reason);
            return cleaned;
          },
        }),
      },
      (error) => {
        if (valid) {
          expect(error).toMatchObject({
            _tag: "AnalysisCancelledError",
            diagnostics: { java_observation: { version: "21.0.1" } },
          });
          expect((error as AnalysisError).cause).toBe(reason);
          return;
        }
        if (
          error instanceof AnalysisError ||
          error._tag !== "GhidraJavaProbeFailure"
        )
          throw new Error("Expected the invalid Java report");
        expect(error.code).toBe("version_unresolved");
        expect(error.cancellation?.reason).toBe(reason);
        expect(Object.keys(error)).not.toContain("cancellation");
        expect(() => JSON.stringify(error)).not.toThrow();
      },
    );
  },
);

posix(
  "does not interpret a root's zero exit while a detached descendant holds its output open",
  async () => {
    const root = await createTestTempDirectory("rea-java-descendant-");
    const release = join(root, "release");
    const child = `const fs = require("node:fs");
    process.stdout.write("DESCENDANT_READY\\n");
    setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 50);
    setTimeout(() => process.exit(92), 10000);`;
    await withFailedJavaProbe(
      {
        program: `
          const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], {
            detached: true, stdio: ["ignore", "inherit", "inherit"]
          });
          process.stdout.write("DESCENDANT_GROUP:" + child.pid + "\\n");
          child.unref();
        `,
        timeoutMs: 1000,
        release: () => writeFile(release, "release"),
      },
      async (error, launched) => {
        if (
          error instanceof AnalysisError ||
          error._tag !== "GhidraJavaProbeFailure"
        )
          throw new Error("Expected incomplete-output deadline failure");
        expect(error).toMatchObject({
          processErrorCode: "ETIMEDOUT",
          output: { exit_code: 0 },
        });
        expect(error.output?.stdout).toContain("DESCENDANT_READY");
        const descendantGroup = Number(
          /DESCENDANT_GROUP:(\d+)/u.exec(error.output?.stdout ?? "")?.[1],
        );
        expect(Number.isSafeInteger(descendantGroup)).toBe(true);
        const observed = await observeOwnedProcessGroups(
          launched.ownership.runId,
          [descendantGroup],
        );
        expect(observed.get(descendantGroup)).toEqual({ state: "empty" });
      },
    );
  },
);

it("retains only the preparation owner's exact failed root through cancellation and retry", async () => {
  const resources = createInspectionResources();
  const controller = new AbortController();
  const reason = new ProviderCleanupError(
    "foreign",
    ["caller-owned-resource"],
    { reason: "opaque caller error" },
  );
  const cleanup = new ProviderCleanupError(
    "process-ownership",
    ["exact-helper-root"],
    { reason: "controlled cleanup refusal" },
  );
  let denied = true;
  let closes = 0;
  try {
    const result = await probeGhidraJava(
      process.execPath,
      {},
      {
        resourceOwner: resources.owner,
        signal: controller.signal,
        launcher: async () => {
          controller.abort(reason);
          throw new DarwinProcessOwnershipInspectionError(
            "cancelled preparation with failed root cleanup",
            {
              cancellation: { reason },
              cleanupFailure: cleanup,
              cleanupOwner: {
                close: async () => {
                  closes++;
                  if (denied) throw cleanup;
                  releaseOwnedCleanup(cleanup);
                },
              },
            },
          );
        },
      },
    );
    if (result.ok || !(result.error instanceof AnalysisError))
      throw new Error("Expected retained preparation failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual(["exact-helper-root"]);
    expect(result.error.cleanupPrimary).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
    });
    await expect(resources.close()).rejects.toMatchObject({
      reason: "unavailable",
      cleanup: { resources: ["exact-helper-root"] },
    });
    denied = false;
    await resources.close();
    expect(closes).toBe(2);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(reason.cleanupIncomplete).toBe(true);
  } finally {
    denied = false;
    await resources.close();
  }
});

posix.each([true, false])(
  "retains exact cleanup authority and resolves prior errors after retry (valid: %s)",
  async (valid) => {
    const controller = new AbortController();
    let denied = true;
    let attempts = 0;
    await withFailedJavaProbe(
      {
        program: javaReport(valid),
        controller,
        own: (launched) => ({
          ...launched,
          cleanup: async () => {
            attempts++;
            if (!denied) return cleanupOwnedProcessGroup(launched.ownership);
            controller.abort({ request: "cancel during refused cleanup" });
            return {
              cleaned: false,
              reason: "controlled verification refusal",
            };
          },
        }),
        release: () => {
          denied = false;
        },
      },
      async (error, _launched, resources) => {
        if (!(error instanceof AnalysisError))
          throw new Error("Expected retained cleanup error");
        expect(error.cleanupIncomplete).toBe(true);
        expect(error.cleanupPrimary?.diagnostics).toMatchObject(
          valid
            ? { java_observation: { version: "21.0.1" } }
            : { java_probe_failure: { code: "version_unresolved" } },
        );
        denied = false;
        await resources.close();
        expect(attempts).toBe(2);
        expect(error.cleanupIncomplete).toBe(false);
      },
    );
  },
);

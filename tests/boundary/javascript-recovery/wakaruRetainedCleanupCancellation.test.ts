import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

const retainedFailure = vi.hoisted(() => ({
  allowCleanup: false,
  hold: undefined as (() => Promise<void>) | undefined,
}));

vi.mock(
  "../../../src/javascript/recovery/WakaruCommand.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/javascript/recovery/WakaruCommand.js")
      >();
    const { unusedWakaruCommand } =
      await import("../../fixtures/javascript-recovery/unusedWakaruCommand.js");
    return { ...actual, resolveWakaruCommand: unusedWakaruCommand };
  },
);

vi.mock(
  "../../../src/javascript/recovery/WakaruExecution.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/javascript/recovery/WakaruExecution.js")
      >();
    return {
      ...actual,
      prepareWakaruExecution: async (
        context: Parameters<typeof actual.prepareWakaruExecution>[0],
      ) => {
        const cleanup = await context.resources.release({
          kind: "lease",
          resource: "provenance descriptor",
          lease: {
            release: async () => {
              if (retainedFailure.hold !== undefined)
                await retainedFailure.hold();
              if (!retainedFailure.allowCleanup)
                throw new Error("close denied");
            },
          },
        });
        if (cleanup.kind !== "failed")
          throw new Error("Expected cleanup failure");
        const { WakaruReportReadFailure } =
          await import("../../../src/javascript/recovery/WakaruReport.js");
        throw new WakaruReportReadFailure(
          context.resources.cleanupFailure({ kind: "completed" }, [cleanup]),
          {
            stdout: "report output",
            stderr: "engine diagnostic",
            exit_code: 1,
            signal: null,
            truncated: false,
          },
        );
      },
    };
  },
);

import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { WakaruProvider } from "../../../src/javascript/recovery/WakaruProvider.js";

afterEach(() => {
  retainedFailure.allowCleanup = false;
  retainedFailure.hold = undefined;
});

it("cancels recovery waiting for a retained workspace cleanup retry", async () => {
  const root = await createTestTempDirectory("rea-wakaru-retained-cleanup-");
  const source = join(root, "source.js");
  await writeFile(source, "module.exports = 42;");
  const provider = new WakaruProvider({});
  const gate = phaseGate();
  const request = {
    path: source,
    output_directory: join(root, "output"),
    extraction_mode: "structural" as const,
    rewrite_level: "standard" as const,
  };
  try {
    const first = await provider.recover(request);
    if (first.ok) throw new Error("Expected cleanup failure");
    expect(first.error.cleanupIncomplete).toBe(true);
    retainedFailure.allowCleanup = true;
    retainedFailure.hold = () => gate.hold();
    const controller = new AbortController();
    const reason = { caller: "cancel during retained Wakaru cleanup" };
    const waiting = provider.recover(request, { signal: controller.signal });
    await gate.reached(waiting, "wakaru retained workspace cleanup retry");
    controller.abort(reason);
    const settled = await Promise.race([
      waiting,
      nextTurn("waiting for retained Wakaru cleanup" as const),
    ]);
    if (typeof settled === "string") throw new Error(settled);
    if (settled.ok) throw new Error("expected the recovery to be cancelled");
    expect(settled.error).toBeInstanceOf(AnalysisCancelledError);
    expect(settled.error._tag).toBe("AnalysisCancelledError");
    expect(settled.error.cause).toBe(reason);
    expect(projectAnalysisError(settled.error).code).toBe("cancelled");
    expect(first.error.cleanupIncomplete).toBe(true);
    retainedFailure.hold = undefined;
    gate.release();
    await provider.close();
    expect(first.error.cleanupIncomplete).toBe(false);
  } finally {
    retainedFailure.hold = undefined;
    gate.release();
    await provider.close();
  }
});

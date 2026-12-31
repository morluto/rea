import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { ReleaseExposureReader } from "./ReleaseExposureReader.js";
import { withDescriptorCloseFailure } from "../../tests/fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels a release exposure audit while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-release-exposure-cleanup-cancel-"),
    "app.js",
  );
  await writeFile(path, "console.log(1);\n");
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const handles: FileHandle[] = [];
  const cleanup = { path, denied: true, handles };
  vi.mocked(open).mockImplementation(
    withDescriptorCloseFailure(real, cleanup).open,
  );
  const reader = new ReleaseExposureReader();
  try {
    const first = await reader.inspect({ path }, undefined, () => undefined);
    if (first.ok) throw new Error("Expected a retained root descriptor");
    expect(first.error.cleanupIncomplete).toBe(true);
    expect(handles).toHaveLength(1);
    cleanup.denied = false;
    const retained = handles[0]!;
    const close = retained.close.bind(retained);
    const retry = phaseGate<FileHandle>();
    retained.close = async () => {
      await retry.hold(retained);
      await close();
    };
    const controller = new AbortController();
    const reason = new Error("Cancelled while the retained descriptor closes");
    const pending = reader.inspect(
      { path },
      { signal: controller.signal },
      () => undefined,
    );
    try {
      expect(await retry.reached(pending, "retained descriptor retry")).toBe(
        retained,
      );
      controller.abort(reason);
      const outcome = await Promise.race([
        pending,
        setImmediate("waiting for retained cleanup" as const),
      ]);
      if (typeof outcome === "string") throw new Error(outcome);
      if (outcome.ok) throw new Error("Expected cancellation");
      expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
      expect(outcome.error.cause).toBe(reason);
    } finally {
      retry.release();
      await pending;
    }
  } finally {
    cleanup.denied = false;
    try {
      await reader.close();
    } finally {
      vi.mocked(open).mockReset();
    }
  }
});

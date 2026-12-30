import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { inspectPeUnwindRangesInputSchema } from "../../../src/domain/native/peUnwindRanges.js";
import { PeUnwindRangesProvider } from "../../../src/native/pe/PeUnwindRangesProvider.js";
import {
  peUnwindImage,
  unwindInfo,
} from "../../../src/native/pe/PeUnwindRanges.fixture.js";
import {
  expectRetainedDescriptor,
  withDescriptorCloseFailure,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels PE unwind inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-pe-unwind-cancel-"),
    "image.exe",
  );
  await writeFile(
    path,
    peUnwindImage({
      entries: [{ begin: 0x1000, end: 0x1100, unwind: 0x2000 }],
      blobs: [{ rva: 0x2000, bytes: unwindInfo(0, 0) }],
    }),
  );
  const provider = new PeUnwindRangesProvider();
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const retry = phaseGate<FileHandle>();
  const handles: FileHandle[] = [];
  const cleanup = { path, denied: true, handles };
  const openFile = vi.mocked(open);
  openFile.mockImplementation(withDescriptorCloseFailure(real, cleanup).open);
  const input = inspectPeUnwindRangesInputSchema.parse({ path });
  const controller = new AbortController();
  const reason = new Error("cancel while waiting for the PE unwind descriptor");
  try {
    const first = await provider.inspect(input);
    expectRetainedDescriptor(first, cleanup, "inspect_pe_unwind_ranges");
    const retained = handles[0];
    if (first.ok || retained === undefined)
      throw new Error("Expected retained descriptor");
    cleanup.denied = false;
    const close = retained.close.bind(retained);
    retained.close = async () => {
      await retry.hold(retained);
      await close();
    };
    const pending = provider.inspect(input, { signal: controller.signal });
    expect(await retry.reached(pending, reason.message)).toBe(retained);
    controller.abort(reason);
    const result = await Promise.race([pending, nextTurn()]);
    if (result === undefined)
      throw new Error("Cancellation stayed queued behind the PE unwind close");
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(handles).toHaveLength(1);
    expect(retained.fd).toBeGreaterThanOrEqual(0);
    retry.release();
    const recovered = await provider.inspect(input);
    if (!recovered.ok) throw recovered.error;
    expect(recovered.value.entries).toHaveLength(1);
    expect(handles).toHaveLength(2);
    expect(retained.fd).toBe(-1);
    expect(first.error.cleanupResources).toEqual([]);
  } finally {
    cleanup.denied = false;
    controller.abort(reason);
    retry.release();
    try {
      await provider.close();
    } finally {
      openFile.mockReset();
    }
  }
});

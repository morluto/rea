import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { inspectPeUnwindRangesInputSchema } from "../../../src/domain/native/peUnwindRanges.js";
import { PeUnwindRangesProvider } from "../../../src/native/pe/PeUnwindRangesProvider.js";
import { peUnwindImage } from "../../../src/native/pe/PeUnwindRanges.fixture.js";
import {
  expectRetainedDescriptor,
  withObservedOpens,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels PE unwind inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-pe-unwind-cancel-"),
    "image.exe",
  );
  await writeFile(path, peUnwindImage({ entries: [] }));
  const provider = new PeUnwindRangesProvider();
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const retry = phaseGate<FileHandle>();
  const handles: FileHandle[] = [];
  let denied = true;
  const openFile = vi.mocked(open);
  openFile.mockImplementation(
    withObservedOpens(real, {
      opened: (selected, handle) => {
        if (selected !== path) return;
        handles.push(handle);
        if (handles.length !== 1) return;
        const closeHandle = handle.close.bind(handle);
        handle.close = async () => {
          if (denied) throw new Error("Descriptor close deliberately denied");
          await retry.hold(handle);
          await closeHandle();
        };
      },
    }).open,
  );
  const input = inspectPeUnwindRangesInputSchema.parse({ path });
  const controller = new AbortController();
  const reason = new Error("cancel while waiting for the PE unwind descriptor");
  try {
    const first = await provider.inspect(input);
    expectRetainedDescriptor(
      first,
      { path, denied, handles },
      "inspect_pe_unwind_ranges",
    );
    denied = false;
    const pending = provider.inspect(input, { signal: controller.signal });
    expect(await retry.reached(pending, reason.message)).toBe(handles[0]);
    controller.abort(reason);
    const result = await Promise.race([pending, nextTurn()]);
    if (result === undefined)
      throw new Error("Cancellation stayed queued behind the PE unwind close");
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
  } finally {
    denied = false;
    controller.abort(reason);
    retry.release();
    try {
      await provider.close();
    } finally {
      openFile.mockReset();
    }
  }
});

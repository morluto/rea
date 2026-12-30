import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { ApkSignatureProvider } from "../../../src/apkSignature/ApkSignatureProvider.js";
import { zipWith } from "../../fixtures/apkSignature/v1SignatureBlock.js";
import {
  expectRetainedDescriptor,
  withObservedOpens,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels APK signature inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-apk-signature-cancel-"),
    "app.apk",
  );
  await writeFile(
    path,
    await zipWith([{ name: "AndroidManifest.xml", data: "fixture" }]),
  );
  const provider = new ApkSignatureProvider();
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
  const controller = new AbortController();
  const reason = new Error("cancel while waiting for the APK descriptor");
  try {
    const first = await provider.inspect({ path });
    expectRetainedDescriptor(
      first,
      { path, denied, handles },
      "inspect_apk_signature",
    );
    denied = false;
    const pending = provider.inspect({ path }, { signal: controller.signal });
    expect(await retry.reached(pending, reason.message)).toBe(handles[0]);
    controller.abort(reason);
    const result = await Promise.race([pending, nextTurn()]);
    if (result === undefined)
      throw new Error("Cancellation stayed queued behind the APK close");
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

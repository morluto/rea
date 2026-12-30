import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { ApkSignatureProvider } from "../../../src/apkSignature/ApkSignatureProvider.js";
import { zipWith } from "../../fixtures/apkSignature/v1SignatureBlock.js";
import {
  expectRetainedDescriptor,
  withDescriptorCloseFailure,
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
  const cleanup = { path, denied: true, handles };
  const openFile = vi.mocked(open);
  openFile.mockImplementation(withDescriptorCloseFailure(real, cleanup).open);
  const controller = new AbortController();
  const reason = new Error("cancel while waiting for the APK descriptor");
  try {
    const first = await provider.inspect({ path });
    expectRetainedDescriptor(first, cleanup, "inspect_apk_signature");
    const retained = handles[0];
    if (first.ok || retained === undefined)
      throw new Error("Expected retained descriptor");
    cleanup.denied = false;
    const close = retained.close.bind(retained);
    retained.close = async () => {
      await retry.hold(retained);
      await close();
    };
    const pending = provider.inspect({ path }, { signal: controller.signal });
    expect(await retry.reached(pending, reason.message)).toBe(retained);
    controller.abort(reason);
    const result = await Promise.race([pending, nextTurn()]);
    if (result === undefined)
      throw new Error("Cancellation stayed queued behind the APK close");
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(handles).toHaveLength(1);
    expect(retained.fd).toBeGreaterThanOrEqual(0);
    retry.release();
    await expect(provider.inspect({ path })).resolves.toMatchObject({
      ok: true,
    });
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

import { open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { uefiRequestSchema } from "../../../src/domain/uefi/uefiFirmwareAnalysis.js";
import { UefiAnalysisProvider } from "../../../src/uefi/UefiAnalysisProvider.js";
import {
  expectRetainedDescriptor,
  expectWaitingDescriptorCancellation,
  withDescriptorCloseFailure,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { buildFv } from "../../fixtures/uefiImage.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels UEFI inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-uefi-retained-cleanup-"),
    "image.fd",
  );
  await writeFile(path, buildFv({ files: [] }).buffer);
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const handles: FileHandle[] = [];
  const cleanup = { path, denied: true, handles };
  vi.mocked(open).mockImplementation(
    withDescriptorCloseFailure(real, cleanup).open,
  );
  const provider = new UefiAnalysisProvider();
  const request = uefiRequestSchema.parse({
    operation: "inspect_uefi_firmware",
    input: { path },
  });
  try {
    const first = await provider.execute(request);
    expectRetainedDescriptor(first, cleanup, "inspect_uefi_firmware");
    cleanup.denied = false;
    const cancellation = await expectWaitingDescriptorCancellation(
      cleanup,
      (signal) => provider.execute(request, { signal }),
    );
    expect(cancellation).toMatchObject({ operation: "inspect_uefi_firmware" });
    const recovered = await provider.execute(request);
    if (!recovered.ok) throw recovered.error;
    expect(handles.map((handle) => handle.fd)).toEqual([-1, -1]);
  } finally {
    cleanup.denied = false;
    await provider.close();
  }
});

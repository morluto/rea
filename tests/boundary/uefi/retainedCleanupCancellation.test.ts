import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { uefiRequestSchema } from "../../../src/domain/uefi/uefiFirmwareAnalysis.js";
import { UefiAnalysisProvider } from "../../../src/uefi/UefiAnalysisProvider.js";
import { expectDescriptorRetryCancellation } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { buildFv } from "../../fixtures/uefiImage.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels UEFI inspection while a retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-uefi-retained-cleanup-"),
    "image.fd",
  );
  await writeFile(path, buildFv({ files: [] }).buffer);
  const provider = new UefiAnalysisProvider();
  const request = uefiRequestSchema.parse({
    operation: "inspect_uefi_firmware",
    input: { path },
  });
  const recovered = await expectDescriptorRetryCancellation({
    openFile: vi.mocked(open),
    input: request.input,
    operation: request.operation,
    provider: {
      inspect: (_, options) => provider.execute(request, options),
      close: () => provider.close(),
    },
  });
  expect(recovered.result).toMatchObject({
    flash_image: { entry_basis: "fv-at-zero" },
    firmware_volumes: [{ offset: 0 }],
  });
});

import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, vi } from "vitest";

import { ApkSignatureProvider } from "../../../src/apkSignature/ApkSignatureProvider.js";
import { zipWith } from "../../fixtures/apkSignature/v1SignatureBlock.js";
import { expectDescriptorRetryCancellation } from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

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
  await expectDescriptorRetryCancellation({
    openFile: vi.mocked(open),
    provider: new ApkSignatureProvider(),
    input: { path },
    operation: "inspect_apk_signature",
  });
});

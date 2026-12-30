import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPeCertificatesService } from "../../../src/composition/binaryDiagnostics/peCertificates.js";
import { peCertificateFixture } from "../../../src/native/pe/PeCertificates.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("PE certificate stable filesystem boundary", () => {
  it("refuses a malformed certificate table body as the target's fault", async () => {
    const root = await createTestTempDirectory("rea-pe-cert-body-");
    const path = join(root, "signed.exe");
    const bytes = peCertificateFixture();
    bytes.writeUInt32LE(4, bytes.readUInt32LE(0x98 + 96 + 4 * 8));
    await writeFile(path, bytes);
    const result = await createPeCertificatesService().inspect({ path });
    if (result.ok) throw new Error("Expected malformed target refusal");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_pe_certificates",
      path,
      failure: { kind: "malformed", format: "pe-certificate-table" },
      partialObservation: {
        kind: "file-snapshot-hash",
        path,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
  });

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-pe-cert-budget-");
    const path = join(root, "signed.exe");
    const bytes = peCertificateFixture();
    await writeFile(path, bytes);
    const service = createPeCertificatesService();
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
  });
});

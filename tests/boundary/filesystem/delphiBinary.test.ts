import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDelphiBinaryService } from "../../../src/composition/binaryDiagnostics/delphiBinary.js";
import { MAX_INSPECT_PE_FILE_BYTES } from "../../../src/domain/native/peResources.js";
import { delphiPeFixture } from "../../../src/domain/native/delphiBinary.fixture.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";

const image = () =>
  delphiPeFixture({ classes: [{ name: "TObject", unit: "System" }] }).bytes;

describe("Delphi binary stable filesystem boundary", () => {
  it("reports non-file and malformed selections as caller input errors", async () => {
    const root = await createTestTempDirectory("rea-delphi-files-");
    const path = join(root, "app.exe");
    const alias = join(root, "alias");
    const malformed = join(root, "malformed");
    const foreign = join(root, "foreign");
    await writeFile(path, image());
    await writeFile(malformed, Buffer.from("MZ"));
    await writeFile(foreign, Buffer.from("not an executable"));
    await symlink(path, alias);
    const service = createDelphiBinaryService();
    try {
      await expectFileSelectionErrors(service, "inspect_delphi_binary", {
        root,
        alias,
        path,
      });
      const malformedResult = await service.inspect({ path: malformed });
      if (malformedResult.ok) throw new Error("Expected a malformed target");
      expect(malformedResult.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_delphi_binary",
        path: malformed,
      });
      const foreignResult = await service.inspect({ path: foreign });
      if (foreignResult.ok) throw new Error("Expected an unsupported file");
      expect(foreignResult.error).toBeInstanceOf(AnalysisTargetFailureError);
    } finally {
      await service.close();
    }
  });

  it("returns typed resource and cancellation failures", async () => {
    const root = await createTestTempDirectory("rea-delphi-budget-");
    const path = join(root, "app.exe");
    await writeFile(path, image());
    const service = createDelphiBinaryService();
    try {
      const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
      if (tooSmall.ok) throw new Error("Expected resource budget failure");
      expect(tooSmall.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        limit: {
          parameter: "max_file_bytes",
          maximum: MAX_INSPECT_PE_FILE_BYTES,
        },
      });
      const cancelled = await service.inspect(
        { path },
        { signal: AbortSignal.abort() },
      );
      if (cancelled.ok) throw new Error("Expected cancellation");
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    } finally {
      await service.close();
    }
  });
});

import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createVisualBasicService } from "../../../src/composition/binaryDiagnostics/visualBasic.js";
import { MAX_INSPECT_PE_FILE_BYTES } from "../../../src/domain/native/peResources.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { visualBasicFixture } from "../../../src/native/pe/VisualBasic.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";

describe("Visual Basic stable filesystem boundary", () => {
  it("reports non-file and malformed selections as caller input errors", async () => {
    const root = await createTestTempDirectory("rea-visual-basic-files-");
    const path = join(root, "legacy.exe");
    const alias = join(root, "alias");
    const malformed = join(root, "malformed");
    const foreign = join(root, "foreign");
    await writeFile(path, visualBasicFixture().bytes);
    await writeFile(malformed, Buffer.from("MZ"));
    await writeFile(foreign, Buffer.from("not an executable"));
    await symlink(path, alias);
    const service = createVisualBasicService();
    try {
      await expectFileSelectionErrors(service, "inspect_visual_basic", {
        root,
        alias,
        path,
      });
      const malformedResult = await service.inspect({ path: malformed });
      if (malformedResult.ok) throw new Error("Expected a malformed target");
      expect(malformedResult.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_visual_basic",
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
    const root = await createTestTempDirectory("rea-visual-basic-budget-");
    const path = join(root, "legacy.exe");
    await writeFile(path, visualBasicFixture().bytes);
    const service = createVisualBasicService();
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

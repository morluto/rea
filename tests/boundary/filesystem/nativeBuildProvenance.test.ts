import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNativeBuildProvenanceService } from "../../../src/composition/binaryDiagnostics/nativeBuildProvenance.js";
import { elfProvenanceFixture } from "../../../src/native/provenance/NativeBuildProvenance.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectFileSelectionErrors } from "../../support/expectFileSelectionErrors.js";

const image = () =>
  elfProvenanceFixture(
    [
      {
        name: ".rodata",
        type: 1,
        data: Buffer.from("libpng version 1.6.37\0", "latin1"),
      },
    ],
    62,
  );

describe("native build provenance stable filesystem boundary", () => {
  it("reports non-file and missing selections as caller input errors and bad bytes as target failures", async () => {
    const root = await createTestTempDirectory("rea-build-provenance-files-");
    const path = join(root, "app");
    const alias = join(root, "alias");
    const malformed = join(root, "malformed");
    await writeFile(path, image());
    await writeFile(malformed, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]));
    await symlink(path, alias);
    const service = createNativeBuildProvenanceService();
    try {
      await expectFileSelectionErrors(
        service,
        "inspect_native_build_provenance",
        { root, alias, path },
      );
      const truncated = await service.inspect({ path: malformed });
      if (truncated.ok) throw new Error("Expected a malformed target");
      expect(truncated.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_native_build_provenance",
      });
      const foreign = join(root, "foreign");
      await writeFile(foreign, Buffer.from("not a binary"));
      const unsupported = await service.inspect({ path: foreign });
      if (unsupported.ok) throw new Error("Expected an unsupported target");
      expect(unsupported.error._tag).toBe("AnalysisTargetFailureError");
    } finally {
      await service.close();
    }
  });

  it("returns typed resource and cancellation failures and leaves bytes unchanged", async () => {
    const root = await createTestTempDirectory("rea-build-provenance-budget-");
    const path = join(root, "app");
    const bytes = image();
    await writeFile(path, bytes);
    const service = createNativeBuildProvenanceService();
    try {
      const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
      if (tooSmall.ok) throw new Error("Expected resource budget failure");
      expect(tooSmall.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        limit: {
          parameter: "max_file_bytes",
          effective_value: 64,
          required_value: bytes.length,
        },
      });
      const exactFileBudget = await service.inspect({
        path,
        max_file_bytes: bytes.length,
      });
      expect(exactFileBudget.ok).toBe(true);
      // The structure refusal names max_structure_bytes, and raising it works.
      const structure = await service.inspect({
        path,
        max_structure_bytes: 64,
      });
      if (structure.ok) throw new Error("Expected structure budget failure");
      expect(structure.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
      });
      expect(JSON.stringify(structure.error)).toContain("max_structure_bytes");
      const raised = await service.inspect({
        path,
        max_structure_bytes: 1048576,
      });
      expect(raised.ok).toBe(true);
      const cancelled = await service.inspect(
        { path },
        { signal: AbortSignal.abort() },
      );
      if (cancelled.ok) throw new Error("Expected cancellation");
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
      const result = await service.inspect({ path });
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        format: "elf",
        architecture: "x86_64",
        findings: [
          { name: "libpng", version: "1.6.37", confidence: "derived" },
        ],
      });
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    } finally {
      await service.close();
    }
  });
});

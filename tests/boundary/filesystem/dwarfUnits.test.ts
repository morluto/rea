import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDwarfUnitsService } from "../../../src/composition/binaryDiagnostics/dwarfUnits.js";
import { elfImage } from "../../../src/native/dwarf/DwarfUnits.fixture.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("DWARF compile-unit stable filesystem boundary", () => {
  it("reports malformed and foreign bytes as target failures", async () => {
    const root = await createTestTempDirectory("rea-dwarf-units-files-");
    const malformed = join(root, "malformed");
    const foreign = join(root, "foreign");
    await writeFile(malformed, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    await writeFile(foreign, Buffer.from("not an image"));
    const service = createDwarfUnitsService();
    try {
      const malformedResult = await service.inspect({ path: malformed });
      if (malformedResult.ok) throw new Error("Expected a malformed target");
      expect(malformedResult.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_dwarf_units",
        path: malformed,
      });
      const foreignResult = await service.inspect({ path: foreign });
      if (foreignResult.ok) throw new Error("Expected an unsupported file");
      expect(foreignResult.error).toBeInstanceOf(AnalysisTargetFailureError);
    } finally {
      await service.close();
    }
  });

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-dwarf-units-budget-");
    const path = join(root, "program");
    await writeFile(path, elfImage());
    const service = createDwarfUnitsService();
    try {
      const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
      if (tooSmall.ok) throw new Error("Expected resource budget failure");
      expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
    } finally {
      await service.close();
    }
  });
});

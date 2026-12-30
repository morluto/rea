import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { createNativeToolchainService } from "../../../src/composition/binaryDiagnostics/nativeToolchain.js";
import { elfImage } from "../../../src/native/dwarf/DwarfUnits.fixture.js";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("native toolchain stable filesystem boundary", () => {
  it("reports malformed and foreign bytes as target failures", async () => {
    const root = await createTestTempDirectory("rea-native-toolchain-files-");
    const malformed = join(root, "malformed");
    const foreign = join(root, "foreign");
    await writeFile(malformed, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    await writeFile(foreign, Buffer.from("not an image"));
    const service = closedAfterTest(createNativeToolchainService());
    const malformedResult = await service.inspect({ path: malformed });
    if (malformedResult.ok) throw new Error("Expected a malformed target");
    expect(malformedResult.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "identify_native_toolchain",
      path: malformed,
    });
    const foreignResult = await service.inspect({ path: foreign });
    if (foreignResult.ok) throw new Error("Expected an unsupported file");
    expect(foreignResult.error).toBeInstanceOf(AnalysisTargetFailureError);
  });

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-native-toolchain-budget-");
    const path = join(root, "program");
    const bytes = elfImage();
    await writeFile(path, bytes);
    const service = closedAfterTest(createNativeToolchainService());
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_file_bytes", required_value: bytes.length },
    });
  });
});

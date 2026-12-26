import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { createElfDependenciesService } from "../../../src/composition/binaryDiagnostics/elfDependencies.js";
import { elfDependencyFixture } from "../../../src/native/elf/ElfDependencies.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("ELF dependency stable filesystem boundary", () => {
  it.each([".gnu.version_r", ".gnu.version_d"])(
    "keeps the inventory when %s declares a range past the file end",
    async (oversizedSection) => {
      const root = await createTestTempDirectory("rea-elf-dependencies-range-");
      const path = join(root, "program");
      await writeFile(path, elfDependencyFixture({ oversizedSection }));
      const service = closedAfterTest(createElfDependenciesService());
      const result = await service.inspect({ path });
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.normalized_result).toMatchObject({
        artifact: { path },
        coverage: { status: "partial" },
        needed: expect.arrayContaining([
          expect.objectContaining({ name: "libc.so.6" }),
        ]),
      });
    },
  );

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-elf-dependencies-budget-");
    const path = join(root, "program");
    const bytes = elfDependencyFixture();
    await writeFile(path, bytes);
    const service = closedAfterTest(createElfDependenciesService());
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_file_bytes", required_value: bytes.length },
      reportedLimits: {
        boundary: "max_file_bytes",
        maximum: 64,
        required: String(bytes.length),
      },
    });
  });
});

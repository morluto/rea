import { expect, it } from "vitest";
import { parseElfDependenciesFromHandle } from "../../../src/native/elf/ElfDependencyParser.js";
import { elfFixtureByteSource } from "../../../src/native/elf/ElfByteSource.fixture.js";
import { elfDependencyFixture } from "../../../src/native/elf/ElfDependencies.fixture.js";
import { inspectElfDependenciesInputSchema } from "../../../src/domain/native/elfDependencies.js";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../../../src/domain/evidence.js";
import { projectAnalysisView } from "../../../src/domain/analysisView/analysisView.js";
import type { AnalysisViewParent } from "../../../src/domain/analysisView/analysisViewParent.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";

it("keeps an oversized retained dependency accessible and continues filtered source indices", async () => {
  const bytes = elfDependencyFixture({
    needed: ["skip.so", "liblarge.so", "other.so", "libtail.so"],
  });
  const path = "/artifacts/dependencies.elf";
  const observed = await parseElfDependenciesFromHandle(
    elfFixtureByteSource(bytes),
    { path, sha256: "a".repeat(64), bytes: bytes.length },
    inspectElfDependenciesInputSchema.parse({ path }),
    async () => {},
  );
  const large = "lib" + "x".repeat(1_200_000);
  const parent: AnalysisViewParent = {
    predicateType: ANALYSIS_EVIDENCE_PREDICATE,
    evidenceId: "ev_" + "b".repeat(64),
    operation: "inspect_elf_dependencies",
    normalizedResult: {
      ...observed,
      needed: observed.needed.map((row, index) =>
        index === 1 ? { ...row, name: large } : row,
      ),
    },
    limitations: [],
  };
  const page = (offset: number, fields: "name"[] = ["name"]) => {
    const result = projectAnalysisView(parent, {
      kind: "elf-dependencies",
      collection: "needed",
      indices: [3, 1, 3],
      name_prefixes: ["lib"],
      fields,
      offset,
      limit: 10,
    });
    if (!result.ok) throw result.error;
    if (!("items" in result.value))
      throw new Error("Expected an ELF dependency page");
    return result.value;
  };
  const first = page(0);
  expect(first.items).toEqual([{ name: large, source_index: 1 }]);
  expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const second = page(1);
  expect(second.items).toEqual([{ name: "libtail.so", source_index: 3 }]);
  expect(second.coverage).toMatchObject({
    total: 2,
    next_offset: null,
    exhausted: true,
  });
  const fieldsOnly = page(0, []);
  expect(fieldsOnly.items).toEqual([{ source_index: 1 }, { source_index: 3 }]);
  expect(Buffer.byteLength(JSON.stringify(fieldsOnly))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(fieldsOnly.coverage).toMatchObject({ total: 2, next_offset: null });
});

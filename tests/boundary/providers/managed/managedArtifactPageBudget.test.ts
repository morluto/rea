import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../../src/domain/analysisView/analysisViewErrors.js";
import { projectAnalysisView } from "../../../../src/domain/analysisView/analysisView.js";
import {
  buildManagedPeFixture,
  managedPeFixtureTarget,
} from "../../../../src/dotnet/ManagedPe.fixture.js";
import { inspectManagedArtifactBytes } from "../../../../src/dotnet/ManagedArtifactInspector.js";

it("continues retained managed assembly references with long names", () => {
  const expected = Array.from(
    { length: 40 },
    (_, i) => "Assembly." + i + "." + "x".repeat(31_000),
  );
  const image = buildManagedPeFixture({ references: expected });
  const report = inspectManagedArtifactBytes(
    image,
    managedPeFixtureTarget(image),
  );
  expect(report.references.map((row) => row.name)).toEqual(expected);
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_managed_artifact",
    normalizedResult: report,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "managed",
      collection: "references",
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "managed") throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.item.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect(
    [...first.item, ...second.item].map((row) =>
      "name" in row ? row.name : undefined,
    ),
  ).toEqual(expected);
});

it("retains a single large assembly name from the PE string heap and resumes at the next reference", () => {
  const names = [
    "Assembly." + "界".repeat(Math.ceil(ANALYSIS_VIEW_PAGE_BYTES / 3)),
    "Tail",
  ];
  const image = buildManagedPeFixture({ references: names });
  const report = inspectManagedArtifactBytes(
    image,
    managedPeFixtureTarget(image),
  );
  const parent = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_managed_artifact",
    normalizedResult: report,
    limitations: [],
  };
  for (const [offset, name] of names.entries()) {
    const result = projectAnalysisView(parent, {
      kind: "managed",
      collection: "references",
      offset,
      limit: 2,
    });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      item: [{ name }],
      coverage: { total: 2, next_offset: offset === 0 ? 1 : null },
    });
  }
});

import { expect, it, vi } from "vitest";

import { xml } from "./appTaskDraft.fixture.js";
import { draftCounts } from "./appTaskDraftCounts.js";

it("reuses changed list and tag keys across edited records", () => {
  const ROWS = 96;
  const EDITED = 64;
  const NOTES = 24;
  const row = (index: number, text: string) =>
    `<row id="r${index}"><v>${text}</v></row>`;
  const seed = `<doc><table>${Array.from({ length: ROWS }, (_, index) => row(index, "old")).join("")}</table></doc>`;
  const end = `<doc><table>${Array.from({ length: ROWS }, (_, index) => row(index, index < EDITED ? "new" : "old")).join("")}</table><extra>${Array.from({ length: NOTES }, (_, index) => `<n${index}/>`).join("")}</extra></doc>`;
  const added = Array.from(
    { length: NOTES },
    (_, index) => `/root/children/[name=extra]/children/[name=n${index}]`,
  );
  const changed = Array.from(
    { length: EDITED },
    (_, index) =>
      `/root/children/[name=table]/children/[name=row][@id=r${index}]/children/[name=v]/children/0`,
  );
  let scans = 0;
  const originalValues = Map.prototype.values;
  const valuesScan = vi
    .spyOn(Map.prototype, "values")
    .mockImplementation(function (this: Map<unknown, unknown>) {
      scans += 1;
      return originalValues.call(this) as MapIterator<unknown>;
    });
  let result;
  try {
    result = draftCounts(
      {
        file: "Documents/doc.xml",
        ends: { baseline: xml(seed), final: xml(end) },
        whole: () => true,
        noisy: () => false,
        covered: () => false,
        coveredRun: () => false,
      },
      { added, removed: [], changed },
    );
  } finally {
    valuesScan.mockRestore();
  }

  expect(scans).toBeLessThanOrEqual(4);
  expect(result.guards).toEqual([
    {
      kind: "member_count",
      file: "Documents/doc.xml",
      pointer: "/root/children/[name=table]/children",
      matching: "[name=row]",
      equals: ROWS,
    },
  ]);
});

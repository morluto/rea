import { expect, it } from "vitest";

import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";

const report = () => ({
  artifact: { path: "/fixture.dll", sha256: "a".repeat(64), bytes: 1 },
  format: "pe",
  architecture: "x86_64",
  bits: 64,
  image_base: "0x1000",
  export_directory: null,
  exports: [],
  issues: [],
  limitations: ["shared caveat", "report caveat"],
  coverage: {
    status: "complete",
    reason: null,
    examined_entries: 0,
    exports: 0,
  },
});

it("counts the deduplicated parent and report limitations in the summary", () => {
  const parent = {
    evidenceId: `ev_${"b".repeat(64)}`,
    operation: "inspect_native_exports",
    predicateType: "rea.analysis",
    normalizedResult: report(),
    limitations: ["parent caveat", "shared caveat"],
  };
  const view = projectView(parent, { kind: "summary" });
  if (view.kind !== "summary") throw new Error("expected summary");
  expect(view.limitations).toEqual([
    "parent caveat",
    "report caveat",
    "shared caveat",
  ]);
  expect(view.summary).toMatchObject({ limitation_count: 3 });
});

import { expect, it } from "vitest";

import { captureParent } from "../../../tests/fixtures/analysisView.js";
import { artifactExtractionEvidence } from "../../../tests/fixtures/artifactExtraction.js";
import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";

const page = (collection: string, options = {}) => ({
  kind: "artifact-extraction",
  collection,
  ...options,
});

it("pages residual paths and contradictions beside the written files", () => {
  const parent = captureParent(artifactExtractionEvidence(["a.txt"]));
  expect(
    projectView(parent, page("residual_paths", { offset: 1, limit: 1 })),
  ).toMatchObject({
    items: ["left/b.txt"],
    coverage: { total: 2, exhausted: true },
  });
  expect(projectView(parent, page("integrity_contradictions"))).toMatchObject({
    items: [],
    coverage: { total: 0, exhausted: true },
  });
});

it.each([page("artifacts"), page("residual_paths"), { kind: "summary" }])(
  "refuses a malformed written file: %j",
  (view) => {
    const parent = captureParent(
      artifactExtractionEvidence(["a.txt", "b.txt"], "invalid"),
    );
    expect(() => projectView(parent, view)).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          issues: expect.arrayContaining([
            expect.objectContaining({
              path: ["artifacts", 0, "created"],
            }),
          ]),
        }),
      }),
    );
  },
);

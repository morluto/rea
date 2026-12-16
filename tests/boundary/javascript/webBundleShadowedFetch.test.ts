import { expect, it } from "vitest";

import { analyzeWebBundleFixture } from "../../support/browser/analyzeWebBundleFixture.js";
import { createWebPageInspection } from "../../support/browser/webPageInspection.js";

it("distinguishes a local fetch parameter from the browser global", () => {
  const inspection = createWebPageInspection([
    {
      scriptKey: `scr_${"1".repeat(64)}`,
      url: "https://app.example.test/main.js",
      origin: "https://app.example.test",
      cdpHash: "a".repeat(40),
      source:
        'function local(fetch) { fetch("/api/local"); } fetch("/api/live");',
    },
  ]);
  const bundle = analyzeWebBundleFixture(inspection);
  const { endpoints } = bundle.observations;
  expect(bundle.inferences).not.toContainEqual(
    expect.objectContaining({
      kind: "endpoint_candidate",
      value: "/api/local",
    }),
  );
  expect(endpoints.map(({ value }) => value)).toEqual(["/api/live"]);
});

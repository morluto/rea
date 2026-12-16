import { expect, it } from "vitest";

import { analyzeWebBundleFixture } from "../../support/browser/analyzeWebBundleFixture.js";
import { createWebPageInspection } from "../../support/browser/webPageInspection.js";

it("keeps ambient browser calls and excludes shadowed spellings", () => {
  const inspection = createWebPageInspection([
    {
      scriptKey: `scr_${"1".repeat(64)}`,
      url: "https://app.example.test/main.js",
      origin: "https://app.example.test",
      cdpHash: "a".repeat(40),
      source: [
        'function local(fetch, navigator) { fetch("/api/local");',
        'navigator.sendBeacon("/api/local-beacon");',
        '(0, navigator.sendBeacon)("/api/local-receiverless"); }',
        'fetch("/api/live"); navigator.sendBeacon("/api/direct-beacon");',
        '(0, navigator.sendBeacon)("/api/receiverless-beacon");',
      ].join("\n"),
    },
  ]);
  const bundle = analyzeWebBundleFixture(inspection);
  const { endpoints } = bundle.observations;
  expect(endpoints.map(({ value }) => value)).toEqual([
    "/api/live",
    "/api/direct-beacon",
  ]);
  expect(
    bundle.inferences
      .filter(({ kind }) => kind === "endpoint_candidate")
      .map(({ value, basis }) => [value, basis[0]?.detector]),
  ).toEqual([
    [
      "/api/receiverless-beacon",
      "call:navigator.sendBeacon:unverified-network-receiver",
    ],
  ]);
});

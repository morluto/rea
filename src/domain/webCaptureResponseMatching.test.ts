import { expect, it } from "vitest";
import {
  createResponseMatchBudget,
  describeResponseMatching,
  maximumResponseMatchWork,
  responseSamplesContained,
  type ResponseFacts,
} from "./webCaptureResponseMatching.js";

it("charges by distinct rows and moves duplicate counts together", () => {
  const compare = (count: number, second: boolean, remaining = 1000) => {
    const rows = (
      left: boolean | null,
      right: boolean | null,
    ): ResponseFacts[] =>
      Array.from({ length: count * 2 }, (_, i) => [
        "one",
        i < count ? left : right,
      ]);
    const budget = { remaining };
    const result = responseSamplesContained(
      rows(null, false),
      rows(second, true),
      budget,
    );
    return { result, used: remaining - budget.remaining };
  };
  const known = compare(1, false);
  expect(known.result).toBe(true);
  expect(compare(40, false)).toEqual(known);
  const mismatch = compare(1, true);
  expect(mismatch.result).toBe(false);
  expect(compare(40, true)).toEqual(mismatch);
  expect(compare(40, false, 0).result).toBeUndefined();
});

it("reserves graph work and stops an unfinished search without claiming a mismatch", () => {
  const before = [
    ["one", null],
    ["one", false],
  ];
  const after = [
    ["one", false],
    ["one", true],
  ];
  for (const [a, b] of [
    [before, after],
    [after, before],
  ] as const) {
    expect(responseSamplesContained(a, b, { remaining: 13 })).toBeUndefined();
    expect(responseSamplesContained(a, b, { remaining: 100 })).toBe(true);
  }
  expect(responseSamplesContained(before, before, { remaining: 0 })).toBe(true);
  expect(responseSamplesContained([["a"]], [["b"]], { remaining: 0 })).toBe(
    false,
  );
});

it("reports narrower capture recovery at the synchronous graph ceiling", () => {
  const budget = createResponseMatchBudget(maximumResponseMatchWork);
  budget.limited = true;
  expect(describeResponseMatching(budget, true)).toMatchObject({
    work_limit: maximumResponseMatchWork,
    source: "parameter",
    limited: true,
    recovery: { action: "compare_narrower_captures" },
  });
});

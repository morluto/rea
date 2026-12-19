import { expect, it } from "vitest";
import { compareFixedCeilings } from "../../scripts/verify/fixed-ceilings.mjs";

it("rejects a registry path that no longer declares a fixed ceiling", () => {
  expect(
    compareFixedCeilings(new Map(), { "src/probe/Removed.ts": {} }),
  ).toEqual([
    expect.stringContaining(
      "src/probe/Removed.ts with no fixed ceilings; remove the stale entry",
    ),
  ]);
  expect(compareFixedCeilings(new Map(), {})).toEqual([]);
});

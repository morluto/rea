import { expect, it } from "vitest";
import { projectsFields, selectsSomeFields } from "./environmentStateRules.js";
import { queryValues, replayReason } from "./environmentStateVariants.js";

it("uses decoded names while retaining every recorded query value in order", () => {
  expect(
    queryValues(
      "?%66ields=*&fields=id&fields=two+words&=empty&flag&fields=%FF",
    ),
  ).toEqual(
    new Map([
      ["fields", ["*", "id", "two words", "\uFFFD"]],
      ["", ["empty"]],
      ["flag", [""]],
    ]),
  );
});

it.each([
  [undefined, false, false],
  ["?q=fields%3Did", false, false],
  ["?%66ields=%2A", true, false],
  ["?%66ields=%2A&fields=id", true, true],
  ["?fields%5Barticle%5D=", true, true],
  ["?%24SELECT=%2A", true, false],
  ["?fields=%FF", true, true],
  ["??fields=id", false, false],
] as const)(
  "preserves projection meaning for recorded query %s",
  (query, projects, selects) => {
    expect(projectsFields(query)).toBe(projects);
    expect(selectsSomeFields(query)).toBe(selects);
  },
);

it.each([
  [
    "?fields=two+words",
    "?fields=id",
    "?fields=two%20words&fields=*",
    undefined,
  ],
  ["?fields=*", "?fields=*", "?fields=*", "projection"],
  ["?fields=id", "?select=*", "?fields=*", undefined],
  ["?fields=id", "?fields=id", "?fields=id&fields=name", "projection"],
] as const)(
  "classifies %s and %s for the requested selection %s",
  (checked, replayed, requested, expected) => {
    const queries = [checked, replayed];
    expect(
      replayReason(
        { checked_record_ordinals: [0], projected_record_ordinals: [1] },
        queryValues(requested),
        (ordinal) => queries[ordinal],
      ),
    ).toBe(expected);
  },
);

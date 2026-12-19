import { expect, it } from "vitest";
import { recordPredicateCounts } from "../../scripts/verify/record-predicate-guard.mjs";

it("counts both function forms and does not depend on the parameter name", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray(input)';
  expect(
    recordPredicateCounts(`function isObject(input) { return ${predicate}; }`)
      .bodies,
  ).toBe(1);
  expect(
    recordPredicateCounts(`const isObject = (input) => ${predicate};`).bodies,
  ).toBe(1);
  expect(
    recordPredicateCounts(
      `const a = (input) => ${predicate}; const b = (input) => ${predicate};`,
    ).bodies,
  ).toBe(2);
});

it.each([
  [
    "with a type predicate",
    'const isObject = (input: unknown): input is Record<string, unknown> => {\n  return typeof input === "object" && input !== null && !Array.isArray(input);\n};',
  ],
  [
    "without a return annotation",
    'const isObject = (input) => { return typeof input === "object" && input !== null && !Array.isArray(input); };',
  ],
])(
  "counts a block-bodied arrow predicate %s and does not depend on the parameter name",
  (_, source) => {
    expect(recordPredicateCounts(source)).toMatchObject({
      named: 0,
      bodies: 1,
    });
  },
);

it("counts the same predicate with spaced arguments in both block forms", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray( input )';
  const source = `const arrow = (input) => { return ${predicate}; };
function declaration(input) { return ${predicate}; }`;
  expect(recordPredicateCounts(source)).toEqual({ named: 0, bodies: 2 });
});

it("counts a single-parameter arrow without parentheses", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray(input)';
  const source = `const expression = input => ${predicate};
const block = input => { return ${predicate}; };`;
  expect(recordPredicateCounts(source)).toEqual({ named: 0, bodies: 2 });
});

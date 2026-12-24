import { expect, it, vi } from "vitest";

const tokenize = vi.hoisted(() => vi.fn());

vi.mock("../../../scripts/verify/source-tokens.mjs", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../scripts/verify/source-tokens.mjs")
    >();
  return {
    ...actual,
    tokenize: (source: string) => {
      tokenize(source);
      return actual.tokenize(source);
    },
  };
});

import { recordPredicateCounts } from "../../../scripts/verify/record-predicate-guard.mjs";

it("does not tokenize sources that cannot contain the record predicate", () => {
  tokenize.mockClear();
  const source = `const typeName = typeof value;
const items = Array.isArray(value);`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 0,
    inline: 0,
  });
  expect(tokenize).not.toHaveBeenCalled();
});

it("tokenizes sources that can contain the predicate or its name", () => {
  tokenize.mockClear();
  const predicate = `typeof value === "object" &&
  value !== null &&
  !Array.isArray(value)`;
  expect(
    recordPredicateCounts(`const isObject = (value) => ${predicate};`),
  ).toEqual({ named: 0, bodies: 1, inline: 0 });
  expect(tokenize).toHaveBeenCalledTimes(1);
  expect(recordPredicateCounts("const isRecord = (value) => true;")).toEqual({
    named: 1,
    bodies: 0,
    inline: 0,
  });
  expect(tokenize).toHaveBeenCalledTimes(2);
});

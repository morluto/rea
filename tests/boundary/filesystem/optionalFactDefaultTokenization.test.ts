import { beforeEach, expect, it, vi } from "vitest";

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

import { optionalFactDefaultCount } from "../../../scripts/verify/optional-fact-default-guard.mjs";

beforeEach(() => tokenize.mockClear());

it("does not tokenize source without nullish coalescing", () => {
  expect(optionalFactDefaultCount("const count = 1;")).toBe(0);
  expect(optionalFactDefaultCount("const count = report.count || 0;")).toBe(0);
  expect(tokenize).not.toHaveBeenCalled();
});

it("still counts an optional fact default", () => {
  expect(optionalFactDefaultCount("const count = report.count ?? 0;")).toBe(1);
  expect(tokenize).toHaveBeenCalledTimes(1);
});

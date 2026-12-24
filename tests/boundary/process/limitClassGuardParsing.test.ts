import { parse } from "@babel/parser";
import { expect, it, vi } from "vitest";
import { localLimitErrorClassCount } from "../../../scripts/verify/limit-class-guard.mjs";

vi.mock("@babel/parser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@babel/parser")>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

it("skips the parser for inherited classes without a limit name", () => {
  const readTree = vi.mocked(parse);
  readTree.mockClear();

  expect(localLimitErrorClassCount("class ProbeFailure extends Error {}")).toBe(
    0,
  );
  expect(readTree).not.toHaveBeenCalled();

  expect(localLimitErrorClassCount("class ProbeLimit extends Error {}")).toBe(
    1,
  );
  expect(readTree).toHaveBeenCalledTimes(1);
});

it("still parses escaped identifiers before matching their decoded name", () => {
  expect(
    localLimitErrorClassCount(
      String.raw`class Probe\u004cimit extends Error {}`,
    ),
  ).toBe(1);
});

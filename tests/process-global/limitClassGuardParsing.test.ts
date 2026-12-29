import { parse } from "@babel/parser";
import { expect, it, vi } from "vitest";
import { localLimitErrorClassCount } from "../../scripts/verify/limit-class-guard.mjs";

vi.mock("@babel/parser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@babel/parser")>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

it("skips the parser for a class without inheritance", () => {
  const readTree = vi.mocked(parse);
  readTree.mockClear();

  expect(localLimitErrorClassCount("class ProbeLimit {}")).toBe(0);
  expect(readTree).not.toHaveBeenCalled();

  expect(localLimitErrorClassCount("class ProbeLimit extends Error {}")).toBe(
    1,
  );
  expect(readTree).toHaveBeenCalledTimes(1);
});

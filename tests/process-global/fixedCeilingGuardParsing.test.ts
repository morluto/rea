import ts from "typescript6";
import { expect, it, vi } from "vitest";
import { fixedCeilingFacts } from "../../scripts/verify/fixed-ceiling-guard.mjs";

const PATH = "src/probe/Probe.ts";

vi.mock("typescript6", async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof ts }>();
  return {
    ...actual,
    default: {
      ...actual.default,
      createSourceFile: vi.fn(actual.default.createSourceFile),
    },
  };
});

it("skips the parser for source without fixed-ceiling facts", () => {
  const parse = vi.mocked(ts.createSourceFile);
  parse.mockClear();

  expect(fixedCeilingFacts("const a = 1;", PATH)).toEqual({
    declarations: new Map(),
    authoredOnlyRefusals: 0,
  });
  expect(
    fixedCeilingFacts(String.raw`const digits = /\d+\s*/u;`, PATH),
  ).toEqual({ declarations: new Map(), authoredOnlyRefusals: 0 });
  expect(parse).not.toHaveBeenCalled();

  expect([
    ...fixedCeilingFacts('fixedAllowanceOptions("a")', PATH).declarations,
  ]).toEqual([['"a"', 1]]);
  expect(parse).toHaveBeenCalledTimes(1);
});

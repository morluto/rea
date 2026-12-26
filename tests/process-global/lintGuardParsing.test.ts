import ts from "typescript6";
import { expect, it, vi } from "vitest";
import { fixedCeilingFacts } from "../../scripts/verify/fixed-ceiling-guard.mjs";
import { namedCompletenessEnumLines } from "../../scripts/verify/named-completeness-enum-guard.mjs";
import { discoverNumericLimitUses } from "../../scripts/verify/rea-numeric-limits.mjs";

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

it("skips unrelated environment names and regexes but parses dynamic keys", () => {
  const parse = vi.mocked(ts.createSourceFile);
  parse.mockClear();
  discoverNumericLimitUses([
    { path: PATH, source: "const environment = {};" },
    { path: PATH, source: String.raw`const digits = /\d+\s*/u;` },
  ]);
  expect(parse).not.toHaveBeenCalled();

  const found = discoverNumericLimitUses([
    { path: PATH, source: "process.env[key]" },
  ]);
  expect(found.unresolved).toHaveLength(1);
  expect(parse).toHaveBeenCalledTimes(1);
});

it("checks each numeric limit source before requesting the next one", () => {
  const parse = vi.mocked(ts.createSourceFile);
  parse.mockClear();
  function* files() {
    const source = "Number(process.env.REA_SAMPLE_MAX_BYTES)";
    yield { path: PATH, source };
    expect(parse).toHaveBeenCalledTimes(1);
    yield { path: "src/other.ts", source };
  }
  const found = discoverNumericLimitUses(files());
  expect(
    found.get("REA_SAMPLE_MAX_BYTES")?.sites.map((site) => site.path),
  ).toEqual([PATH, "src/other.ts"]);
});

it("skips unrelated enum escapes but parses an escaped complete status", () => {
  const parse = vi.mocked(ts.createSourceFile);
  parse.mockClear();
  expect(
    namedCompletenessEnumLines(String.raw`z.enum(STATUS); /\d+/u;`),
  ).toEqual([]);
  expect(parse).not.toHaveBeenCalled();

  expect(
    namedCompletenessEnumLines(
      String.raw`const STATUS = ["co\mplete"] as const; z.enum(STATUS);`,
    ),
  ).toEqual([1]);
  expect(parse).toHaveBeenCalledTimes(1);
});

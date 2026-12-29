import { expect, it } from "vitest";
import { localCompletenessEnumCount } from "../../scripts/verify/completeness-enum-guard.mjs";
import { namedCompletenessEnumLines } from "../../scripts/verify/named-completeness-enum-guard.mjs";
import { blankComments } from "../../scripts/verify/source-tokens.mjs";

it("counts inline and chained local completeness enums", () => {
  expect(localCompletenessEnumCount('z.enum(["complete", "partial"])')).toBe(1);
  expect(
    localCompletenessEnumCount(
      'note_coverage: z\n  .enum(["complete", "partial"])\n  .describe("x")',
    ),
  ).toBe(1);
  expect(
    localCompletenessEnumCount('z.enum([\n  "complete",\n  "partial",\n])'),
  ).toBe(1);
});

it("ignores enums without a complete literal", () => {
  expect(localCompletenessEnumCount('z.enum(["partial", "unknown"])')).toBe(0);
  expect(localCompletenessEnumCount('z.enum(["completed"])')).toBe(0);
});

it("does not count a detail level", () => {
  expect(
    localCompletenessEnumCount('detail: z\n  .enum(["complete", "summary"])'),
  ).toBe(0);
  expect(
    localCompletenessEnumCount(
      'z.enum(["complete", "summary", "records", "links"])',
    ),
  ).toBe(0);
});

const marked = (source: string) =>
  localCompletenessEnumCount(blankComments(source), { source });

it("finds a split enum after blanking comments and ignores commented-out enums", () => {
  expect(marked('z /* schema */ .enum(["complete", "partial"])')).toBe(1);
  expect(marked('// z.enum(["complete", "partial"])')).toBe(0);
});

it("exempts an enum marked with a reason for each non-coverage meaning", () => {
  for (const name of ["detail-level", "lifecycle-state", "domain-vocabulary"])
    expect(
      marked(
        `// ${name}: not coverage.\nstate: z.enum(["complete", "failed"]),`,
      ),
    ).toBe(0);
  expect(
    marked(
      '// lifecycle-state: how far it ran.\nstate: z\n  .enum(["complete", "failed"]),',
    ),
  ).toBe(0);
  expect(
    marked('state: z.enum(["complete", "failed"]), // lifecycle-state: ran.'),
  ).toBe(0);
});

it("still counts an unmarked, unreasoned or other-guard enum", () => {
  expect(marked('state: z.enum(["complete", "partial"]),')).toBe(1);
  expect(
    marked('// lifecycle-state:\nstate: z.enum(["complete", "failed"]),'),
  ).toBe(1);
  expect(
    marked(
      '// generation-cap: another guard.\nstate: z.enum(["complete", "failed"]),',
    ),
  ).toBe(1);
  expect(
    marked(
      '/* domain-vocabulary: block comment. */\nstate: z.enum(["complete", "x"]),',
    ),
  ).toBe(1);
  expect(
    marked(
      '// detail-level: request.\ndetail: z.enum(["complete", "summary"]),\nstatus: z.enum(["complete", "partial"]),',
    ),
  ).toBe(1);
});

it("resolves named literal tuples and applies the existing vocabulary exclusions", () => {
  expect(
    namedCompletenessEnumLines(
      'const STATUS = ["complete", "partial"] as const;\nz.enum(STATUS);',
    ),
  ).toEqual([2]);
  expect(
    namedCompletenessEnumLines(
      "const STATUS = ['complete', 'failed'] as const;\nexport const schema = z.enum(STATUS, { description: 'x' });",
    ),
  ).toEqual([2]);
  expect(
    namedCompletenessEnumLines(
      'const DETAILS = ["complete", "summary"] as const; z.enum(DETAILS);',
    ),
  ).toEqual([]);
  expect(namedCompletenessEnumLines("z.enum(UNKNOWN_STATUSES)")).toEqual([]);
  expect(
    namedCompletenessEnumLines(
      'import { STATUS } from "./unknown.js"; z.enum(STATUS);',
    ),
  ).toEqual([]);
});

it("checks escaped tuple values and enum names", () => {
  expect(
    namedCompletenessEnumLines(
      String.raw`const STATUS = ["co\x6dplete", "partial"] as const;
z.enum(STATUS);`,
    ),
  ).toEqual([2]);
  expect(
    namedCompletenessEnumLines(
      String.raw`const STATUS = ["co\u006dplete"] as const;
z.en\u0075m(STATUS);`,
    ),
  ).toEqual([2]);
});

it("resolves both directions of lexical shadowing", () => {
  expect(
    namedCompletenessEnumLines(
      'const STATUS = ["complete", "partial"] as const;\n' +
        'function schema() { const STATUS = ["open", "closed"] as const; return z.enum(STATUS); }',
    ),
  ).toEqual([]);
  expect(
    namedCompletenessEnumLines(
      'const STATUS = ["open", "closed"] as const;\n' +
        'function schema() { const STATUS = ["complete", "partial"] as const; return z.enum(STATUS); }',
    ),
  ).toEqual([2]);
  expect(
    namedCompletenessEnumLines(
      'const STATUS = ["complete", "partial"] as const;\n' +
        'function schema(STATUS: ["open", "closed"]) { return z.enum(STATUS); }',
    ),
  ).toEqual([]);
});

it("resolves a tuple with a multiline type annotation", () => {
  expect(
    namedCompletenessEnumLines(`const STATUS: readonly [
    "complete",
    "partial",
  ] = ["complete", "partial"];
  z.enum(STATUS);`),
  ).toEqual([5]);
});

it("keeps reason markers working at the named call", () => {
  const source = 'const STATUS = ["complete", "failed"] as const;\n';
  expect(
    namedCompletenessEnumLines(source + "const status = z.enum(STATUS);"),
  ).toEqual([2]);
  expect(
    namedCompletenessEnumLines(
      source +
        "// lifecycle-state: how far it ran.\nconst status = z.enum(STATUS);",
    ),
  ).toEqual([]);
});

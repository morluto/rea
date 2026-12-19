import { expect, it } from "vitest";
import { localCompletenessEnumCount } from "../../scripts/verify/completeness-enum-guard.mjs";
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

it("counts a local completeness enum built from a constant tuple", () => {
  expect(
    localCompletenessEnumCount(
      'const COMPLETENESS_STATUSES = ["complete", "partial"] as const;\nconst schema = z.enum(COMPLETENESS_STATUSES);',
    ),
  ).toBe(1);
  expect(
    localCompletenessEnumCount(
      "const STATUSES = ['complete', 'failed'] as const;\nexport const schema = z.enum(STATUSES, { description: 'x' });",
    ),
  ).toBe(1);
  expect(
    localCompletenessEnumCount(
      'const DETAILS = ["complete", "summary"] as const;\nz.enum(DETAILS)',
    ),
  ).toBe(0);
  expect(localCompletenessEnumCount("z.enum(UNKNOWN_STATUSES)")).toBe(0);
});

it("keeps reason markers working for a constant tuple", () => {
  expect(
    marked(
      'const STATUSES = ["complete", "failed"] as const;\n// lifecycle-state: how far it ran.\nstate: z.enum(STATUSES),',
    ),
  ).toBe(0);
  expect(
    marked(
      'const STATUSES = ["complete", "failed"] as const;\nstate: z.enum(STATUSES),',
    ),
  ).toBe(1);
});

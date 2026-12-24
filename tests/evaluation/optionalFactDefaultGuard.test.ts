import { expect, it } from "vitest";
import {
  isComparisonOrCountFile,
  optionalFactDefaultCount,
} from "../../scripts/verify/optional-fact-default-guard.mjs";

const expectDefaultCount = (source: string, expected: number): void => {
  expect(optionalFactDefaultCount(source), source).toBe(expected);
};

it("counts property reads defaulted to 0, [] or false in any layout", () => {
  expectDefaultCount("const n = report.count ?? 0;", 1);
  expectDefaultCount("side?.omitted_fields ?? 0", 1);
  expectDefaultCount("const xs = result.items ?? [];", 1);
  expectDefaultCount("flags.complete ?? false", 1);
  expectDefaultCount("const n =\n  report.count ??\n  0;\n", 1);
  expectDefaultCount("(left.exported_types?.length ?? 0)", 1);
  expectDefaultCount("left.count ?? right.count ?? 0", 1);
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst n = left.count ??\n  right.count ?? 0;",
    0,
  );
});

it("ignores accumulators, indexed reads and other defaults", () => {
  expectDefaultCount("counts.get(key) ?? 0", 0);
  expectDefaultCount("bytes[offset] ?? 0", 0);
  expectDefaultCount("report.count ?? 0.5", 0);
  expectDefaultCount("report.count ?? 10", 0);
  expectDefaultCount("report.count ?? null", 0);
  expectDefaultCount("report.count ?? fallback.count", 0);
});

it("honours an exemption marker that gives a reason", () => {
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = page.offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "const offset = page.offset ?? 0; // optional-fact-default: request default, not observed",
    0,
  );
  expectDefaultCount("// e.g. report.count ?? 0 hides unknown", 0);
  expectDefaultCount("/* paging note */ const n = report.count ?? 0;", 1);
  expectDefaultCount(
    "/*\n  report.count ?? 0 would hide unknown\n*/\nconst url = 'https://x';",
    0,
  );
  expectDefaultCount("const u = 'https://x'; const n = r.count ?? 0;", 1);
  expectDefaultCount(
    "// optional-fact-default:\nconst offset = page.offset ?? 0;",
    1,
  );
  expectDefaultCount(
    "// optional-fact-default: request option\nconst offset = page.offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "// optional-fact-default: request default, not observed\n\nconst n = report.count ?? 0;",
    1,
  );
});

it("counts executable defaults only, whatever strings and regular expressions hold", () => {
  expectDefaultCount('const example = "report.count ?? 0";', 0);
  expectDefaultCount("const t = `${a} report.count ?? 0`;", 0);
  expectDefaultCount("const pattern = /[/*]/; const n = report.count ?? 0;", 1);
  expectDefaultCount("const p = /a\\/\\//u; const n = report.count ?? 0;", 1);
  expectDefaultCount(
    'const s = "optional-fact-default: not a real reason"; const n = report.count ?? 0;',
    1,
  );
});

it("tracks template substitutions and division", () => {
  expectDefaultCount(
    "const s = `${/[/*]/.test(name)}`;\nconst n = report.count ?? 0;",
    1,
  );
  expectDefaultCount(
    "const s = `${a} and ${/[/*]/.test(b)}`;\nconst n = report.count ?? 0;",
    1,
  );
  expectDefaultCount(
    "const r = `${a}` / 2; const n = report.count ?? 0; // /",
    1,
  );
  for (const name of ["return", "typeof", "in", "yield"])
    expectDefaultCount(`const r = row.${name} / (report.count ?? 0);`, 1);
  expectDefaultCount(
    "const t = `${{ a: 1 }.a} x ?? 0`; const n = report.count ?? 0;",
    1,
  );
  expectDefaultCount(
    "const r = total / 2; const n = report.count ?? 0; // /",
    1,
  );
  expectDefaultCount(
    "const ratio = policy.if(ready) / (report.count ?? 0);",
    1,
  );
  expectDefaultCount("const n = (report.count ?? 0) + 1;", 1);
  expectDefaultCount("const n = report.count ?? 0 + 1;", 0);
  expectDefaultCount("const m = report.mask ?? 0 | fallbackMask;", 0);
  expectDefaultCount("f(report.count ?? 0, other.items ?? [])", 2);
  expectDefaultCount("const n = cond ? report.count ?? 0 : 1;", 1);
});

it("counts defaults in template substitutions and after postfix updates", () => {
  expectDefaultCount("const s = `${report.count ?? 0}`;", 1);
  expectDefaultCount("const s = `${report.count ?? 0\n}`;", 1);
  expectDefaultCount("const ratio = i++ / (report.count ?? 0);", 1);
  expectDefaultCount("const ratio = i-- / (report.count ?? 0);", 1);
  expectDefaultCount("const ratio = value! / (report.count ?? 0);", 1);
  expectDefaultCount("const ratio = f()! / (report.count ?? 0);", 1);
  expectDefaultCount("const ok = !/(report.count ?? 0)/u.test(s);", 0);
  expectDefaultCount(
    "export default !/[/*]/.test(s); const n = report.count ?? 0;",
    1,
  );
  expectDefaultCount("export default !/(report.count ?? 0)/u.test(s);", 0);
  expectDefaultCount("export default /[/*]/; const n = report.count ?? 0;", 1);
});

it("does not let a nested expression's marker exempt an outer default", () => {
  expectDefaultCount(
    "const n = build(\n  // optional-fact-default: request default, not an observation\n  options.offset ?? 0,\n).count ?? 0;",
    1,
  );
});

it("exempts a default whose operand starts on an earlier line", () => {
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = getOptions(\n  request,\n).offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = pages[\n  index\n]?.options.offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "const offset = getOptions(\n  request,\n).offset ?? 0;",
    1,
  );
});

it("tracks the operand through non-null assertions", () => {
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = getOptions(\n  request,\n)!.offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "const offset = getOptions(\n  request,\n)!.offset ?? 0;",
    1,
  );
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = pages[\n  index\n]?.options!.offset ?? 0;",
    0,
  );
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst offset = parsed\n  .options!.offset ?? 0;",
    0,
  );
});

it.each(["getOptions!\n  (request).offset", "pages!\n  [index].offset"])(
  "tracks an asserted callee or index receiver in %j",
  (operand) => {
    const statement = `const offset = ${operand} ?? 0;`;
    expectDefaultCount(
      `// optional-fact-default: request default, not an observation\n${statement}`,
      0,
    );
    expectDefaultCount(statement, 1);
  },
);

it("counts property reads asserted non-null before the default", () => {
  expectDefaultCount("const n = report.count! ?? 0;", 1);
  expectDefaultCount("const n = report?.count! ?? 0;", 1);
  expectDefaultCount("const n = report?.count!! ?? 0;", 1);
  expectDefaultCount("side?.omitted_fields! ?? [];", 1);
  expectDefaultCount("const flag = result.complete! ?? false;", 1);
  expectDefaultCount("const n = report.count!\n  ?? 0;", 1);
  expectDefaultCount(
    "// optional-fact-default: request default, not an observation\nconst n = report.count! ?? 0;",
    0,
  );
});

it("selects comparison, coverage and count files only", () => {
  expect(isComparisonOrCountFile("src/domain/artifactComparison.ts")).toBe(
    true,
  );
  expect(
    isComparisonOrCountFile("src/domain/process/processCaptureCoverage.ts"),
  ).toBe(true);
  expect(isComparisonOrCountFile("src/domain/evidence.ts")).toBe(false);
});

import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixedCeilingFacts } from "../../scripts/verify/fixed-ceiling-guard.mjs";
import {
  checkAuthoredOnlyBaseline,
  compareAuthoredOnlyRefusals,
  compareFixedCeilings,
} from "../../scripts/verify/fixed-ceilings.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const PATH = "src/probe/Probe.ts";

it("finds each fixed-ceiling declaration by the allowance it names", () => {
  const { declarations: found } = fixedCeilingFacts(
    [
      'const a = fixedAllowanceOptions("The probe table allowance", "count", { limit: 4 });',
      'const b = fixedProducerInputAllowance(MAX_PROBE_BYTES, "The probe input allowance");',
      'const c = artifactFixedLimitFailure({ name: "The probe path allowance", kind: "parser" }, "x");',
      'const d = { fixedAllowance: { name:\n  "The inline allowance", kind: "capture" } };',
      "const e = { fixedAllowance: cause.fixedAllowance };",
      'const f = fixedNativeAllowance("The probe native allowance", "parser", 8, "bytes");',
    ].join("\n"),
    PATH,
  );
  expect([...found.keys()]).toEqual([
    '"The probe table allowance"',
    '"The probe input allowance"',
    '"The probe path allowance"',
    '"The inline allowance"',
    '"The probe native allowance"',
  ]);
  expect(found.get('"The inline allowance"')).toBe(4);
});

it("keeps escaped declarations even without a literal helper or property name", () => {
  const { declarations } = fixedCeilingFacts(
    String.raw`f\u0069xedNativeAllowance("native");
const options = { "fixed\x41llowance": { name: "inline" } };`,
    PATH,
  );
  expect([...declarations]).toEqual([
    ['"native"', 1],
    ['"inline"', 2],
  ]);
});

it.each([
  'fixedAllowanceOptions("a")',
  'fixedNativeAllowance("a")',
  'fixedProducerInputAllowance(1, "a")',
  'artifactFixedLimitFailure("a")',
  'const options = { fixedAllowance: { name: "a" } }',
])("recognizes a standalone declaration in %s", (source) => {
  expect([...fixedCeilingFacts(source, PATH).declarations]).toEqual([
    ['"a"', 1],
  ]);
});

it.each([
  'new AnalysisResourceConstraintError(op, "memory", m, {}, { remediationAction: "Retry." })',
  'parseLimitConstraint(op, "capacity", cause, { remediationAction: "Retry." })',
])("counts a standalone authored refusal in %s", (source) => {
  expect(fixedCeilingFacts(source, PATH).authoredOnlyRefusals).toBe(1);
});

it("counts refusals whose only recovery is authored prose", () => {
  const authored = [
    'new AnalysisResourceConstraintError(op, "memory", m, {}, { retryable: false, remediationAction: "Raise max_entries." });',
    'parseLimitConstraint(op, "capacity", cause, { remediationAction: "Raise max_depth." });',
    'parseLimitConstraint(op, "capacity", cause, entries ? { remediationAction: "Raise max_entries." } : fixedAllowanceOptions("x", "parser"));',
  ].join("\n");
  expect(fixedCeilingFacts(authored, PATH).authoredOnlyRefusals).toBe(3);
  const owned = [
    'new AnalysisResourceConstraintError(op, "memory", m, {}, { limit, remediationAction: "Raise it." });',
    'parseLimitConstraint(op, "memory", cause, { ...fixedAllowanceOptions("x", "parser") });',
    'new AnalysisResourceConstraintError(op, "capacity", m, {}, { measuredExhaustion: true, remediationAction: "Wait." });',
    'new AnalysisResourceConstraintError(op, "memory", m, {}, { hostCapacity, retryable: false });',
    'parseLimitConstraint(op, "memory", cause, recovery(input));',
  ].join("\n");
  expect(fixedCeilingFacts(owned, PATH).authoredOnlyRefusals).toBe(0);
});

it("counts authored-only refusals behind a type-only expression wrapper", () => {
  const authored = [
    'parseLimitConstraint(op, "capacity", cause, { remediationAction: "Raise max_depth." } as const);',
    'parseLimitConstraint(op, "capacity", cause, { remediationAction: "Raise max_depth." } satisfies object);',
    'parseLimitConstraint(op, "capacity", cause, ({ remediationAction: "Raise max_depth." })!);',
    'new AnalysisResourceConstraintError(op, "memory", m, {}, { retryable: false, remediationAction: "Raise." } as const);',
  ].join("\n");
  expect(fixedCeilingFacts(authored, PATH).authoredOnlyRefusals).toBe(4);
  const listener =
    'new AnalysisResourceConstraintError(op, "transport", m, {}, { cause, remediationAction: cause.remediationAction, diagnostics: { listener_failure: { kind: failure.kind }, listener_phase: cause.phase } } as const);';
  expect(fixedCeilingFacts(listener, PATH).authoredOnlyRefusals).toBe(0);
});

it("distinguishes forwarded listener recovery from authored budget prose", () => {
  const listener =
    'new AnalysisResourceConstraintError(op, "transport", m, {}, { cause, remediationAction: cause.remediationAction, diagnostics: { listener_failure: { kind: failure.kind }, listener_phase: cause.phase } });';
  expect(fixedCeilingFacts(listener, PATH).authoredOnlyRefusals).toBe(0);
  const authored = [
    listener.replace("cause.remediationAction", '"Raise max_bytes."'),
    listener.replace("cause.remediationAction", "unrelated.remediationAction"),
    listener.replace("listener_phase", "other_phase"),
    listener.replace('"transport"', '"memory"'),
    'new AnalysisResourceConstraintError(op, "transport", m, {}, { remediationAction: "Raise max_bytes." });',
  ].join("\n");
  expect(fixedCeilingFacts(authored, PATH).authoredOnlyRefusals).toBe(5);
});

it("requires every declaration to be registered with a class and reason", () => {
  const declarations = new Map([
    [
      PATH,
      new Map([
        ['"The probe table allowance"', 3],
        ['"The probe frame"', 9],
      ]),
    ],
  ]);
  expect(
    compareFixedCeilings(declarations, {
      [PATH]: {
        '"The probe frame"': {
          class: "protocol",
          reason: "The stdio frame floor.",
        },
      },
    }),
  ).toEqual([
    expect.stringContaining(
      `${PATH}:3 declares fixed ceiling "The probe table allowance"`,
    ),
  ]);
  expect(
    compareFixedCeilings(declarations, {
      [PATH]: {
        '"The probe table allowance"': { class: "pending", reason: "Policy." },
        '"The probe frame"': { class: "bytes", reason: "" },
        '"A removed allowance"': { class: "format", reason: "Gone." },
      },
    }),
  ).toEqual([
    expect.stringContaining("names no tracking issue"),
    expect.stringContaining('has class "bytes"'),
    expect.stringContaining("states no reason"),
    expect.stringContaining("remove the stale entry"),
  ]);
});

it("requires a positive issue number for a pending ceiling", () => {
  const allowance = '"The probe table allowance"';
  const declarations = new Map([[PATH, new Map([[allowance, 3]])]]);
  const compare = (issue: unknown) =>
    compareFixedCeilings(declarations, {
      [PATH]: {
        [allowance]: { class: "pending", reason: "Policy.", issue },
      },
    });
  for (const issue of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1])
    expect(compare(issue)).toEqual([
      expect.stringContaining("names no tracking issue"),
    ]);
  expect(compare(1)).toEqual([]);
});

it("lets the authored-only refusal count shrink but never grow", () => {
  const grown = compareAuthoredOnlyRefusals(
    new Map([[PATH, 2]]),
    { [PATH]: 1 },
    false,
  );
  expect(grown.failures).toEqual([
    expect.stringContaining(`${PATH}: 2 (baseline 1)`),
  ]);
  expect(
    compareAuthoredOnlyRefusals(new Map(), { [PATH]: 1 }, false).failures,
  ).toEqual([expect.stringContaining("--shrink-baselines")]);
  expect(compareAuthoredOnlyRefusals(new Map(), { [PATH]: 1 }, true)).toEqual({
    failures: [],
    baseline: {},
  });
});

it("deletes the baseline when its last authored-only refusal is removed", async () => {
  const root = await createTestTempDirectory("rea-fixed-ceiling-baseline-");
  const path = join(root, "untyped-budget-refusal-baseline.json");
  await writeFile(path, `${JSON.stringify({ [PATH]: 1 }, null, 2)}\n`);
  expect(await checkAuthoredOnlyBaseline(path, new Map(), false)).toEqual([
    expect.stringContaining("--shrink-baselines"),
  ]);
  expect(await checkAuthoredOnlyBaseline(path, new Map(), true)).toEqual([]);
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await checkAuthoredOnlyBaseline(path, new Map(), false)).toEqual([]);
  expect(
    await checkAuthoredOnlyBaseline(path, new Map([[PATH, 1]]), false),
  ).toEqual([expect.stringContaining(`${PATH}: 1 (baseline 0)`)]);
});

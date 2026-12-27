import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { MAXIMUM_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES } from "../../../src/domain/analysisResourceLimits.js";
import { javaScriptMemberMutationRefusal } from "../../../src/domain/javascript/javascriptSemanticWorkAllowance.js";
import { metroContext } from "../../fixtures/javascriptMetroContext.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analyzeJavaScriptApplication } from "../../support/javascriptApplicationScope.js";

const SOURCE = [
  "function probe(input, env) { var m; if (env.first) m = env.first.info;",
  ...Array.from(
    { length: 4 },
    (_, index) =>
      `if (/case${String(index)}/.test(input)) m = m[${String(index % 2)}];`,
  ),
  "m[1] = input.length; return m; } module.exports = probe;",
].join(" ");

const createApplication = async (source = SOURCE): Promise<string> => {
  const root = await createTestTempDirectory("rea-member-mutation-setting-");
  const app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, "main.js"), `${source}\n`);
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name: "fixture", main: "main.js" }),
  );
  return app;
};

const sourceFailure = (value: unknown): Record<string, unknown> | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.analysis_failure === "object" &&
    record.analysis_failure !== null
  )
    return record.analysis_failure as Record<string, unknown>;
  for (const child of Object.values(record)) {
    const found = sourceFailure(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

const refusedCoverage = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const coverage = record.analysis_coverage as
    | { readonly examination?: { readonly refused_phase?: string } }
    | undefined;
  if (coverage?.examination?.refused_phase !== undefined) return record;
  for (const child of Object.values(record)) {
    const found = refusedCoverage(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

it("applies the selected member-mutation allowance and reports it on refusal", async () => {
  const app = await createApplication();
  const admitted = await analyzeJavaScriptApplication({ input_path: app });
  if (!admitted.ok) throw admitted.error;
  expect(sourceFailure(admitted.value)).toBeUndefined();
  const cases = [
    {
      options: {
        environment: { REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES: "8" },
      },
      source: "setting",
    },
    {
      options: {
        environment: { REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES: "16" },
        settings: () => ({
          revision: 1,
          overrides: { "javascript.member_mutation_alias_states": 8 },
        }),
      },
      source: "runtime",
    },
  ] as const;
  for (const { options, source } of cases) {
    const refused = await analyzeJavaScriptApplication(
      { input_path: app },
      options,
    );
    if (!refused.ok) throw refused.error;
    const owner = javaScriptMemberMutationRefusal(
      "analyze_javascript_application",
      { aliasStates: 8, source },
    );
    expect(sourceFailure(refused.value), source).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          setting: "javascript.member_mutation_alias_states",
          effective_value: 8,
          source,
          unit: "count",
          minimum: 1,
          maximum: MAXIMUM_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES,
          update_mode: "runtime",
        },
      },
      remediation: { action: projectAnalysisError(owner).remediation.action },
    });
    expect(refusedCoverage(refused.value), source).toMatchObject({
      path: "main.js",
      parse_status: "partial",
      analysis_coverage: {
        syntax: { status: "complete", error_count: 0 },
        examination: {
          status: "not-examined",
          refused_phase: "member-mutations",
        },
      },
    });
    expect(
      (
        refused.value.normalized_result as {
          readonly statistics: { readonly parsed_javascript_files: number };
        }
      ).statistics.parsed_javascript_files,
    ).toBe(1);
  }
  const raised = await analyzeJavaScriptApplication(
    { input_path: app },
    { environment: { REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES: "4096" } },
  );
  if (!raised.ok) throw raised.error;
  expect(sourceFailure(raised.value)).toBeUndefined();
  expect(refusedCoverage(raised.value)).toBeUndefined();
});

it.each([
  { objectBinding: "", paths: ["/", "/account"] },
  { objectBinding: "const Object = { defineProperties() {} };", paths: [] },
])(
  "keeps only independently recovered Expo routes when member mutations are refused ($objectBinding)",
  async ({ objectBinding, paths }) => {
    const context = metroContext([
      "./_layout.tsx",
      "./index.tsx",
      "./account.tsx",
    ]);
    const app = await createApplication(
      `${objectBinding}\n${context}\n${SOURCE}`,
    );
    const result = await analyzeJavaScriptApplication(
      { input_path: app },
      { environment: { REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES: "8" } },
    );
    if (!result.ok) throw result.error;
    expect(sourceFailure(result.value)).toMatchObject({
      code: "resource_constraint",
      details: {
        limit: { setting: "javascript.member_mutation_alias_states" },
      },
    });
    expect(result.value.normalized_result).toMatchObject({
      route_inventory: {
        coverage: {
          source_parsing: "complete",
          candidate_enumeration: "partial",
          application_routes: "unknown",
        },
        routes: paths.map((path) => ({
          path,
          confidence: "low",
          mechanisms: ["expo-router-context-key"],
        })),
      },
    });
  },
);

it("refuses a malformed launch seed before analysis", async () => {
  const app = await createApplication();
  const refused = await analyzeJavaScriptApplication(
    { input_path: app },
    { environment: { REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES: "0" } },
  );
  if (refused.ok) throw new Error("A malformed seed was admitted");
  expect(refused.error._tag).toBe("ConfigurationError");
});

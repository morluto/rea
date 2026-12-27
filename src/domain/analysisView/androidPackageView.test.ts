import { projectView as project } from "../../../tests/fixtures/projectAnalysisView.js";
import {
  androidPackageComponent as component,
  androidPackageReport as report,
} from "../../../tests/fixtures/androidPackageReport.js";
import { expect, it } from "vitest";
import { androidResultSchemas } from "../android/androidAnalysis.js";
import { createEvidence } from "../evidence.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  androidComponentSummaryViewResultSchema,
  androidComponentsViewResultSchema,
  androidPackageSummaryViewResultSchema,
} from "./summarySchemas/androidSummarySchemas.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const parent = (value = report()): AnalysisViewParent => {
  const evidence = createEvidence(
    { path: "/retained.apk", sha256: "a".repeat(64), format: "apk" },
    { id: "jadx", name: "JADX", version: "0.0.0" },
    {
      operation: "inspect_android_package",
      parameters: {},
      result: value,
      limitations: ["Parent condition"],
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: value,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

const componentPage = (
  source: AnalysisViewParent,
  selection: Record<string, unknown>,
) =>
  androidComponentsViewResultSchema.parse(
    project(source, { kind: "android", facet: "components", ...selection }),
  );

it("keeps parent ordinals, duplicate declarations and coverage after filtering, paging and field selection", () => {
  const source = parent();
  const before = JSON.stringify(source);
  const page = componentPage(source, {
    names: [".One"],
    actions: ["VIEW"],
    kinds: ["activity"],
    offset: 1,
    limit: 1,
    fields: ["name", "declaration_index"],
  });
  expect(page.items).toEqual([
    {
      source_index: 2,
      name: "example.One",
      declaration_index: 30,
      declaration_coverage: "partial",
    },
  ]);
  expect(page.coverage).toMatchObject({
    total: 2,
    examined: 1,
    exhausted: true,
  });
  expect(page.source_components).toBe(3);
  expect(page.source_status).toBe("partial");
  expect(page.artifact).toEqual({
    path: "/retained.apk",
    sha256: "a".repeat(64),
  });
  expect(page.parent_evidence_id).toBe(source.evidenceId);
  expect(page.limitations).toEqual(
    expect.arrayContaining(["Parent condition", "Producer component limit"]),
  );
  expect(JSON.stringify(source)).toBe(before);
});

it("refuses a component without its declaration facets instead of reporting them unknown", () => {
  const { declaration_coverage: _coverage, ...unrecorded } =
    component("unrecorded.Class");
  const result = projectAnalysisView(
    parent({
      ...report(),
      components: { status: "complete", items: [unrecorded], limitations: [] },
    } as unknown as ReturnType<typeof report>),
    analysisViewRequestSchema.parse({ kind: "android", facet: "components" }),
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        {
          path: [
            "source",
            "normalized_result",
            "components",
            "items",
            0,
            "declaration_coverage",
          ],
        },
      ],
    },
  });
});

it.each([
  {
    label: "malformed package name and permissions",
    declaration: {},
    reportFields: { package_name: 42, permissions: 17 },
  },
  {
    label: "malformed component name and authorities",
    declaration: { name: 42, authorities: "example.Provider" },
  },
  {
    label: "malformed intent filter priority and data",
    declaration: {
      intent_filters: [
        {
          source_index: 0,
          location: null,
          priority: 42,
          actions: [],
          categories: [],
          data: [null],
          coverage: "complete",
        },
      ],
    },
  },
])(
  "preserves the report schema diagnostics for $label in summaries",
  ({ declaration, reportFields }) => {
    const value = report([component("example.Main", declaration)]);
    Object.assign(value, reportFields);
    const canonical =
      androidResultSchemas.inspect_android_package.safeParse(value);
    if (canonical.success)
      throw new Error("Expected a malformed Android report");
    expect(
      projectAnalysisView(
        parent(value),
        analysisViewRequestSchema.parse({ kind: "summary" }),
      ),
    ).toMatchObject({
      ok: false,
      error: { cause: { issues: canonical.error.issues } },
    });
  },
);

it("counts explicit exported declarations separately from defaults and declaration coverage", () => {
  const source = parent();
  const summary = androidComponentSummaryViewResultSchema.parse(
    project(source, { kind: "android", facet: "component-summary" }),
  );
  expect(summary.summary).toEqual({
    matching_components: 3,
    by_kind: {
      activity: 2,
      "activity-alias": 0,
      service: 0,
      receiver: 1,
      provider: 0,
    },
    exported_declarations: { true: 1, false: 1, unknown: 1 },
    exported_defaults: { true: 1, false: 0, unknown: 2 },
    declaration_coverage: { complete: 2, partial: 1 },
  });
  const packageSummary = androidPackageSummaryViewResultSchema.parse(
    project(source, { kind: "summary" }),
  );
  expect(packageSummary.summary.components).toMatchObject(summary.summary);
  const explicit = componentPage(source, { exported: true, fields: [] });
  expect(explicit.items.map((row) => row.source_index)).toEqual([0]);
  const unknown = androidComponentSummaryViewResultSchema.parse(
    project(source, {
      kind: "android",
      facet: "component-summary",
      exported: null,
    }),
  );
  expect(unknown.summary.matching_components).toBe(1);
  expect(unknown.summary.exported_defaults.true).toBe(1);
});

it("preserves partial source coverage on empty filtered pages and never turns empty filters into all rows", () => {
  for (const selection of [
    { actions: [] },
    { names: [] },
    { kinds: [] },
    { actions: ["absent"] },
  ]) {
    const page = componentPage(parent(), selection);
    expect(page.items).toEqual([]);
    expect(page.coverage.total).toBe(0);
    expect(page.source_status).toBe("partial");
    expect(page.unknowns.join(" ")).toContain("does not establish absence");
  }
});

it("bounds selected row serialization and lets field selection recover without changing the source", () => {
  const source = parent(
    report([
      component("large.Class", { process: "x".repeat(2 * 1024 * 1024) }),
    ]),
  );
  const wide = projectAnalysisView(
    source,
    analysisViewRequestSchema.parse({ kind: "android", facet: "components" }),
  );
  expect(wide).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError" },
  });
  if (wide.ok) throw new Error("Expected an oversized-row refusal");
  expect(projectAnalysisError(wide.error).remediation.action).toContain(
    "select fewer fields",
  );
  const small = componentPage(source, { fields: ["name"] });
  expect(small.items).toEqual([
    { source_index: 0, name: "large.Class", declaration_coverage: "complete" },
  ]);
});

it("returns a resumable byte-limited page instead of silently omitting later rows", () => {
  const source = parent(
    report(
      Array.from({ length: 3 }, (_, index) =>
        component(`large.${index}`, { process: "x".repeat(400_000) }),
      ),
    ),
  );
  const first = componentPage(source, { limit: 3, fields: ["process"] });
  expect(first.byte_limited).toBe(true);
  expect(first.items.map((row) => row.source_index)).toEqual([0, 1]);
  expect(first.coverage).toMatchObject({
    total: 3,
    next_offset: 2,
    exhausted: false,
  });
  const last = componentPage(source, {
    offset: 2,
    limit: 3,
    fields: ["process"],
  });
  expect(last.items.map((row) => row.source_index)).toEqual([2]);
  expect(last.coverage.exhausted).toBe(true);
});

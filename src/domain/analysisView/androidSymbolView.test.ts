import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { androidResultSchemas } from "../android/androidAnalysis.js";
import { androidComponentsViewRequestSchema } from "../android/androidPackageQuery.js";
import { createEvidence } from "../evidence.js";
import { immutableJsonSnapshotMember } from "../immutableJson.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  androidClassSummaryViewResultSchema,
  androidMethodSummaryViewResultSchema,
} from "./summarySchemas/androidSummarySchemas.js";
import type { AdmittedView } from "./analysisViewShape.js";
import { projectAndroidSymbolSummary as projectAdmittedAndroidSymbolSummary } from "./androidSymbolView.js";

const projectAndroidSymbolSummary = (
  parent: Parameters<typeof projectAdmittedAndroidSymbolSummary>[0],
  view: z.input<typeof androidComponentsViewRequestSchema>,
): ReturnType<typeof projectAdmittedAndroidSymbolSummary> =>
  projectAdmittedAndroidSymbolSummary(parent, view satisfies AdmittedView);

type Operation = "inspect_android_class" | "inspect_android_method";
const engine = {
  name: "jadx",
  version: "0.0.0",
  artifact_sha256: "e".repeat(64),
  source_revision: null,
  worker_count: 1,
  heap_limit_mib: null,
};
const method = {
  name: "chooseAlias",
  reported_signature: "chooseAlias(int): int",
  overload_index: 1,
  is_constructor: false,
  access_flags: [],
  dex_descriptor: "(I)I",
};
const mapping = {
  association: "caller-selected",
  file: {
    path: "/caller-selected/原名 mapping.txt",
    sha256: "c".repeat(64),
    bytes: 84,
  },
  reported: {
    compiler: "R8",
    compiler_version: "8.0.40",
    min_api: "21",
    map_version: "2.1",
    pg_map_id: null,
    pg_map_hash: null,
  },
  records: { classes: 1, methods: 1, fields: 0, malformed: 1 },
  malformed: [{ line: 4, reason: "member-line" }],
  symbols: [
    {
      kind: "class",
      name: "defpackage.a",
      raw_name: "a",
      resolution: {
        status: "mapped",
        mapped: { name: "original.原名" },
        verified_by: "class",
      },
    },
    {
      kind: "method",
      class_raw_name: "a",
      name: method.name,
      overload_index: 1,
      raw_name: "b",
      dex_descriptor: method.dex_descriptor,
      resolution: { status: "unknown", reason: "projection-budget" },
    },
  ],
  coverage: { symbols: 2, mapped: 1, ambiguous: 0, unmapped: 0, unknown: 1 },
};
const classReport = () => ({
  engine,
  class_name: "defpackage.a",
  methods: [
    {
      ...method,
      overload_index: 0,
      reported_signature: "chooseAlias(String): int",
      dex_descriptor: "(Ljava/lang/String;)I",
    },
    method,
  ],
  fields: [
    {
      name: "valueAlias",
      reported_type: "int",
      dex_static_value: { type: "int", value: 7 },
    },
  ],
  inner_classes: [],
  mapping: {
    ...mapping,
    symbols: [
      ...mapping.symbols,
      {
        kind: "method",
        class_raw_name: "a",
        name: method.name,
        overload_index: 0,
        raw_name: "c",
        dex_descriptor: "(Ljava/lang/String;)I",
        resolution: { status: "unmapped" },
      },
      {
        kind: "field",
        class_raw_name: "a",
        name: "valueAlias",
        raw_name: "a",
        dex_type: "I",
        resolution: { status: "unmapped" },
      },
    ],
    coverage: { ...mapping.coverage, symbols: 4, unmapped: 2 },
  },
});
const methodReport = () => ({
  engine,
  class_name: "defpackage.a",
  method,
  overload_count: 2,
  representation: "smali",
  body_status: "available",
  fell_back: true,
  markers: ["source_truncated"],
  source: {
    status: "partial",
    text: "return value; // 😀",
    reported_total_bytes: 4096,
  },
  mapping,
});
const fixture = (operation: Operation, report: unknown, rawMetadata = "") => {
  const evidence = createEvidence(
    { path: "/retained/selected.apk", sha256: "a".repeat(64), format: "apk" },
    { id: "jadx", name: "JADX", version: "0.0.0" },
    {
      operation,
      parameters: {
        path: "/caller/selected.apk",
        mapping_path: mapping.file.path,
      },
      result: report,
      rawResult: {
        calls: [
          {
            operation: "get_class_summary",
            response: {
              irrelevant_member_metadata: rawMetadata,
            },
          },
        ],
      },
      limitations: [
        "The caller-selected mapping is not verified against the APK build.",
      ],
    },
    { immutable: true },
  );
  const parent: AnalysisViewParent = {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation,
    normalizedResult:
      immutableJsonSnapshotMember(evidence, "normalized_result") ??
      evidence.normalized_result,
    subject: evidence.subject,
    sealedResult: true,
    limitations: evidence.limitations,
  };
  return { parent, evidence };
};

it.each(["inspect_android_class", "inspect_android_method"] as const)(
  "preserves exact %s normalized facts while leaving large raw metadata in complete parent Evidence",
  (operation) => {
    const facts =
      operation === "inspect_android_class" ? classReport() : methodReport();
    const { parent, evidence } = fixture(
      operation,
      facts,
      "x".repeat(1024 * 1024 + 128),
    );
    const before = JSON.stringify(evidence);
    const result = projectAnalysisView(parent, { kind: "summary" });
    if (!result.ok) throw result.error;
    const view =
      operation === "inspect_android_class"
        ? androidClassSummaryViewResultSchema.parse(result.value)
        : androidMethodSummaryViewResultSchema.parse(result.value);
    if (operation === "inspect_android_method")
      expect(view.summary).toEqual(facts);
    else {
      const report = facts as ReturnType<typeof classReport>;
      const { symbols, ...mapping } = report.mapping;
      expect(view.summary).toMatchObject({
        class_name: report.class_name,
        counts: {
          methods: report.methods.length,
          fields: report.fields.length,
          inner_classes: report.inner_classes.length,
        },
        mapping: { ...mapping, symbols: symbols.length },
      });
    }
    expect(view.artifact).toEqual({
      path: "/retained/selected.apk",
      sha256: "a".repeat(64),
    });
    expect(view.parent_evidence_id).toBe(evidence.evidence_id);
    expect(view.parent_digest).toBe(evidence.evidence_id.slice(3));
    expect(view.coverage).toEqual({
      status: "complete-within-view",
      examined: 1,
      total: 1,
      next_offset: null,
      exhausted: true,
    });
    expect(view.limitations).toEqual(evidence.limitations);
    if (operation === "inspect_android_method")
      expect(view.summary.mapping).toEqual(facts.mapping);
    expect(JSON.stringify(view)).not.toContain("irrelevant_member_metadata");
    expect(JSON.stringify(evidence)).toBe(before);
    if (operation === "inspect_android_method")
      expect(view.unknowns.join(" ")).toContain("source is partial");
  },
);

it.each(["inspect_android_class", "inspect_android_method"] as const)(
  "preserves historical %s omission of access_flags as unknown",
  (operation) => {
    const { access_flags: _flags, ...historicalMethod } = method;
    const facts =
      operation === "inspect_android_class"
        ? {
            ...classReport(),
            methods: classReport().methods.map(
              ({ access_flags: _methodFlags, ...entry }) => entry,
            ),
          }
        : { ...methodReport(), method: historicalMethod };
    const { parent } = fixture(operation, facts);
    const result = projectAnalysisView(parent, { kind: "summary" });
    if (!result.ok) throw result.error;
    const view =
      operation === "inspect_android_class"
        ? androidClassSummaryViewResultSchema.parse(result.value)
        : androidMethodSummaryViewResultSchema.parse(result.value);
    expect(JSON.stringify(view.summary)).not.toContain("access_flags");
    if ("method" in view.summary)
      expect(Object.hasOwn(view.summary.method, "access_flags")).toBe(false);
  },
);

it.each([
  {
    markers: ["native_method"],
    source: { status: "complete", text: "", reported_total_bytes: 0 },
  },
  {
    representation: null,
    body_unavailable_reason:
      "Selected method disassembly is incomplete: update()V",
    markers: ["disassembly_failed"],
    source: null,
  },
])(
  "preserves method absence with $markers and historical omission of mapping",
  (absence) => {
    const { mapping: _mapping, ...method } = methodReport();
    const facts = {
      ...method,
      body_status: "not_available",
      fell_back: false,
      ...absence,
    };
    const { parent } = fixture("inspect_android_method", facts);
    const result = projectAnalysisView(parent, { kind: "summary" });
    if (!result.ok) throw result.error;
    const view = androidMethodSummaryViewResultSchema.parse(result.value);
    expect(view.summary).toEqual(facts);
    expect(Object.hasOwn(view.summary, "mapping")).toBe(false);
    if (absence.source === null)
      expect(view.unknowns).toContain(absence.body_unavailable_reason);
  },
);

it.each(["inspect_android_class", "inspect_android_method"] as const)(
  "rejects malformed historical %s facts with a typed source error",
  (operation) => {
    const { parent } = fixture(operation, { engine, class_name: "broken" });
    const result = projectAnalysisView(parent, { kind: "summary" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(["source", "normalized_result"]),
          }),
        ]),
      },
    });
  },
);

it.each(["inspect_android_class", "inspect_android_method"] as const)(
  "requires the recorded APK identity for %s instead of using the engine JAR digest",
  (operation) => {
    const { parent } = fixture(
      operation,
      operation === "inspect_android_class" ? classReport() : methodReport(),
    );
    expect(
      projectAnalysisView(
        { ...parent, subject: UNKNOWN_EVIDENCE_SUBJECT },
        { kind: "summary" },
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [{ path: ["source", "subject"] }],
      },
    });
  },
);

it("rejects non-summary selection without silently ignoring caller choices", () => {
  const { parent } = fixture("inspect_android_class", classReport());
  expect(
    projectAndroidSymbolSummary(parent, {
      kind: "android",
      facet: "components",
      offset: 0,
      limit: 1,
    }),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError", issues: [{ path: ["view"] }] },
  });
});

it("refuses an admitted one-MiB source plus summary context without truncation and retains recovery", () => {
  const facts = methodReport();
  facts.source = {
    status: "complete",
    text: "x".repeat(1024 * 1024),
    reported_total_bytes: 1024 * 1024,
  };
  const { parent } = fixture("inspect_android_method", facts);
  const result = projectAnalysisView(parent, { kind: "summary" });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        parent_evidence_id: parent.evidenceId,
        limit_bytes: 1024 * 1024,
      },
    },
  });
  expect(parent.normalizedResult).toEqual(facts);
});

it("preserves superclass and interfaces in class summary views when recorded", () => {
  const facts = {
    ...classReport(),
    superclass: "android.app.Activity",
    interfaces: ["android.view.View$OnClickListener"],
  };
  const { parent } = fixture("inspect_android_class", facts);
  const result = projectAnalysisView(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  const view = androidClassSummaryViewResultSchema.parse(result.value);
  expect(view.summary).toMatchObject({
    class_name: facts.class_name,
    superclass: "android.app.Activity",
    interfaces: ["android.view.View$OnClickListener"],
  });
});

it("preserves confirmed absence of superclass and interfaces in class summary views", () => {
  const facts = {
    ...classReport(),
    superclass: null,
    interfaces: [],
  };
  const { parent } = fixture("inspect_android_class", facts);
  const result = projectAnalysisView(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  const view = androidClassSummaryViewResultSchema.parse(result.value);
  expect(Object.hasOwn(view.summary, "superclass")).toBe(true);
  expect(Object.hasOwn(view.summary, "interfaces")).toBe(true);
  expect(view.summary.superclass).toBeNull();
  expect(view.summary.interfaces).toEqual([]);
});

it("omits superclass and interfaces from historical class summaries when absent", () => {
  const { parent } = fixture("inspect_android_class", classReport());
  const result = projectAnalysisView(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  const view = androidClassSummaryViewResultSchema.parse(result.value);
  expect(Object.hasOwn(view.summary, "superclass")).toBe(false);
  expect(Object.hasOwn(view.summary, "interfaces")).toBe(false);
});

it("refuses an oversized class summary without truncating interfaces and retains complete parent Evidence", () => {
  const facts = {
    ...classReport(),
    superclass: "java.lang.Object",
    interfaces: Array.from(
      { length: 20_000 },
      (_, index) =>
        `com.example.generated.very.long.InterfaceContractName${String(index).padStart(5, "0")}`,
    ),
  };
  const { parent } = fixture("inspect_android_class", facts);
  const result = projectAnalysisView(parent, { kind: "summary" });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        parent_evidence_id: parent.evidenceId,
        limit_bytes: 1024 * 1024,
      },
    },
  });
  expect(parent.normalizedResult).toEqual(facts);
});

it.each([{ superclass: "" }, { interfaces: [""] }])(
  "rejects empty hierarchy names in retained class Evidence: %o",
  (invalidHierarchy) => {
    const malformed = {
      ...classReport(),
      ...invalidHierarchy,
    };
    expect(
      androidResultSchemas.inspect_android_class.safeParse(malformed).success,
    ).toBe(false);
    const { parent } = fixture("inspect_android_class", malformed);
    expect(projectAnalysisView(parent, { kind: "summary" }).ok).toBe(false);
  },
);

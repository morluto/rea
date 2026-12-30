import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import { UNIFFI_LIBRARY_PROVIDER } from "../investigationProviders.js";
import {
  uniffiLibrarySchema,
  type UniffiLibrary,
} from "../native/uniffiLibrary.js";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";
import { uniffiLibrarySummaryViewResultSchema } from "./summarySchemas/uniffiLibrarySummarySchema.js";

const libraryReport = (): UniffiLibrary => ({
  artifact: {
    path: "/fixture.so",
    sha256: "a".repeat(64),
    bytes: 4096,
  },
  format: "elf",
  architecture: "amd64",
  namespaces: Array.from({ length: 34 }, (_, index) => ({
    name: index === 0 ? "a".repeat(199) + "😀" : `namespace${index}`,
    contract_version: 26,
    metadata: [
      {
        symbol: "UNIFFI_META_fixture",
        kind: "namespace",
        kind_code: 0,
        fields: { name: "fixture", module_path: "fixture" },
      },
    ],
    objects: [
      {
        name: "object",
        free: true,
        clone: false,
        constructors: [{ name: "new", symbol: "constructor", checksum: null }],
        methods: [{ name: "run", symbol: "method", checksum: 4 }],
      },
    ],
    functions: [{ name: "work", symbol: "function", checksum: null }],
    callback_interfaces: [{ name: "observe", symbol: "callback" }],
    runtime_symbols: 1,
    unclassified_symbols: ["other"],
  })),
  coverage: { status: "partial", exports: 6, uniffi_exports: 5 },
  limitations: ["A report limitation"],
});

const summarize = (report: UniffiLibrary) => {
  const parent = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "elf",
    },
    UNIFFI_LIBRARY_PROVIDER,
    { operation: "inspect_uniffi_library", parameters: {}, result: report },
  );
  return projectAnalysisView(
    {
      evidenceId: parent.evidence_id,
      operation: parent.operation,
      predicateType: parent.predicate_type,
      normalizedResult: parent.normalized_result,
      subject: parent.subject,
      limitations: parent.limitations,
    },
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
};

it("keeps full namespace coverage while bounding the preview and counting each declaration", () => {
  const result = summarize(libraryReport());
  if (!result.ok) throw result.error;
  const view = uniffiLibrarySummaryViewResultSchema.parse(result.value);
  expect(view.summary).toMatchObject({
    namespace_count: 34,
    text_truncated: true,
    limitation_count: 1,
    coverage: { status: "partial", exports: 6, uniffi_exports: 5 },
  });
  expect(view.summary.namespaces).toHaveLength(32);
  expect(view.summary.namespaces[0]).toEqual({
    name: "a".repeat(199),
    contract_version: 26,
    object_count: 1,
    method_count: 1,
    constructor_count: 1,
    function_count: 1,
    callback_interface_count: 1,
    metadata_count: 1,
  });
  expect(view.limitations).toContain("A report limitation");
  expect(view.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("omits 2 of 34 namespaces"),
      expect.stringContaining("A namespace name"),
    ]),
  );
});

it("reports scalar and metadata field errors in namespaces outside the preview", () => {
  const report = libraryReport();
  const namespace = report.namespaces.at(-1)!;
  Object.assign(namespace, { contract_version: "bad" });
  Object.assign(namespace.metadata[0]!.fields, { name: 17 });
  const canonical = uniffiLibrarySchema.safeParse(report);
  if (canonical.success) throw new Error("Expected a malformed UniFFI report");
  expect(summarize(report)).toMatchObject({
    ok: false,
    error: { cause: { issues: canonical.error.issues } },
  });
});

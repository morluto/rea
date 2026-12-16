import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { pythonWheelSummaryViewResultSchema } from "./summarySchemas/pythonWheelSummarySchema.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const report = {
  artifact: {
    path: "/artifacts/demo_pkg-1.0-py3-none-any.whl",
    sha256: "a".repeat(64),
    bytes: 100,
  },
  filename: {
    distribution: "demo_pkg",
    version: "1.0",
    build: null,
    python_tags: ["py3"],
    abi_tags: ["none"],
    platform_tags: ["any"],
  },
  dist_info: "demo_pkg-1.0.dist-info",
  metadata: {
    source: { path: "demo_pkg-1.0.dist-info/METADATA", bytes: 12 },
    metadata_version: "2.1",
    name: "demo-pkg",
    version: "1.0",
    summary: null,
    requires_python: ">=3.9",
    license: null,
    license_expression: null,
    requires_dist: ["requests", "rich"],
    provides_extra: [],
  },
  wheel: null,
  entry_points: [
    { group: "console_scripts", name: "demo", value: "demo_pkg:main" },
  ],
  record: {
    source: { path: "demo_pkg-1.0.dist-info/RECORD", bytes: 12 },
    rows: 4,
    rows_without_member: ["demo_pkg/removed.py"],
    rows_without_member_omitted: 2,
    signature_members: [],
  },
  record_states: {
    verified: 1,
    hash_mismatch: 1,
    size_mismatch: 0,
    no_hash: 1,
    unsupported_algorithm: 0,
    not_listed: 0,
    record_signature: 0,
    not_verified: 0,
  },
  top_level: ["demo_pkg"],
  contents: (
    [
      ["demo_pkg/__init__.py", "python-source", "verified"],
      ["demo_pkg/_ext.so", "native-extension", "hash-mismatch"],
      ["demo_pkg-1.0.dist-info/RECORD", "dist-info", "no-hash"],
    ] as const
  ).map(([path, role, record]) => ({
    name: path,
    path,
    uncompressed_size: 12,
    compressed_size: 12,
    role,
    encrypted: false,
    record,
  })),
  coverage: {
    status: "unknown",
    entries: 3,
    examined_metadata_bytes: 24,
    verified_bytes: 24,
  },
  limitations: ["Package condition"],
};

const parent = (): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "file",
    },
    { id: "rea-python-wheel", name: "REA Python wheel reader", version: "1" },
    {
      operation: "inspect_python_wheel",
      parameters: {},
      result: report,
      limitations: ["Parent condition", "Selection condition"],
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: report,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

it("keeps source coverage and both limitation owners in the retained summary", () => {
  const input = parent();
  const result = projectAnalysisView(
    input,
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!result.ok) throw result.error;
  const view = pythonWheelSummaryViewResultSchema.parse(result.value);
  expect(view.summary).toMatchObject({
    name: "demo-pkg",
    version: "1.0",
    requires_python: ">=3.9",
    requires_dist_count: 2,
    entry_point_count: 1,
    // One listed row and two counted past the list bound.
    record_rows_without_member_count: 3,
    native_extension_count: 1,
    content_count: 3,
    limitation_count: 1,
    record_states: { verified: 1, hash_mismatch: 1, no_hash: 1 },
    coverage: { status: "unknown", entries: 3, verified_bytes: 24 },
  });
  // Member rows stay in the complete parent.
  expect(view.summary).not.toHaveProperty("contents");
  expect(view).toMatchObject({
    parent_evidence_id: input.evidenceId,
    parent_digest: input.evidenceId.slice(3),
    coverage: { status: "complete-within-view", examined: 3, total: 3 },
  });
  expect(view.limitations).toEqual([
    "Package condition",
    "Parent condition",
    "Selection condition",
  ]);
});

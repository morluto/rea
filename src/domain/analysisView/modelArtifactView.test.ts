import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";
import { expect, it } from "vitest";
import type { ModelArtifact } from "../model/modelArtifact.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { createModelArtifactEvidence } from "../model/modelArtifactEvidence.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const MODEL_PATH = "/models/fixture.gguf";

const makeMetadataRow = (index: number, value: string) => ({
  index,
  key: `custom.entry_${String(index).padStart(2, "0")}`,
  type: "STRING",
  value,
  element_type: null,
  element_count: null,
  preview_complete: true,
  source_offset: 64 + index * 32,
  source_length: 32,
  json_pointer: null,
});

const makeTensorRow = (index: number, name: string) => ({
  index,
  name,
  type: "F32",
  type_id: 0,
  shape: ["2", "2"],
  data_offset: index * 16,
  file_offset: 4096 + index * 16,
  byte_length: 16,
  parameter_count: "4",
  byte_length_state: "derived" as const,
  storage_validation: "consistent" as const,
  source_offset: 512 + index * 32,
  source_length: 32,
  json_pointer: null,
});

const makeReport = (
  metadata: ModelArtifact["metadata"],
  tensors: ModelArtifact["tensors"] = [makeTensorRow(0, "weight")],
): ModelArtifact => ({
  format: "gguf",
  version: 3,
  byte_order: "little",
  alignment: 32,
  tensor_data_offset: 4096,
  artifact: {
    path: MODEL_PATH,
    file_size: 16_777_216,
    header_sha256: DIGEST_A,
    header_length: 4096,
    sha256: DIGEST_B,
    bytes_read: 4096,
    read_scope: "full-file",
  },
  metadata,
  tensors,
  totals: {
    confidence: "derived",
    parameter_count: String(tensors.length * 4),
    tensor_bytes: tensors.length * 16,
    by_type: [
      {
        type: "F32",
        tensors: tensors.length,
        parameter_count: String(tensors.length * 4),
        bytes: tensors.length * 16,
      },
    ],
  },
  coverage: {
    header: "complete",
    tensor_data: "not-interpreted",
    array_values: "complete",
    tensor_ranges: "complete",
    storage_sizes: "complete",
  },
  limitations: [],
});

const makeParent = (report: ModelArtifact): AnalysisViewParent => {
  const evidence = createModelArtifactEvidence(
    report,
    { id: "model-artifact", name: "Model Artifact", version: "1" },
    { path: MODEL_PATH, hash: "full" },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: evidence.normalized_result,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

it("keeps every metadata row across byte-bounded pages", () => {
  const metadata = PAGED_TEXTS.map((text, index) =>
    makeMetadataRow(index, text),
  );
  expect(
    readProjectedPages(
      makeParent(makeReport(metadata)),
      { kind: "model-artifact", collection: "metadata" },
      "items",
    ),
  ).toEqual(metadata);
});

it("keeps the selected tensors and fields across byte-bounded pages", () => {
  const tensors = PAGED_TEXTS.flatMap((text, index) => [
    makeTensorRow(index * 2, `keep.${text}`),
    makeTensorRow(index * 2 + 1, `skip.${String(index)}`),
  ]);
  const kept = tensors.filter(({ index }) => index % 2 === 0);
  expect(
    readProjectedPages(
      makeParent(makeReport([makeMetadataRow(0, "small")], tensors)),
      {
        kind: "model-artifact",
        collection: "tensors",
        indices: kept.map(({ index }) => index),
        fields: ["name", "byte_length"],
      },
      "items",
    ),
  ).toEqual(
    kept.map(({ index, name, byte_length }) => ({ index, name, byte_length })),
  );
});

it("keeps empty and past-end pages empty and exhausted", () => {
  const parent = makeParent(makeReport([makeMetadataRow(0, "only")]));
  const emptyFilter = projectAnalysisView(parent, {
    kind: "model-artifact",
    collection: "metadata",
    keys: [],
    offset: 0,
    limit: 10,
  });
  if (!emptyFilter.ok) throw emptyFilter.error;
  expect(emptyFilter.value).toMatchObject({
    kind: "model-artifact",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    },
  });
  const pastEnd = projectAnalysisView(parent, {
    kind: "model-artifact",
    collection: "metadata",
    offset: 5,
    limit: 10,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "model-artifact",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 1,
      next_offset: null,
      exhausted: true,
    },
  });
});

it("counts fixed context and escaped UTF-8 text in sealed metadata pages", () => {
  const emptyRows = [
    { index: 1, value: "" },
    { index: 2, value: "" },
  ];
  const rowBytes = Buffer.byteLength(JSON.stringify(emptyRows));
  const value = 'é"\n'.repeat(
    Math.floor((ANALYSIS_VIEW_PAGE_BYTES - 256 - rowBytes) / 12),
  );
  const expected = [
    { index: 1, value },
    { index: 2, value },
  ];
  expect(Buffer.byteLength(JSON.stringify(expected))).toBeLessThan(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  const selected = [makeMetadataRow(1, value), makeMetadataRow(2, value)];
  const parent = makeParent(
    makeReport([
      { ...makeMetadataRow(0, "é".repeat(512)), key: "general.name" },
      ...selected,
    ]),
  );
  const pages = [0, 1].map((offset) => {
    const page = projectView(parent, {
      kind: "model-artifact",
      collection: "metadata",
      keys: selected.map(({ key }) => key),
      fields: ["value"],
      offset,
      limit: 2,
    });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return page;
  });
  expect(pages).toMatchObject([
    { items: [expected[0]], coverage: { total: 2, next_offset: 1 } },
    { items: [expected[1]], coverage: { total: 2, next_offset: null } },
  ]);
});

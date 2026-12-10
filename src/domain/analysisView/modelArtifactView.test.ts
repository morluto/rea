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

it("splits multi-row metadata pages to fit ANALYSIS_VIEW_PAGE_BYTES including view_digest", () => {
  const metadata = Array.from({ length: 16 }, (_, index) =>
    makeMetadataRow(index, `${String(index)}:${"x".repeat(90_000)}`),
  );
  const parent = makeParent(makeReport(metadata));

  const pages: number[] = [];
  const collected: unknown[] = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "model-artifact",
      collection: "metadata",
      offset: next,
      limit: metadata.length,
    });
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (
      result.kind !== "model-artifact" ||
      result.view.collection !== "metadata"
    )
      throw new Error("Expected a model-artifact metadata page");
    expect(result.view_digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(result.coverage.total).toBe(metadata.length);
    expect(result.items.length).toBeGreaterThan(0);
    collected.push(...result.items);
    next = result.coverage.next_offset;
    pages.push(result.items.length);
    expect(pages.length).toBeLessThanOrEqual(metadata.length);
  }

  expect(pages.length).toBeGreaterThan(1);
  expect(collected).toEqual(metadata);
});

it("applies filtered total and fields projection across byte-bounded tensor pages", () => {
  const tensors = Array.from({ length: 12 }, (_, index) =>
    makeTensorRow(
      index,
      `${index % 2 === 0 ? "keep" : "skip"}.${String(index)}.${"t".repeat(200_000)}`,
    ),
  );
  const parent = makeParent(makeReport([makeMetadataRow(0, "small")], tensors));
  const collected: unknown[] = [];
  let next: number | null = 0;
  let pageCount = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "model-artifact",
      collection: "tensors",
      indices: tensors
        .map((_, index) => index)
        .filter((index) => index % 2 === 0),
      fields: ["name", "byte_length"],
      offset: next,
      limit: tensors.length,
    });
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (result.kind !== "model-artifact")
      throw new Error("Expected model-artifact page");
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(result.coverage.total).toBe(6);
    expect(result.items.length).toBeGreaterThan(0);
    collected.push(...result.items);
    next = result.coverage.next_offset;
    pageCount++;
    expect(pageCount).toBeLessThanOrEqual(6);
  }
  expect(pageCount).toBeGreaterThan(1);
  expect(collected).toEqual(
    tensors
      .filter((_, index) => index % 2 === 0)
      .map(({ index, name, byte_length }) => ({
        index,
        name,
        byte_length,
      })),
  );
});

it("returns an oversized row alone and continues to later rows without data loss", () => {
  const metadata = [
    makeMetadataRow(0, "before"),
    makeMetadataRow(1, "z".repeat(1_200_000)),
    makeMetadataRow(2, "after"),
  ];
  const parent = makeParent(makeReport(metadata));
  const offsets: Array<number | null> = [];
  const collected: unknown[] = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "model-artifact",
      collection: "metadata",
      offset: next,
      limit: metadata.length,
    });
    if (!projected.ok) throw projected.error;
    const result = projected.value;
    if (result.kind !== "model-artifact")
      throw new Error("Expected model-artifact page");
    expect(result.coverage.total).toBe(metadata.length);
    expect(result.items).toHaveLength(1);
    collected.push(...result.items);
    next = result.coverage.next_offset;
    offsets.push(next);
  }
  expect(offsets).toEqual([1, 2, null]);
  expect(collected).toEqual(metadata);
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
  // Each pair adds 12 JSON bytes; the remaining 256 cannot fit the fixed context.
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
  const collected: unknown[] = [];
  const offsets: Array<number | null> = [];
  let next: number | null = 0;
  while (next !== null) {
    const projected = projectAnalysisView(parent, {
      kind: "model-artifact",
      collection: "metadata",
      keys: selected.map(({ key }) => key),
      fields: ["value"],
      offset: next,
      limit: 2,
    });
    if (!projected.ok) throw projected.error;
    const page = projected.value;
    if (page.kind !== "model-artifact")
      throw new Error("Expected metadata page");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(page.coverage.total).toBe(2);
    expect(page.items).toHaveLength(1);
    collected.push(...page.items);
    next = page.coverage.next_offset;
    offsets.push(next);
    expect(offsets.length).toBeLessThanOrEqual(2);
  }
  expect(offsets).toEqual([1, null]);
  expect(collected).toEqual(expected);
});

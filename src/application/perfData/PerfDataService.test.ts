import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  PERF_DATA_MAX_FILE_BYTES,
  perfDataSchema,
} from "../../domain/perfData/perfData.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  PERF_HEADER_BYTES,
  PERF_STRIDE,
  buildPerfRecording,
  perfEntry,
} from "../../../tests/fixtures/perfData.js";
import { inspectPerfDataEvidence } from "./PerfDataService.js";

const inputFile = async (
  bytes: Uint8Array,
  name = "perf.data",
): Promise<{ root: string; path: string }> => {
  const root = await createTestTempDirectory("rea-perf-data-");
  const path = join(root, name);
  await writeFile(path, bytes);
  return { root, path };
};

it("binds the published source bytes to complete Evidence", async () => {
  const bytes = buildPerfRecording({
    entries: [
      perfEntry({ type: 0, config: 0, samplePeriod: 1000, ids: [7] }),
      perfEntry({
        type: 1,
        config: 9,
        samplePeriod: 4000,
        freq: true,
        ids: [8],
      }),
    ],
  });
  const { path } = await inputFile(bytes);
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence({ path }, resources);
    if (!result.ok) throw result.error;
    const value = perfDataSchema.parse(result.value.evidence.normalized_result);
    expect(result.value.evidence.operation).toBe("inspect_perf_data");
    expect(result.value.evidence.parameters).toEqual({ path });
    expect(value.artifact).toEqual({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(value.events.map((event) => event.config)).toEqual([0, 9]);
    expect(value.events.map((event) => event.sample_freq)).toEqual([
      false,
      true,
    ]);
    expect(value.summary).toMatchObject({ events: 2, identifiers: 2 });
    expect(result.value.observation).toEqual(value.artifact);
  } finally {
    await resources.close();
  }
});

it("retains readable big-endian header fields in partial Evidence", async () => {
  const recording = buildPerfRecording({ little: false });
  const { path } = await inputFile(recording.subarray(0, 72));
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence({ path }, resources);
    if (!result.ok) throw result.error;
    const value = perfDataSchema.parse(result.value.evidence.normalized_result);
    expect(value.file_header).toEqual({
      magic: "PERFILE2",
      byte_order: "big-endian",
      header_bytes: PERF_HEADER_BYTES,
      attribute_bytes: PERF_STRIDE,
      feature_bitmap: null,
    });
    expect(value.attribute_section).toEqual({
      offset: PERF_HEADER_BYTES,
      size: PERF_STRIDE,
      within_file: false,
    });
    expect(value.data_section).toEqual({
      offset: recording.length - 8,
      size: 8,
      within_file: false,
    });
    expect(value.source_coverage.status).toBe("partial");
  } finally {
    await resources.close();
  }
});

it("rejects a non-perf file as verified Evidence with a diagnostic", async () => {
  const { root, path } = await inputFile(Buffer.from("hello"));
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence({ path }, resources);
    if (!result.ok) throw result.error;
    const value = perfDataSchema.parse(result.value.evidence.normalized_result);
    expect(value.events).toEqual([]);
    expect(value.diagnostics).toEqual([
      expect.objectContaining({ code: "not-a-perf-data-file" }),
    ]);
    expect(value.source_coverage.status).toBe("partial");
    expect(root).toBeTruthy();
  } finally {
    await resources.close();
  }
});

it("reports the exact file allowance needed to retry a recording", async () => {
  const bytes = buildPerfRecording();
  const { path } = await inputFile(bytes);
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence(
      { path, max_file_bytes: 16 },
      resources,
    );
    if (result.ok) throw new Error("expected a resource constraint");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(result.error).toMatchObject({
      reportedLimits: {
        boundary: "max_file_bytes",
        maximum: 16,
        required: String(bytes.length),
      },
      limit: {
        parameter: "max_file_bytes",
        effective_value: 16,
        required_value: bytes.length,
      },
      recovery: { retryable: false },
    });
    const projected = projectAnalysisError(result.error);
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_file_bytes",
      required_value: bytes.length,
    });
    const retry = await inspectPerfDataEvidence(
      { path, max_file_bytes: bytes.length },
      resources,
    );
    if (!retry.ok) throw retry.error;
    expect(retry.value.observation.bytes).toBe(bytes.length);
  } finally {
    await resources.close();
  }
});

it("reports the recording ceiling even when a smaller allowance was selected", async () => {
  const { path } = await inputFile(buildPerfRecording());
  await truncate(path, PERF_DATA_MAX_FILE_BYTES + 1);
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence(
      { path, max_file_bytes: 16 },
      resources,
    );
    if (result.ok) throw new Error("expected a resource constraint");
    const projected = projectAnalysisError(result.error);
    expect(projected.details?.refusal).toMatchObject({
      kind: "fixed_ceiling",
      allowance_kind: "input",
      limit: PERF_DATA_MAX_FILE_BYTES,
      unit: "bytes",
    });
    expect(projected.details?.reported_limits).toMatchObject({
      boundary: "max_file_bytes",
      maximum: 16,
      required: String(PERF_DATA_MAX_FILE_BYTES + 1),
    });
    expect(projected.details?.limit).toBeUndefined();
    expect(projected.retry_class).toBe("never");
  } finally {
    await resources.close();
  }
});

it("honours the event allowance without discarding the file identity", async () => {
  const bytes = buildPerfRecording({
    entries: [perfEntry({ ids: [1] }), perfEntry({ ids: [2] })],
  });
  const { path } = await inputFile(bytes);
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectPerfDataEvidence(
      { path, max_events: 1 },
      resources,
    );
    if (!result.ok) throw result.error;
    const value = perfDataSchema.parse(result.value.evidence.normalized_result);
    expect(result.value.evidence.parameters).toEqual({ path, max_events: 1 });
    expect(value.events).toHaveLength(1);
    expect(value.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(value.diagnostics).toEqual([
      expect.objectContaining({ code: "event-limit-reached" }),
    ]);
  } finally {
    await resources.close();
  }
});

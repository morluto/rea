import { constants } from "node:buffer";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";
import { describe, expect, it } from "vitest";
import {
  readJsonInputFile,
  readJsonObjectFile,
  type JsonObjectMemberReader,
} from "./JsonInputFile.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

describe("JsonInputFile resource constraint classification", () => {
  it("marks streaming container-assembly heap exhaustion as measuredExhaustion without fixed_ceiling refusal", async () => {
    const root = await createTestTempDirectory("rea-json-input-headroom-");
    const path = join(root, "doc.json");
    await writeFile(path, JSON.stringify({ ok: true }));

    const result = await readJsonInputFile(
      path,
      "read_evidence_file",
      undefined,
      undefined,
      false,
      {
        getHeapStatistics: () => ({
          ...getHeapStatistics(),
          total_available_size: 0,
        }),
      },
    );
    if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
      throw new Error("Expected low-headroom refusal");
    expect(result.error.recovery).toMatchObject({
      measuredExhaustion: true,
    });
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      details: {
        operation: "read_evidence_file",
        resource: "memory",
        reported_limits: {
          input_path: path,
          available_heap_bytes: 0,
        },
      },
      remediation: {
        action: expect.stringContaining("re-analyze a smaller selection"),
      },
    });
    expect(projected.details).not.toHaveProperty("refusal");
  });

  it("marks long-scalar assembly heap exhaustion as measuredExhaustion", async () => {
    const root = await createTestTempDirectory("rea-json-scalar-headroom-");
    const path = join(root, "scalar.json");
    await writeFile(path, JSON.stringify("x".repeat(70_000)));
    let calls = 0;

    const result = await readJsonInputFile(
      path,
      "trace_application_feature",
      undefined,
      undefined,
      false,
      {
        getHeapStatistics: () => {
          calls += 1;
          const actual = getHeapStatistics();
          return {
            ...actual,
            total_available_size: calls <= 2 ? 0 : actual.total_available_size,
          };
        },
      },
    );
    if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
      throw new Error("Expected scalar-assembly headroom refusal");
    expect(result.error.recovery).toMatchObject({
      measuredExhaustion: true,
    });
    expect(result.error.reportedLimits).toMatchObject({
      input_path: path,
      string_code_units: expect.any(Number),
      string_assembly_headroom_bytes: expect.any(Number),
    });
    expect(projectAnalysisError(result.error).details).not.toHaveProperty(
      "refusal",
    );
  });

  it("projects a fixed_ceiling refusal when a streamed JSON scalar exceeds constants.MAX_STRING_LENGTH", async () => {
    const root = await createTestTempDirectory("rea-json-string-ceiling-");
    const path = join(root, "oversized.json");
    await writeFile(path, JSON.stringify({ key: "value_exceeding_probe" }));
    let calls = 0;

    const result = await readJsonInputFile(
      path,
      "read_evidence_file",
      undefined,
      undefined,
      false,
      {
        getHeapStatistics: () => {
          calls += 1;
          const actual = getHeapStatistics();
          return {
            ...actual,
            total_available_size: calls === 1 ? 0 : actual.total_available_size,
          };
        },
        maxStringCodeUnits: 8,
      },
    );
    if (result.ok) throw new Error("Expected runtime string-length refusal");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "read_evidence_file",
        resource: "memory",
        reported_limits: {
          input_path: path,
          max_string_code_units: constants.MAX_STRING_LENGTH,
        },
        refusal: {
          kind: "fixed_ceiling",
          operation: "read_evidence_file",
          allowance: "The JavaScript runtime single-string length limit",
          allowance_kind: "parser",
          limit: constants.MAX_STRING_LENGTH,
          unit: "code_units",
        },
      },
    });
  });
});

describe("streamed JSON completion", () => {
  it.each([
    ["flushes the final number", "1.25e+9", { ok: true, value: 1_250_000_000 }],
    [
      "rejects an incomplete exponent at EOF",
      "1.25e+",
      {
        ok: false,
        error: {
          _tag: "AnalysisInputError",
          issues: [{ reason: "invalid_format" }],
        },
      },
    ],
  ])("%s across file chunks", async (_label, ending, expected) => {
    const directory = await createTestTempDirectory("rea-json-finish-");
    const path = join(directory, "value.json");
    await writeFile(path, " ".repeat(64 * 1024 - 3) + ending);
    let sample = 0;
    const result = await readJsonInputFile(
      path,
      "read_evidence_file",
      undefined,
      undefined,
      false,
      {
        getHeapStatistics: () => {
          sample += 1;
          const actual = getHeapStatistics();
          return sample === 1 ? { ...actual, total_available_size: 0 } : actual;
        },
      },
    );
    expect(result).toMatchObject(expected);
  });
});

it("stops selected JSON callbacks after in-flight cancellation", async () => {
  const directory = await createTestTempDirectory("rea-json-select-cancel-");
  const path = join(directory, "snapshot.json");
  // Keep both array rows in the first chunk and force the streamed reader.
  await writeFile(
    path,
    '{"entries":[1,2],"padding":' + " ".repeat(8 * 1024 * 1024) + "true}",
  );
  const controller = new AbortController();
  const reason = new Error("fixture cancellation");
  const accepted: unknown[] = [];
  const members = new Map<string, JsonObjectMemberReader>([
    [
      "entries",
      {
        mode: "array",
        begin: () => undefined,
        async accept(value) {
          accepted.push(value);
          controller.abort(reason);
          await setImmediate();
        },
        reject(cause) {
          throw cause;
        },
      },
    ],
  ]);

  await expect(
    readJsonObjectFile(
      path,
      "restore_analysis_snapshot",
      [members],
      controller.signal,
    ),
  ).rejects.toMatchObject({ _tag: "JsonInputCancellationFailure", reason });
  expect(accepted).toEqual([1]);
});

import { sha256 } from "../../support/sha256.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createModelArtifactService } from "../../../src/composition/model.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { projectModelArtifactView } from "../../../src/domain/analysisView/modelArtifactView.js";
import { modelArtifactSchema } from "../../../src/domain/model/modelArtifact.js";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const varint = (value: number | bigint): Buffer => {
  let n = BigInt(value);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
};

const fieldVarint = (fieldNumber: number, value: number | bigint): Buffer =>
  Buffer.concat([varint((fieldNumber << 3) | 0), varint(value)]);

const fieldBytes = (fieldNumber: number, payload: Buffer): Buffer =>
  Buffer.concat([
    varint((fieldNumber << 3) | 2),
    varint(payload.length),
    payload,
  ]);

const fieldString = (fieldNumber: number, value: string): Buffer =>
  fieldBytes(fieldNumber, Buffer.from(value, "utf8"));

const stringEntry = (key: string, value: string): Buffer =>
  Buffer.concat([fieldString(1, key), fieldString(2, value)]);

const opsetImport = (domain: string, version: number): Buffer =>
  Buffer.concat([
    ...(domain === "" ? [] : [fieldString(1, domain)]),
    fieldVarint(2, version),
  ]);

const valueInfo = (
  name: string,
  elemType: number,
  dims: readonly (number | string)[],
): Buffer => {
  const dimBuffers = dims.map((dim) =>
    fieldBytes(
      1,
      typeof dim === "number" ? fieldVarint(1, dim) : fieldString(2, dim),
    ),
  );
  const shape = fieldBytes(2, Buffer.concat(dimBuffers));
  const tensorType = fieldBytes(
    1,
    Buffer.concat([fieldVarint(1, elemType), shape]),
  );
  return Buffer.concat([fieldString(1, name), fieldBytes(2, tensorType)]);
};

const nodeProto = (
  opType: string,
  inputs: readonly string[],
  outputs: readonly string[],
  name: string,
  domain = "",
): Buffer =>
  Buffer.concat([
    ...inputs.map((i) => fieldString(1, i)),
    ...outputs.map((o) => fieldString(2, o)),
    fieldString(3, name),
    fieldString(4, opType),
    ...(domain === "" ? [] : [fieldString(7, domain)]),
  ]);

const tensorRawProto = (
  name: string,
  dataType: number,
  dims: readonly number[],
  rawData: Buffer,
): Buffer =>
  Buffer.concat([
    ...dims.map((d) => fieldVarint(1, d)),
    fieldVarint(2, dataType),
    fieldString(8, name),
    fieldBytes(9, rawData),
  ]);

const tensorExternalProto = (
  name: string,
  dataType: number,
  dims: readonly number[],
  location: string,
  offset: number,
  length: number,
): Buffer =>
  Buffer.concat([
    ...dims.map((d) => fieldVarint(1, d)),
    fieldVarint(2, dataType),
    fieldString(8, name),
    fieldBytes(13, stringEntry("location", location)),
    fieldBytes(13, stringEntry("offset", String(offset))),
    fieldBytes(13, stringEntry("length", String(length))),
    fieldVarint(14, 1),
  ]);

const tensorFloatDataProto = (
  name: string,
  dims: readonly number[],
  values: readonly number[],
): Buffer => {
  const floats = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i++)
    floats.writeFloatLE(values[i]!, i * 4);
  return Buffer.concat([
    ...dims.map((d) => fieldVarint(1, d)),
    fieldVarint(2, 1),
    fieldBytes(4, floats),
    fieldString(8, name),
  ]);
};

const buildTinyOnnx = (mode: "raw" | "external" | "typed") => {
  const wBytes = Buffer.allocUnsafe(12 * 4);
  for (let i = 0; i < 12; i++) wBytes.writeFloatLE(i, i * 4);
  const bBytes = Buffer.alloc(3 * 4);

  const initializers =
    mode === "raw"
      ? [
          tensorRawProto("W", 1, [4, 3], wBytes),
          tensorRawProto("b", 1, [3], bBytes),
        ]
      : mode === "external"
        ? [
            tensorExternalProto("W", 1, [4, 3], "tiny_external.weights", 0, 48),
            tensorExternalProto("b", 1, [3], "tiny_external.weights", 48, 12),
          ]
        : [
            tensorFloatDataProto(
              "W",
              [4, 3],
              Array.from({ length: 12 }, (_, i) => i),
            ),
            tensorFloatDataProto("b", [3], [0, 0, 0]),
          ];

  const graph = Buffer.concat([
    fieldBytes(1, nodeProto("MatMul", ["x", "W"], ["xw"], "matmul")),
    fieldBytes(1, nodeProto("Add", ["xw", "b"], ["h"], "add")),
    fieldBytes(1, nodeProto("Relu", ["h"], ["r"], "relu")),
    fieldBytes(
      1,
      nodeProto("QuickGelu", ["r"], ["y"], "gelu", "com.microsoft"),
    ),
    fieldString(2, "tiny"),
    ...initializers.map((init) => fieldBytes(5, init)),
    fieldBytes(11, valueInfo("x", 1, ["batch", 4])),
    fieldBytes(12, valueInfo("y", 1, ["batch", 3])),
  ]);

  const bytes = Buffer.concat([
    fieldVarint(1, 8),
    fieldString(2, "rea-sample"),
    fieldString(3, "0.1"),
    fieldBytes(7, graph),
    fieldBytes(8, opsetImport("", 17)),
    fieldBytes(8, opsetImport("com.microsoft", 1)),
    fieldBytes(14, stringEntry("labels", "cat,dog,bird")),
    fieldBytes(14, stringEntry("mean", "0.5")),
  ]);

  return { bytes, wBytes, bBytes };
};

const inspectBytes = async (
  bytes: Buffer,
  hash: "header" | "full" = "header",
  filename = "model.onnx",
) => {
  const root = await createTestTempDirectory("rea-onnx-");
  const path = join(root, filename);
  await writeFile(path, bytes);
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  return { path, result: await provider.inspect({ path, hash }) };
};

it("reads ONNX model declarations, opsets, inputs, outputs, metadata, raw_data offsets and operator counts", async () => {
  const { bytes, wBytes, bBytes } = buildTinyOnnx("raw");
  const { result: headerResult } = await inspectBytes(bytes, "header");
  if (!headerResult.ok) throw headerResult.error;
  const report = modelArtifactSchema.parse(headerResult.value);

  expect(report.format).toBe("onnx");
  expect(report.version).toBe(8);
  expect(report.byte_order).toBeNull();
  expect(report.alignment).toBeNull();
  expect(report.artifact.file_size).toBe(bytes.length);
  expect(report.artifact.header_length).toBe(
    bytes.length - wBytes.length - bBytes.length,
  );
  expect(report.artifact.sha256).toBeNull();

  expect(report.metadata.map((m) => [m.key, m.value])).toEqual([
    ["labels", "cat,dog,bird"],
    ["mean", "0.5"],
  ]);

  expect(report.onnx).toEqual({
    producer_name: "rea-sample",
    producer_version: "0.1",
    domain: null,
    model_version: null,
    doc_string: null,
    graph_name: "tiny",
    opsets: [
      { domain: "ai.onnx", version: 17 },
      { domain: "com.microsoft", version: 1 },
    ],
    inputs: [{ name: "x", type: "FLOAT", type_id: 1, shape: ["batch", "4"] }],
    outputs: [{ name: "y", type: "FLOAT", type_id: 1, shape: ["batch", "3"] }],
    operators: [
      { domain: "ai.onnx", op_type: "Add", count: 1 },
      { domain: "ai.onnx", op_type: "MatMul", count: 1 },
      { domain: "ai.onnx", op_type: "Relu", count: 1 },
      { domain: "com.microsoft", op_type: "QuickGelu", count: 1 },
    ],
    external_initializers: [],
  });

  expect(report.tensors).toHaveLength(2);
  const [w, b] = report.tensors;
  expect(w).toMatchObject({
    index: 0,
    name: "W",
    type: "FLOAT",
    type_id: 1,
    shape: ["4", "3"],
    byte_length: 48,
    parameter_count: "12",
    byte_length_state: "declared",
    storage_validation: "consistent",
  });
  expect(w!.file_offset).toBeTypeOf("number");
  expect(
    bytes.subarray(w!.file_offset!, w!.file_offset! + 48).equals(wBytes),
  ).toBe(true);

  expect(b).toMatchObject({
    index: 1,
    name: "b",
    type: "FLOAT",
    type_id: 1,
    shape: ["3"],
    byte_length: 12,
    parameter_count: "3",
    byte_length_state: "declared",
    storage_validation: "consistent",
  });
  expect(b!.file_offset).toBeTypeOf("number");
  expect(
    bytes.subarray(b!.file_offset!, b!.file_offset! + 12).equals(bBytes),
  ).toBe(true);

  expect(report.totals).toEqual({
    confidence: "derived",
    parameter_count: "15",
    tensor_bytes: 60,
    by_type: [{ type: "FLOAT", tensors: 2, parameter_count: "15", bytes: 60 }],
  });
  expect(report.coverage.tensor_ranges).toBe("complete");
  expect(report.coverage.storage_sizes).toBe("complete");

  const { result: fullResult } = await inspectBytes(bytes, "full");
  if (!fullResult.ok) throw fullResult.error;
  expect(fullResult.value.artifact.sha256).toBe(sha256(bytes));
  expect(fullResult.value.artifact.header_sha256).toBe(
    report.artifact.header_sha256,
  );
});

it("reports external_data declarations without opening external files", async () => {
  const { bytes } = buildTinyOnnx("external");
  const { result } = await inspectBytes(bytes, "header");
  if (!result.ok) throw result.error;
  const report = result.value;

  expect(report.onnx?.external_initializers).toEqual([
    {
      name: "W",
      location: "tiny_external.weights",
      offset: 0,
      length: 48,
      checksum: null,
    },
    {
      name: "b",
      location: "tiny_external.weights",
      offset: 48,
      length: 12,
      checksum: null,
    },
  ]);
  expect(report.tensors[0]).toMatchObject({
    name: "W",
    file_offset: null,
    data_offset: 0,
    byte_length: 48,
    byte_length_state: "declared",
    storage_validation: "unknown",
  });
  expect(report.tensors[1]).toMatchObject({
    name: "b",
    file_offset: null,
    data_offset: 48,
    byte_length: 12,
    byte_length_state: "declared",
    storage_validation: "unknown",
  });
  expect(
    report.limitations.some((l) => l.includes("tiny_external.weights")),
  ).toBe(true);
});

it("reports typed-field initializers without file offsets and with explicit limitations", async () => {
  const { bytes } = buildTinyOnnx("typed");
  const { result } = await inspectBytes(bytes, "header");
  if (!result.ok) throw result.error;
  const report = result.value;

  expect(report.tensors[0]).toMatchObject({
    name: "W",
    file_offset: null,
    data_offset: null,
    byte_length: 48,
    byte_length_state: "derived",
    storage_validation: "unknown",
  });
  expect(report.limitations.some((l) => l.includes("float_data"))).toBe(true);
});

it("produces valid Evidence and summary view through ModelArtifactService", async () => {
  const { bytes } = buildTinyOnnx("raw");
  const root = await createTestTempDirectory("rea-onnx-svc-");
  const path = join(root, "tiny.onnx");
  await writeFile(path, bytes);
  const service = createModelArtifactService();
  onTestFinished(() => service.close());

  const res = await service.inspect({
    path,
    hash: "header",
    detail: "complete",
  });
  if (!res.ok) throw res.error;
  const evidence = parseEvidence(res.value);
  expect(evidence.operation).toBe("inspect_model_artifact");
  expect(evidence.locations).toEqual([{ kind: "artifact-path", path }]);

  const view = projectModelArtifactView(
    {
      evidenceId: "ev-onnx-1",
      operation: evidence.operation,
      predicateType: evidence.predicate_type,
      subject: evidence.subject,
      normalizedResult: evidence.normalized_result,
      limitations: evidence.limitations,
    },
    { kind: "summary" },
  );
  if (!view.ok) throw view.error;
  if (!("summary" in view.value)) throw new Error("Expected summary view");
  expect(view.value.summary.format).toBe("onnx");
  expect(view.value.summary.onnx?.opsets).toEqual([
    { domain: "ai.onnx", version: 17 },
    { domain: "com.microsoft", version: 1 },
  ]);
});

it("rejects Core ML, TensorFlow SavedModel, and opset-less IR>=3 protobufs as unrecognized", async () => {
  const coreMl = Buffer.concat([
    fieldVarint(1, 5),
    fieldBytes(2, fieldString(1, "coreml-desc")),
  ]);
  const savedModel = Buffer.concat([
    fieldVarint(1, 1),
    fieldBytes(2, fieldBytes(1, fieldString(1, "serve"))),
  ]);
  const missingOpset = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(7, fieldString(2, "no-opset")),
  ]);

  for (const sample of [coreMl, savedModel, missingOpset]) {
    const { result } = await inspectBytes(sample, "header", "other.pb");
    if (result.ok) throw new Error("Non-ONNX protobuf was admitted");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      details: { failure_kind: "unrecognized" },
    });
  }
});

it("refuses truncated ONNX files as truncated rather than returning an empty inventory", async () => {
  const { bytes } = buildTinyOnnx("raw");
  const truncated = bytes.subarray(0, bytes.length - 10);
  const { result } = await inspectBytes(truncated, "header");
  if (result.ok) throw new Error("Truncated ONNX was admitted");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "truncated" },
  });
});

it("refuses malformed ONNX files with invalid UTF-8 as malformed", async () => {
  const { bytes } = buildTinyOnnx("raw");
  const badName = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(8, opsetImport("", 17)),
    fieldBytes(7, Buffer.concat([fieldBytes(2, Buffer.from([0xff, 0xfe]))])),
  ]);
  const { result } = await inspectBytes(badName, "header");
  if (result.ok) throw new Error("Malformed ONNX was admitted");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "malformed" },
  });
  void bytes;
});

it("recognizes valid ONNX files that have an opening brace at byte 8", async () => {
  const braceAtEight = Buffer.concat([
    fieldVarint(1, 8),
    fieldString(2, "abcd{"),
    fieldBytes(7, fieldString(2, "tiny")),
    fieldBytes(8, opsetImport("", 17)),
  ]);
  expect(braceAtEight[8]).toBe(0x7b);
  const { result } = await inspectBytes(braceAtEight, "header");
  if (!result.ok) throw result.error;
  expect(result.value.format).toBe("onnx");
  expect(result.value.onnx?.producer_name).toBe("abcd{");
});

it("marks coverage partial and records a limitation when sparse_initializer is present", async () => {
  const graphWithSparse = Buffer.concat([
    fieldString(2, "sparse-graph"),
    fieldBytes(15, Buffer.from([0x08, 0x01])),
  ]);
  const bytes = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(7, graphWithSparse),
    fieldBytes(8, opsetImport("", 17)),
  ]);
  const { result } = await inspectBytes(bytes, "header");
  if (!result.ok) throw result.error;
  expect(result.value.coverage.storage_sizes).toBe("partial");
  expect(result.value.coverage.tensor_ranges).toBe("partial");
  expect(
    result.value.limitations.some((l) => l.includes("sparse_initializer")),
  ).toBe(true);
});

it("rejects nested fields that exceed their containing message boundary and >64-bit varints", async () => {
  const overlongOpset = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(7, fieldString(2, "ok")),
    fieldBytes(8, Buffer.from([0x0a, 0x05, 0x61, 0x62])),
    fieldBytes(8, opsetImport("", 17)),
  ]);
  const boundaryRes = await inspectBytes(overlongOpset, "header");
  if (boundaryRes.result.ok)
    throw new Error("Overlong nested field was admitted");
  expect(projectAnalysisError(boundaryRes.result.error)).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "malformed" },
  });

  const oversizedVarint = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(7, fieldString(2, "ok")),
    fieldBytes(8, opsetImport("", 17)),
    Buffer.from([
      0x28, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02,
    ]),
  ]);
  const varintRes = await inspectBytes(oversizedVarint, "header");
  if (varintRes.result.ok) throw new Error("Over-64-bit varint was admitted");
  expect(projectAnalysisError(varintRes.result.error)).toMatchObject({
    code: "unsupported_target",
    details: { failure_kind: "malformed" },
  });
});

it("skips large raw_data weight payloads without reading them in header mode", async () => {
  const largeWeights = Buffer.alloc(256 * 1024);
  const graph = Buffer.concat([
    fieldString(2, "big"),
    fieldBytes(5, tensorRawProto("W", 1, [64, 1024], largeWeights)),
    fieldBytes(11, valueInfo("x", 1, [64, 1024])),
    fieldBytes(12, valueInfo("y", 1, [64, 1024])),
  ]);
  const bytes = Buffer.concat([
    fieldVarint(1, 8),
    fieldBytes(7, graph),
    fieldBytes(8, opsetImport("", 17)),
  ]);
  const { result } = await inspectBytes(bytes, "header");
  if (!result.ok) throw result.error;
  expect(result.value.artifact.bytes_read).toBeLessThan(bytes.length / 2);
  expect(result.value.tensors[0]?.byte_length).toBe(256 * 1024);
});

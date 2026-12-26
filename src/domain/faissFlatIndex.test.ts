import { expect, it } from "vitest";
import { parseFaissFlatIndex } from "./faissFlatIndex.js";
import { captureParseFailure } from "./parseFailure.js";

const flatL2 = () =>
  Buffer.from(
    "SXhGMgMAAAACAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAABAQAAAAYAAAAAAAAAAAAAAAAAgD8AAABAAABAQAAAgEAAAKBA",
    "base64",
  );

const emptyIP = () =>
  Buffer.from(
    "SXhGSQUAAAAAAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAABAAAAAAAAAAAAAAAA",
    "base64",
  );

it("reads two 3D vectors from a FAISS 1.12.0 L2 header without the payload", () => {
  const file = flatL2();
  const view = Buffer.concat([Buffer.alloc(7), file]).subarray(7, 7 + 45);
  const layout = parseFaissFlatIndex(view, file.length);
  expect(layout).toEqual({
    tag: "IxF2",
    indexType: "IndexFlatL2",
    dimensions: 3,
    vectorCount: 2,
    isTrained: true,
    metric: "squared-l2",
    metricType: 1,
    elementCount: 6,
    payload: { offset: 45, byteLength: 24 },
  });
  expect(parseFaissFlatIndex(file)).toEqual(layout);
});

it("preserves the declared inner product of an empty FAISS 1.12.0 index", () => {
  expect(parseFaissFlatIndex(emptyIP())).toEqual({
    tag: "IxFI",
    indexType: "IndexFlatIP",
    dimensions: 5,
    vectorCount: 0,
    isTrained: true,
    metric: "inner-product",
    metricType: 0,
    elementCount: 0,
    payload: { offset: 45, byteLength: 0 },
  });
});

it("reports inner product for non-normalized vectors without inferring cosine", () => {
  const bytes = Buffer.from(
    "SXhGSQUAAAACAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAABAAAAAAoAAAAAAAAAAAAAAAAAgD8AAABAAABAQAAAgEAAAKBAAADAQAAA4EAAAABBAAAQQQ==",
    "base64",
  );
  expect(parseFaissFlatIndex(bytes)).toMatchObject({
    indexType: "IndexFlatIP",
    metric: "inner-product",
    dimensions: 5,
    vectorCount: 2,
    elementCount: 10,
    payload: { offset: 45, byteLength: 40 },
  });
});

it("keeps counts wider than 32 bits using only a header and the file size", () => {
  const header = emptyIP();
  const count = 2 ** 32 + 1;
  header.writeBigInt64LE(BigInt(count), 8);
  header.writeBigUInt64LE(BigInt(count * 5), 37);
  expect(parseFaissFlatIndex(header, 45 + count * 20)).toMatchObject({
    vectorCount: count,
    elementCount: count * 5,
    payload: { offset: 45, byteLength: count * 20 },
  });
});

it("keeps a false training flag visible on an empty index", () => {
  const bytes = emptyIP();
  bytes[32] = 0;
  expect(parseFaissFlatIndex(bytes)).toMatchObject({
    vectorCount: 0,
    isTrained: false,
  });
});

it.each([0, 2])(
  "preserves %i zero-dimensional vectors with an empty payload",
  (count) => {
    const header = emptyIP();
    header.writeInt32LE(0, 4);
    header.writeBigInt64LE(BigInt(count), 8);
    expect(parseFaissFlatIndex(header)).toMatchObject({
      dimensions: 0,
      vectorCount: count,
      elementCount: 0,
      payload: { offset: 45, byteLength: 0 },
    });
  },
);

const failure = (bytes: Buffer, size = bytes.length) => {
  const parsed = captureParseFailure(() => parseFaissFlatIndex(bytes, size));
  if (parsed.ok) throw new Error("Expected FAISS parsing to fail");
  return parsed.error.failure;
};

it("reports every short prefix with the exact required and available bytes", () => {
  const file = flatL2();
  for (let n = 0; n < file.length; n++) {
    const payload = n >= 45;
    expect(failure(file.subarray(0, n))).toMatchObject({
      kind: "truncated",
      format: "faiss",
      offset: payload ? 45 : 0,
      extent: {
        availableBytes: payload ? n - 45 : n,
        requiredBytes: payload ? 24 : n < 4 ? 4 : 45,
      },
    });
  }
});

it.each([
  ["IxFl", "unsupported"],
  ["IwFl", "unsupported"],
  ["junk", "unrecognized"],
  ["\u00c9xF2", "unrecognized"],
])("refuses %s before interpreting any flat fields", (tag, kind) => {
  expect(failure(Buffer.from(tag, "latin1"))).toMatchObject({
    kind,
    field: "tag",
    offset: 0,
  });
});

it.each([
  ["d", 4, -1],
  ["metric_type", 33, 0],
  ["metric_type", 33, 2],
] as const)(
  "rejects inconsistent %s at %i (value %i)",
  (field, offset, value) => {
    const file = flatL2();
    file.writeInt32LE(value, offset);
    expect(failure(file)).toMatchObject({ kind: "malformed", field, offset });
  },
);

it("rejects non-boolean training flags", () => {
  const file = flatL2();
  file[32] = 2;
  expect(failure(file)).toMatchObject({
    kind: "malformed",
    field: "is_trained",
    offset: 32,
  });
});

it("rejects a negative signed vector count", () => {
  const file = flatL2();
  file.writeBigInt64LE(-1n, 8);
  expect(failure(file)).toMatchObject({
    kind: "malformed",
    field: "ntotal",
    offset: 8,
  });
});

it("refuses an inexact count even when a zero dimension hides its size", () => {
  const header = emptyIP();
  header.writeInt32LE(0, 4);
  header.writeBigInt64LE((1n << 53n) + 1n, 8);
  expect(failure(header)).toMatchObject({
    kind: "unsupported",
    field: "ntotal",
    offset: 8,
  });
});

it.each([2n, 24n, 1n << 63n])(
  "checks the stored float count %s independently of file size",
  (count) => {
    const file = flatL2();
    file.writeBigUInt64LE(count, 37);
    expect(failure(file)).toMatchObject({
      kind: "malformed",
      field: "element_count",
      offset: 37,
    });
  },
);

it("compares declarations above host precision without rounding or allocating", () => {
  const file = flatL2();
  const count = 1n << 54n;
  file.writeBigInt64LE(count, 8);
  file.writeBigUInt64LE(count * 3n + 1n, 37);
  expect(failure(file)).toMatchObject({
    kind: "malformed",
    field: "element_count",
  });
  file.writeBigUInt64LE(count * 3n, 37);
  expect(failure(file)).toMatchObject({ kind: "truncated", field: "payload" });
});

it("refuses trailing data in a standalone index", () => {
  expect(failure(Buffer.concat([flatL2(), Buffer.of(0)]))).toMatchObject({
    kind: "malformed",
    field: "payload",
    offset: 69,
  });
});

it.each([44, -1, 45.5, Number.MAX_SAFE_INTEGER + 1])(
  "refuses inconsistent file size %s",
  (size) => {
    expect(failure(emptyIP(), size)).toMatchObject({
      kind: "malformed",
      field: "file_size",
    });
  },
);

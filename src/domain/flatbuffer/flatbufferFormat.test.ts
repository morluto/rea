import { expect, it } from "vitest";

import {
  FLATBUFFER_MAX_DEPTH,
  FLATBUFFER_MAX_FIELDS_PER_TABLE,
} from "./flatbufferLimits.js";
import {
  flatBufferRecognition,
  hasFlatBufferStructure,
} from "./flatbufferFormat.js";
import { parseFlatBufferSummary } from "./flatbufferParser.js";
import {
  flatBufferFixture,
  type FlatBufferFixtureField,
} from "./flatbuffer.fixture.js";

const summaryOf = (options: Parameters<typeof flatBufferFixture>[0] = {}) => {
  const bytes = flatBufferFixture(options);
  const parsed = parseFlatBufferSummary(bytes, bytes.length);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

it("summarizes the file identifier, root table, strings, vectors and nested tables", () => {
  const summary = summaryOf({
    identifier: "TFL3",
    fields: [
      { kind: "scalar", value: 42 },
      { kind: "string", value: "hello" },
      { kind: "scalar-vector", values: [1, 2, 3] },
      { kind: "table", fields: [{ kind: "string", value: "nested" }] },
      {
        kind: "table-vector",
        tables: [
          [{ kind: "scalar", value: 7 }],
          [{ kind: "string", value: "x" }],
        ],
      },
    ],
  });
  expect(summary.fileIdentifier).toBe("TFL3");
  expect(summary.rootOffset % 4).toBe(0);
  expect(summary.truncated).toBe(false);
  expect(summary.diagnostics).toEqual([]);
  expect(summary.tables.map((table) => table.path)).toEqual([
    "root",
    "root.field[3]",
    "root.field[4][0]",
    "root.field[4][1]",
  ]);
  const root = summary.tables[0]!;
  expect(root.fields.map((field) => [field.slot, field.kind])).toEqual([
    [0, "scalar"],
    [1, "string"],
    [2, "vector"],
    [3, "table"],
    [4, "vector"],
  ]);
  expect(root.fields[1]).toMatchObject({ length: 5, preview: "hello" });
  expect(root.fields[2]).toMatchObject({
    length: 3,
    elementKind: "scalar",
    targetOffset: expect.any(Number),
  });
  expect(root.fields[4]).toMatchObject({ length: 2, elementKind: "table" });
  expect(summary.tables[1]!.fields[0]).toMatchObject({
    kind: "string",
    length: 6,
    preview: "nested",
  });
  expect(summary.tables[2]!.fields[0]).toMatchObject({
    kind: "scalar",
  });
  expect(summary.tables[3]!.fields[0]).toMatchObject({
    kind: "string",
    preview: "x",
  });
  expect(summary.tableCount).toBe(4);
  expect(summary.fieldCount).toBe(8);
  expect(summary.stringCount).toBe(3);
  expect(summary.vectorCount).toBe(2);
});

it("reports a flat buffer without a file identifier", () => {
  const summary = summaryOf({ fields: [{ kind: "scalar", value: 5 }] });
  expect(summary.fileIdentifier).toBeNull();
  expect(summary.tableCount).toBe(1);
  expect(summary.tables[0]!.fields[0]).toMatchObject({ kind: "scalar" });
});

it("truncates long string previews and non-UTF-8 previews safely", () => {
  const summary = summaryOf({
    identifier: "TFL3",
    fields: [{ kind: "string", value: "a".repeat(400) }],
  });
  const field = summary.tables[0]!.fields[0]!;
  expect(field.kind).toBe("string");
  expect(field.length).toBe(400);
  expect(field.preview?.length).toBe(256);
});

it("recognizes plausible FlatBuffer prefixes and rejects other bytes", () => {
  const withIdentifier = flatBufferFixture({ identifier: "TFL3" });
  expect(hasFlatBufferStructure(withIdentifier, withIdentifier.length)).toBe(
    true,
  );
  const withoutIdentifier = flatBufferFixture();
  expect(
    hasFlatBufferStructure(withoutIdentifier, withoutIdentifier.length),
  ).toBe(true);
  expect(hasFlatBufferStructure(Buffer.alloc(64), 64)).toBe(false);
  expect(
    hasFlatBufferStructure(
      Buffer.from("not a flat buffer at all"),
      "not a flat buffer at all".length,
    ),
  ).toBe(false);
  expect(hasFlatBufferStructure(withIdentifier.subarray(0, 8), 8)).toBe(false);
  const outOfBounds = Buffer.from(withIdentifier);
  outOfBounds.writeUInt32LE(withIdentifier.length + 64, 0);
  expect(hasFlatBufferStructure(outOfBounds, outOfBounds.length)).toBe(false);
  const badFieldOffset = Buffer.from(withIdentifier);
  const vtableOffset = badFieldOffset.readUInt32LE(
    withIdentifier.readUInt32LE(0),
  );
  badFieldOffset.writeUInt16LE(0xffff, vtableOffset);
  expect(hasFlatBufferStructure(badFieldOffset, badFieldOffset.length)).toBe(
    false,
  );
});

it("rejects malformed and truncated root structures with typed failures", () => {
  const valid = flatBufferFixture({ identifier: "TFL3" });
  const random = Buffer.alloc(32, 0xff);
  const malformed = parseFlatBufferSummary(random, random.length);
  expect(malformed.ok).toBe(false);
  if (!malformed.ok) expect(malformed.error.kind).toBe("malformed");
  const truncated = parseFlatBufferSummary(valid.subarray(0, 12), 12);
  expect(truncated.ok).toBe(false);
  if (!truncated.ok) expect(truncated.error.kind).toBe("truncated");
  const short = parseFlatBufferSummary(Buffer.alloc(4), 4);
  expect(short.ok).toBe(false);
  if (!short.ok) expect(short.error.kind).toBe("truncated");
});

it("reports out-of-bounds field offsets and keeps parsing sibling fields", () => {
  const bytes = flatBufferFixture({
    identifier: "TFL3",
    fields: [
      { kind: "scalar", value: 1 },
      { kind: "scalar", value: 2 },
    ],
  });
  const rootOffset = bytes.readUInt32LE(0);
  const vtableOffset = rootOffset - bytes.readInt32LE(rootOffset);
  bytes.writeUInt16LE(0x200, vtableOffset + 4);
  const parsed = parseFlatBufferSummary(bytes, bytes.length);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.diagnostics[0]).toMatchObject({
    code: "field-out-of-bounds",
  });
  expect(parsed.value.tables[0]!.fields.map((field) => field.slot)).toEqual([
    1,
  ]);
});

it("stops at the nesting depth allowance and marks the result truncated", () => {
  let field: FlatBufferFixtureField = { kind: "scalar", value: 1 };
  for (let depth = 0; depth < FLATBUFFER_MAX_DEPTH + 2; depth += 1)
    field = { kind: "table", fields: [field] };
  const summary = summaryOf({ identifier: "TFL3", fields: [field] });
  expect(summary.truncated).toBe(true);
  expect(
    summary.diagnostics.some((item) => item.code === "limit-exceeded"),
  ).toBe(true);
  expect(summary.tableCount).toBeLessThanOrEqual(FLATBUFFER_MAX_DEPTH + 1);
});

it("stops at the per-table field allowance and marks the result truncated", () => {
  const fields = Array.from(
    { length: FLATBUFFER_MAX_FIELDS_PER_TABLE + 2 },
    (_, index) => ({
      kind: "scalar" as const,
      value: index + 1,
    }),
  );
  const summary = summaryOf({ identifier: "TFL3", fields });
  expect(summary.truncated).toBe(true);
  expect(summary.tables[0]!.fields).toHaveLength(
    FLATBUFFER_MAX_FIELDS_PER_TABLE,
  );
  expect(
    summary.diagnostics.some((item) => item.code === "limit-exceeded"),
  ).toBe(true);
});

it("requests more prefix bytes when the root table is beyond the current prefix", () => {
  const bytes = flatBufferFixture({ identifier: "TFL3" });
  const recognition = flatBufferRecognition(bytes.subarray(0, 8), bytes.length);
  expect(recognition).toEqual({
    state: "needs-input",
    neededPrefixBytes: bytes.readUInt32LE(0) + 4,
  });
  expect(
    flatBufferRecognition(
      bytes.subarray(0, bytes.readUInt32LE(0) + 4),
      bytes.length,
    ),
  ).toEqual({ state: "recognized" });
  const padding = 9000;
  const padded = Buffer.concat([
    bytes.subarray(0, 8),
    Buffer.alloc(padding),
    bytes.subarray(8),
  ]);
  padded.writeUInt32LE(bytes.readUInt32LE(0) + padding, 0);
  expect(
    flatBufferRecognition(padded.subarray(0, 8200), padded.length),
  ).toEqual({
    state: "needs-input",
    neededPrefixBytes: padded.readUInt32LE(0) + 4,
  });
  expect(flatBufferRecognition(padded, padded.length)).toEqual({
    state: "recognized",
  });
});

it("marks omitted vector table elements as truncated with a diagnostic", () => {
  const tables = Array.from({ length: 9 }, () => [
    { kind: "scalar" as const, value: 0 },
  ]);
  const summary = summaryOf({
    identifier: "TFL3",
    fields: [{ kind: "table-vector", tables }],
  });
  expect(summary.truncated).toBe(true);
  expect(summary.tableCount).toBe(9);
  expect(
    summary.diagnostics.some((item) => item.code === "limit-exceeded"),
  ).toBe(true);
});

it("reports invalid UTF-8 string content with an explicit diagnostic", () => {
  const bytes = flatBufferFixture({
    identifier: "TFL3",
    fields: [{ kind: "string", value: "hello" }],
  });
  const stringOffset = bytes.indexOf(Buffer.from("hello", "utf8"));
  bytes[stringOffset] = 0xff;
  bytes[stringOffset + 1] = 0xfe;
  const parsed = parseFlatBufferSummary(bytes, bytes.length);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value.truncated).toBe(true);
  expect(parsed.value.tables[0]!.fields[0]).toMatchObject({
    kind: "string",
    length: 5,
    preview: null,
  });
  expect(parsed.value.diagnostics).toContainEqual(
    expect.objectContaining({ code: "invalid-string" }),
  );
});

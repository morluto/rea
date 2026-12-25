import { expect, it, vi } from "vitest";
import { Budget } from "./budget.js";
import { readAmfPacket } from "./swfAmf.js";

const packet = (value: string, length = "ffffffff") =>
  Buffer.from("00000000000100000000" + length + value, "hex");

const read = (bytes: Buffer, budget = new Budget(4096)) =>
  readAmfPacket(bytes, budget).amf;

it("keeps duplicate properties, array positions and cycles as ordered fields", () => {
  const bytes = packet(
    "0a00000002" +
      "10000154" +
      "000178003ff8000000000000" +
      "000178070001" +
      "000005000009" +
      "070000",
  );
  expect(read(bytes)?.messages[0]?.values).toEqual([
    { parent: null, key: null, kind: "array", value: 2 },
    { parent: 0, key: 0, kind: "typed-object", value: "T" },
    { parent: 1, key: "x", kind: "number", value: 1.5 },
    { parent: 1, key: "x", kind: "reference", value: 1 },
    { parent: 1, key: "", kind: "null", value: null },
    { parent: 0, key: 1, kind: "reference", value: 0 },
  ]);
});

it("uses only AMF0 complex objects for reference indices", () => {
  const value = packet(
    "0a00000004" +
      "0b00000000000000000000" +
      "0f00000000" +
      "03000009" +
      "070001",
  );
  expect(read(value)?.messages[0]?.values[4]).toMatchObject({
    kind: "reference",
    value: 3,
  });
});

it("keeps headers separate and starts a new table for each value body", () => {
  const bytes = Buffer.from(
    "0000000100014801000000020101" +
      "0002" +
      "000000000000000403000009" +
      "00014d000000000003020000",
    "hex",
  );
  expect(read(bytes)).toEqual({
    version: 0,
    headers: [
      {
        name: "H",
        must_understand: true,
        values: [{ parent: null, key: null, kind: "boolean", value: true }],
      },
    ],
    messages: [
      {
        target_uri: "",
        response_uri: "",
        values: [{ parent: null, key: null, kind: "object", value: null }],
      },
      {
        target_uri: "M",
        response_uri: "",
        values: [{ parent: null, key: null, kind: "string", value: "" }],
      },
    ],
  });
  bytes.set([7, 0, 0], bytes.length - 3);
  expect(read(bytes)).toBeUndefined();
});

it.each([
  ["008000000000000000", "number", "-0"],
  ["007ff8000000000000", "number", "NaN"],
  ["0b00000000000000000000", "date", 0],
  ["0f000000043c782f3e", "xml", "<x/>"],
  ["0c00000002cea9", "string", "Ω"],
  ["0800000000000009", "ecma-array", 0],
  ["06", "undefined", null],
])("reads the AMF0 value %s", (hex, kind, value) => {
  expect(read(packet(String(hex)))?.messages[0]?.values).toEqual([
    { key: null, parent: null, kind, value },
  ]);
});

it.each([
  packet("05", "00000000"),
  packet("0500"),
  packet("070000"),
  packet("0affffffff"),
  packet("020001c3"),
  packet("0102"),
  packet("030000"),
  packet("11"),
  packet("0a00000001".repeat(33) + "06"),
  Buffer.alloc(21),
])("does not mislabel unrelated or incomplete binary data %#", (bytes) => {
  const budget = new Budget(4096);
  expect(read(bytes, budget)).toBeUndefined();
  expect(budget.used).toBe(0);
});

it("accounts for the complete preview across occurrences", () => {
  const bytes = packet("0a00000001".repeat(32) + "06");
  const budget = new Budget(4096);
  expect(read(bytes, budget)).toBeDefined();
  const exact = new Budget(budget.used);
  expect(read(bytes, exact)).toBeDefined();
  expect(exact.remaining).toBe(0);
  expect(read(bytes, exact)).toBeUndefined();
  expect(read(bytes, new Budget(budget.used - 1))).toBeUndefined();
});

it("measures escaped previews without serializing rejected strings", () => {
  const data = packet("0c00000400" + "00".repeat(1024));
  const small = new Budget(2048);
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const result = read(data, small);
    expect(stringify).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    expect(small.used).toBe(0);
  } finally {
    stringify.mockRestore();
  }
  const enough = new Budget(8192);
  const expanded = read(data, enough);
  expect(expanded).toBeDefined();
  expect(enough.used).toBe(Buffer.byteLength(JSON.stringify(expanded)));
});

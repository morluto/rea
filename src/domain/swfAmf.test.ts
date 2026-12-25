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

const envelope = (payload: string) => {
  const bytes = packet("11" + payload);
  bytes[1] = 3;
  return bytes;
};

it.each([
  ["00", 0],
  ["7f", 127],
  ["8100", 128],
  ["bfffffff", 268435455],
  ["ffffffff", -1],
  ["c0808000", -268435456],
])("decodes the signed U29 integer %s", (hex, expected) => {
  expect(
    read(envelope("04" + String(hex)))?.messages[0]?.values[0],
  ).toMatchObject({
    encoding: 3,
    kind: "integer",
    value: expected,
  });
});

it("shares traits, strings and object references across AVM+ escapes in a body", () => {
  const data = packet(
    "0a00000003" + "110a130354037806076f6e65" + "110a010604" + "110a00",
  );
  expect(read(data)).toMatchObject({
    version: 0,
    messages: [
      {
        values: [
          { kind: "array", value: 3 },
          { parent: 0, key: 0, encoding: 3, kind: "typed-object", value: "T" },
          { parent: 1, key: "x", encoding: 3, kind: "string", value: "one" },
          { parent: 0, key: 1, kind: "typed-object", value: "T" },
          { parent: 3, key: "x", kind: "string", value: "one" },
          { parent: 0, key: 2, kind: "reference", value: 1 },
        ],
      },
    ],
  });
});

it("preserves associative entries, dense items, and dynamic self references", () => {
  const bytes = envelope("0905036103010a0b0103730a02010c0500ff");
  expect(read(bytes)).toMatchObject({
    version: 3,
    messages: [
      {
        values: [
          { parent: null, key: null, kind: "array", value: 2 },
          { parent: 0, key: "a", kind: "boolean", value: true },
          { parent: 0, key: 0, kind: "object", value: null },
          { parent: 2, key: "s", kind: "reference", value: 2 },
          { parent: 0, key: 1, kind: "byte-array", value: "00ff" },
        ],
      },
    ],
  });
});

it("resets AMF3 references between messages", () => {
  const bytes = Buffer.from(
    "00030000000200000000ffffffff1106037800000000ffffffff110600",
    "hex",
  );
  expect(read(bytes)).toBeUndefined();
});

it("preserves dates, XML, booleans, undefined, null and doubles", () => {
  const bytes = envelope(
    "091101000102053ff80000000000000801000000000000000007093c612f3e0b093c622f3e0601",
  );
  expect(
    read(bytes)
      ?.messages[0]?.values.slice(1)
      .map((item) => [item.kind, item.value]),
  ).toEqual([
    ["undefined", null],
    ["null", null],
    ["boolean", false],
    ["number", 1.5],
    ["date", 0],
    ["xml-document", "<a/>"],
    ["xml", "<b/>"],
    ["string", ""],
  ]);
});

it.each([
  "0600",
  "0900",
  "0a01",
  "0a0701",
  "0a13",
  "0402ff",
  "0c07ff",
  "0b03ff",
  "09ffffffff01",
  "090301".repeat(33) + "00",
])("does not guess an incomplete or unsupported AMF3 preview %#", (hex) => {
  expect(read(envelope(hex))).toBeUndefined();
});

it("bounds expansion through repeated string references", () => {
  const data = envelope("0909010641" + "61".repeat(32) + "060006000600");
  expect(read(data)).toBeDefined();
  const budget = new Budget(110);
  expect(read(data, budget)).toBeUndefined();
  expect(budget.used).toBe(0);
});

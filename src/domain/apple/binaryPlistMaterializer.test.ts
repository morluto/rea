import { expect, it, vi } from "vitest";
import {
  binaryPlistFromObjects,
  readBinaryPlistObjectTableLayout,
  writeBinaryPlistObjectOffset,
} from "../../../tests/fixtures/binaryPlistObjectTable.js";
import { createPlistNumberProjection } from "./plistNumbers.js";
import { projectPlistValue } from "./plistValue.js";
import { scanBinaryPlistScalars } from "./plistScalars.js";
import { plistUidValue } from "./plistUid.js";
import {
  decodeBinaryPlistText,
  decodeBinaryPlistValue,
} from "./binaryPlistMaterializer.js";
import { estimateBinaryPlistExpansion } from "./propertyListDecodeBudget.js";
import { parseXmlPropertyList } from "../propertyListKeys.js";
import { InternalInvariantError } from "../internalInvariant.js";
import { decodeInfoPlistValue } from "./infoPlist.js";
import { hasBinaryPlistSignature } from "./appleArchiveFormat.js";

const text = (value: string): Buffer =>
  Buffer.concat([Buffer.from([0x50 | value.length]), Buffer.from(value)]);
const decode = (bytes: Buffer) =>
  decodeBinaryPlistValue(
    bytes,
    estimateBinaryPlistExpansion(bytes, 1024 * 1024, {
      uidProjection: true,
      numberProjection: true,
    }),
  );

it("materializes own dictionary keys and keeps the last duplicate's source UID", () => {
  const bytes = binaryPlistFromObjects([
    Buffer.from([0xd3, 1, 2, 1, 3, 4, 5]),
    text("__proto__"),
    text("constructor"),
    Buffer.from([0x80, 1]),
    text("kept"),
    Buffer.from([0x80, 2]),
  ]);
  const value = decode(bytes) as Record<string, unknown>;
  expect(Object.keys(value)).toEqual(["__proto__", "constructor"]);
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  expect(plistUidValue(value["__proto__"])).toBe(2);
  expect(value.constructor).toBe("kept");
});

it("expands shared containers and nonprimitive scalar references independently", () => {
  const date = Buffer.alloc(9);
  date[0] = 0x33;
  date.writeDoubleBE(1, 1);
  const bytes = binaryPlistFromObjects([
    Buffer.from([0xa8, 1, 1, 2, 2, 3, 3, 4, 4]),
    Buffer.from([0xd1, 5, 6]),
    date,
    Buffer.from([0x42, 1, 2]),
    Buffer.from([0x80, 7]),
    text("nested"),
    text("kept"),
  ]);
  const value = decode(bytes) as unknown[];
  for (let index = 0; index < value.length; index += 2) {
    expect(value[index]).toEqual(value[index + 1]);
    expect(value[index]).not.toBe(value[index + 1]);
  }
  expect(plistUidValue(value[6])).toBe(7);
  expect(plistUidValue(value[7])).toBe(7);
});

it("resumes parent order after nested last children and empty containers", () => {
  const bytes = binaryPlistFromObjects([
    Buffer.from([0xa3, 1, 2, 3]),
    Buffer.from([0xd2, 4, 5, 6, 7]),
    Buffer.from([0xa0]),
    text("tail"),
    text("first"),
    text("last"),
    Buffer.from([0xa2, 8, 3]),
    Buffer.from([0xd1, 5, 8]),
    Buffer.from([0xd0]),
  ]);
  const value = decode(bytes) as [
    { first: unknown[]; last: { last: unknown } },
    unknown[],
    string,
  ];
  expect(value).toEqual([
    { first: [{}, "tail"], last: { last: {} } },
    [],
    "tail",
  ]);
  expect(value[0].first[0]).not.toBe(value[0].last.last);
});

it("keeps a source UID distinct from an ordinary UID-shaped dictionary", () => {
  const bytes = binaryPlistFromObjects([
    Buffer.from([0xa2, 1, 2]),
    Buffer.from([0x80, 7]),
    Buffer.from([0xd1, 3, 4]),
    text("UID"),
    Buffer.from([0x10, 7]),
  ]);
  const value = decode(bytes) as unknown[];
  expect(value[0]).toEqual({ UID: 7 });
  expect(value[1]).toEqual({ UID: 7 });
  expect(plistUidValue(value[0])).toBe(7);
  expect(plistUidValue(value[1])).toBeUndefined();
});

it("preserves binary dictionary identity through scalar and number projections", () => {
  const bytes = binaryPlistFromObjects([
    Buffer.from([0xa2, 1, 2]),
    Buffer.from([0x80, 7]),
    Buffer.from([0xd1, 3, 4]),
    text("CF$UID"),
    Buffer.from([0x10, 7]),
  ]);
  const metadata = scanBinaryPlistScalars(bytes);
  const numbers = createPlistNumberProjection(metadata.literals);
  const projected = numbers.project(projectPlistValue(decode(bytes)).value);
  if (!Array.isArray(projected)) throw new Error("Expected projected array");
  expect(projected).toEqual([{ UID: 7 }, { CF$UID: 7 }]);
  expect(plistUidValue(projected[0])).toBe(7);
  expect(plistUidValue(projected[1])).toBeUndefined();
  const repeated = numbers.project(projected);
  if (!Array.isArray(repeated)) throw new Error("Expected projected array");
  expect(plistUidValue(repeated[1])).toBeUndefined();
});

it("retains XML's Foundation reference convention through number projection", () => {
  const decoded = parseXmlPropertyList(
    "<plist><dict><key>CF$UID</key><integer>7</integer></dict></plist>",
  );
  const numbers = createPlistNumberProjection(decoded.numberLiterals);
  const projected = numbers.project(projectPlistValue(decoded.value).value);
  expect(projected).toEqual({ CF$UID: 7 });
  expect(plistUidValue(projected)).toBe(7);
});

it("materializes normalized three-byte tables from a nonzero root without losing source numbers", () => {
  const tableOffset = 36;
  const bytes = Buffer.alloc(tableOffset + 9 + 32);
  bytes.write("bplist00");
  bytes[8] = 0x14;
  bytes.writeBigUInt64BE(1n, 9);
  bytes.writeBigUInt64BE(2n, 17);
  bytes[25] = 0xa2;
  bytes.writeUIntBE(0, 26, 3);
  bytes.writeUIntBE(2, 29, 3);
  bytes[32] = 0x82;
  bytes.writeUIntBE(0xabcdef, 33, 3);
  for (const [object, offset] of [8, 25, 32].entries())
    bytes.writeUIntBE(offset, tableOffset + object * 3, 3);
  const trailer = bytes.length - 32;
  bytes[trailer + 6] = 3;
  bytes[trailer + 7] = 3;
  bytes.writeBigUInt64BE(3n, trailer + 8);
  bytes.writeBigUInt64BE(1n, trailer + 16);
  bytes.writeBigUInt64BE(BigInt(tableOffset), trailer + 24);
  const original = Buffer.from(bytes);
  const plan = estimateBinaryPlistExpansion(bytes, 1024 * 1024, {
    numberProjection: true,
    uidProjection: true,
  });
  const metadata = scanBinaryPlistScalars(bytes, plan);
  expect(metadata.wideIntegers).toEqual([
    { offset: 8, value: 18446744073709551618n },
  ]);
  expect(metadata.literals.incomplete).toBe(false);
  const decoded = decodeBinaryPlistValue(bytes, plan, metadata) as unknown[];
  expect(
    createPlistNumberProjection(metadata.literals).project(
      projectPlistValue(decoded[0]).value,
    ),
  ).toEqual({
    $plist_type: "integer",
    decimal: "18446744073709551618",
  });
  expect(plistUidValue(decoded[1])).toBe(0xabcdef);
  expect(decoded).toHaveLength(2);
  expect(bytes.equals(original)).toBe(true);
});

it("keeps uint64 wrapping for nine-byte offset and reference declarations", () => {
  const bytes = Buffer.alloc(70);
  bytes.write("bplist00");
  bytes.set([0x10, 7, 0xa1], 8);
  bytes[11] = 0xff;
  bytes[20] = 0xff;
  bytes.writeBigUInt64BE(8n, 21);
  bytes[29] = 0xff;
  bytes.writeBigUInt64BE(10n, 30);
  const trailer = 38;
  bytes[trailer + 6] = 9;
  bytes[trailer + 7] = 9;
  bytes.writeBigUInt64BE(2n, trailer + 8);
  bytes.writeBigUInt64BE(1n, trailer + 16);
  bytes.writeBigUInt64BE(20n, trailer + 24);
  const original = Buffer.from(bytes);
  expect(decode(bytes)).toEqual([7]);
  expect(bytes.equals(original)).toBe(true);
});

const dictionary = (...references: readonly number[]): Buffer =>
  Buffer.from([0xd0 | (references.length / 2), ...references]);
const budget = 1024 * 1024;

it("reads a string no object references", () => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    text("orphan"),
  ]);
  expect(decodeBinaryPlistText(bytes, budget).text).toContain("orphan");
});

it("reads the value a later duplicate key replaced", () => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 1, 2, 3),
    text("key"),
    text("replaced"),
    text("final"),
  ]);
  expect(decode(bytes)).toEqual({ key: "final" });
  expect(decodeBinaryPlistText(bytes, budget).text).toContain("replaced");
});

it("reads an unreferenced UTF-16BE string and data object", () => {
  const wide = Buffer.concat([
    Buffer.from([0x62]),
    Buffer.from("é!", "utf16le").swap16(),
  ]);
  const data = Buffer.concat([Buffer.from([0x44]), Buffer.from("blob")]);
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    wide,
    data,
  ]);
  expect(decodeBinaryPlistText(bytes, budget)).toEqual({
    text: "key\nkept\né!\nblob",
    complete: true,
  });
});

it("honors a byte order mark in a data object", () => {
  const data = (payload: Buffer): Buffer =>
    Buffer.concat([Buffer.from([0x4f, 0x10, payload.length]), payload]);
  const header = "-----BEGIN PRIVATE KEY-----";
  const little = Buffer.from(`\ufeff${header}`, "utf16le");
  const big = Buffer.from(little).swap16();
  for (const payload of [little, big])
    expect(
      decodeBinaryPlistText(
        binaryPlistFromObjects([dictionary(1, 2), text("key"), data(payload)]),
        budget,
      ),
    ).toEqual({ text: expect.stringContaining(header), complete: true });
  const wider = Buffer.from([0xff, 0xfe, 0, 0, 0x6b, 0, 0, 0]);
  expect(
    decodeBinaryPlistText(
      binaryPlistFromObjects([dictionary(1, 2), text("key"), data(wider)]),
      budget,
    ).complete,
  ).toBe(false);
});

it.each([
  ["UTF-8 string", Buffer.from([0x72, 0x61, 0xff])],
  ["UTF-16BE string", Buffer.from([0x62, 0, 0x61, 0xd8, 0])],
  ["UTF-16 data", Buffer.from([0x45, 0xff, 0xfe, 0x61, 0, 0x62])],
] as const)("reports partial text beside malformed %s", (_name, malformed) => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    malformed,
  ]);
  expect(decodeBinaryPlistText(bytes, budget)).toEqual({
    text: "key\nkept\na\ufffd",
    complete: false,
  });
});

it.each([
  ["valid marked UTF-8", [0xef, 0xbb, 0xbf, 0xc3, 0xa9], "\ufeffé", true],
  [
    "lossy marked UTF-8",
    [0xef, 0xbb, 0xbf, 0x61, 0xff],
    "\ufeffa\ufffd",
    false,
  ],
  ["unmarked raw data", [0x61, 0xff], "a\ufffd", true],
] as const)(
  "tracks stored data text coverage for %s",
  (_name, payload, value, complete) => {
    const data = Buffer.from([0x40 | payload.length, ...payload]);
    const bytes = binaryPlistFromObjects([dictionary(1, 2), text("key"), data]);
    expect(decodeBinaryPlistText(bytes, budget)).toEqual({
      text: `key\n${value}`,
      complete,
    });
  },
);

it("keeps readable text beside an unreferenced string it cannot read", () => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    Buffer.from([0x5f, 0x10, 0xff]),
  ]);
  expect(decodeBinaryPlistText(bytes, budget)).toEqual({
    text: expect.stringContaining("kept"),
    complete: false,
  });
});

it("keeps readable text when an unreferenced string crosses the offset table", () => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    Buffer.from([0x52, 0x61]),
  ]);
  expect(decodeBinaryPlistText(bytes, budget)).toEqual({
    text: "key\nkept",
    complete: false,
  });
});

it("keeps readable text when an unreferenced entry starts at the offset table", () => {
  const bytes = binaryPlistFromObjects([
    dictionary(1, 2),
    text("key"),
    text("kept"),
    Buffer.from([0x00]),
  ]);
  const table = readBinaryPlistObjectTableLayout(bytes);
  writeBinaryPlistObjectOffset(bytes, table, 3, table.tableOffset);
  expect(decodeBinaryPlistText(bytes, budget)).toEqual({
    text: "key\nkept",
    complete: false,
  });
});

it("bounds the text that overlapping table entries repeat", () => {
  const entries = 200;
  const headerBytes = 6;
  const shared = Buffer.alloc(60_000 + entries * headerBytes, 0x61);
  const root = Buffer.from([0xd1, 1, 2, 0x51, 0x6b, 0x51, 0x76]);
  const offsets = [8, 11, 13];
  for (let entry = 0; entry < entries; entry += 1) {
    const at = entry * headerBytes;
    shared.set([0x4f, 0x12], at);
    shared.writeUInt32BE(shared.length - at - headerBytes, at + 2);
    offsets.push(8 + root.length + at);
  }
  const table = 8 + root.length + shared.length;
  const bytes = Buffer.alloc(table + offsets.length * 4 + 32);
  bytes.write("bplist00", "latin1");
  root.copy(bytes, 8);
  shared.copy(bytes, 8 + root.length);
  offsets.forEach((offset, entry) =>
    bytes.writeUInt32BE(offset, table + entry * 4),
  );
  const trailer = bytes.length - 32;
  bytes[trailer + 6] = 4;
  bytes[trailer + 7] = 1;
  bytes.writeBigUInt64BE(BigInt(offsets.length), trailer + 8);
  bytes.writeBigUInt64BE(BigInt(table), trailer + 24);
  const toString = vi.spyOn(Buffer.prototype, "toString");
  const decoded = decodeBinaryPlistText(bytes, 2 * budget);
  const decodedBytes = toString.mock.contexts.reduce(
    (total, buffer) => total + (buffer as Buffer).length,
    0,
  );
  toString.mockRestore();
  expect(decoded.complete).toBe(false);
  expect(decoded.text.length).toBeLessThanOrEqual(2 * budget + offsets.length);
  expect(decoded.text).toContain("k");
  expect(decodedBytes).toBeLessThanOrEqual(2 * budget + bytes.length);
});

it("reports a plan without its binary source as a defect, not as bad input", () => {
  const bytes = binaryPlistFromObjects([text("value")]);
  const { binaryValuePlan: _omitted, ...plan } = estimateBinaryPlistExpansion(
    bytes,
    1024 * 1024,
  );
  expect(() => decodeBinaryPlistValue(bytes, plan)).toThrow(
    InternalInvariantError,
  );
});

it("reads a bplist01 header the way CoreFoundation does without rewriting the input", () => {
  const bytes = Buffer.from(
    "62706c6973743031d101025c434642756e646c654e616d655544656c7461080b18000000000000010100000000000000030000000000000000000000000000001e",
    "hex",
  );
  const original = Buffer.from(bytes);
  expect(decodeInfoPlistValue(bytes, ["CFBundleName"])).toEqual({
    CFBundleName: "Delta",
  });
  expect(decode(bytes)).toEqual({ CFBundleName: "Delta" });
  expect(bytes.equals(original)).toBe(true);
});

it("recognizes the bplist00 and bplist01 revisions only", () => {
  const signature = (header: string) =>
    hasBinaryPlistSignature(Buffer.from(header, "latin1"));
  expect(signature("bplist00")).toBe(true);
  expect(signature("bplist01")).toBe(true);
  expect(signature("bplist02")).toBe(false);
  expect(signature("bplist10")).toBe(false);
  expect(signature("bplist0")).toBe(false);
});

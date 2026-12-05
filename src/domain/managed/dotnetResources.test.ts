import { describe, expect, it } from "vitest";
import {
  dotnetResourcesFile,
  resourceBoolean,
  resourceBytes,
  resourceChar,
  resourceDateTime,
  resourceDecimal,
  resourceDouble,
  resourceInt32,
  resourceInt64,
  resourceNull,
  resourceSerialized,
  resourceSingle,
  resourceStream,
  resourceString,
  resourceTimeSpan,
  resourceUInt64,
} from "../../../tests/fixtures/dotnetResources.js";
import {
  DOTNET_RESOURCE_VALUE_HEAD_BYTES,
  decodeDotnetResourceName,
  dotnetResourceNameHash,
  hasDotnetResourcesHeader,
  readDotnetResourceName,
  readDotnetResourceSetHeader,
  readDotnetResourceValue,
  readInt7,
  type DotnetResourcesLimits,
} from "./dotnetResources.js";

const LIMITS: DotnetResourcesLimits = {
  resource_count: 1000,
  type_count: 16,
  header_bytes: 1024 * 1024,
};

const header = (bytes: Buffer, limits = LIMITS) =>
  readDotnetResourceSetHeader(bytes, bytes.length, limits);

const value = (
  entry: {
    readonly type: number | { readonly userType: string };
    readonly payload: Buffer;
  },
  typeNames: readonly string[] = [],
) => {
  const code =
    typeof entry.type === "number"
      ? entry.type
      : 0x40 + typeNames.indexOf(entry.type.userType);
  const bytes = Buffer.concat([Buffer.of(code), entry.payload]);
  return readDotnetResourceValue(
    bytes.subarray(0, DOTNET_RESOURCE_VALUE_HEAD_BYTES),
    bytes.length,
    2,
    typeNames,
  );
};

describe("dotnetResourceNameHash", () => {
  it("matches the hashes ResourceWriter stored in a .NET Framework resource set", () => {
    // Read from the hash table of a set written by .NET Framework 4.8.
    expect(dotnetResourceNameHash("greeting")).toBe(-2143672700);
    expect(dotnetResourceNameHash("views/searchitemlist.baml")).toBe(
      -929394271,
    );
    expect(dotnetResourceNameHash("span")).toBe(2088322761);
    expect(dotnetResourceNameHash("")).toBe(5381);
  });
});

describe("readInt7", () => {
  it("decodes one to five groups and rejects a fifth group over four bits", () => {
    expect(readInt7(Buffer.of(0x7f), 0)).toEqual({
      ok: true,
      value: { value: 127, size: 1 },
    });
    expect(readInt7(Buffer.of(0x80, 0x01), 0)).toEqual({
      ok: true,
      value: { value: 128, size: 2 },
    });
    // -1 is how version 1 sets mark a null value.
    expect(readInt7(Buffer.of(0xff, 0xff, 0xff, 0xff, 0x0f), 0)).toEqual({
      ok: true,
      value: { value: -1, size: 5 },
    });
    expect(readInt7(Buffer.of(0xff, 0xff, 0xff, 0xff, 0x10), 0)).toEqual({
      ok: false,
      error: "malformed",
    });
    expect(readInt7(Buffer.of(0x80, 0x80), 0)).toEqual({
      ok: false,
      error: "truncated",
    });
  });
});

describe("hasDotnetResourcesHeader", () => {
  it("claims the magic with a usable ResourceManager header only", () => {
    const set = dotnetResourcesFile({ a: resourceString("x") });
    expect(hasDotnetResourcesHeader(set)).toBe(true);
    expect(hasDotnetResourcesHeader(set.subarray(0, 11))).toBe(false);
    const zeroVersion = Buffer.from(set);
    zeroVersion.writeInt32LE(0, 4);
    expect(hasDotnetResourcesHeader(zeroVersion)).toBe(false);
    const otherMagic = Buffer.from(set);
    otherMagic[0] = 0;
    expect(hasDotnetResourcesHeader(otherMagic)).toBe(false);
  });
});

describe("readDotnetResourceSetHeader", () => {
  it("reads the manager and set headers through the name section bounds", () => {
    const bytes = dotnetResourcesFile({
      b: resourceString("two"),
      a: resourceSerialized("Contoso.Point, Contoso", Buffer.of(1, 2)),
    });
    const parsed = header(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toMatchObject({
      managerHeaderVersion: 1,
      readerType: expect.stringContaining("System.Resources.ResourceReader"),
      resourceSetType: "System.Resources.RuntimeResourceSet",
      version: 2,
      resourceCount: 2,
      typeNames: ["Contoso.Point, Contoso"],
    });
    // The hash table is 8-byte aligned after the type names.
    expect((parsed.value.nameSectionOffset - 4 - 2 * 8) % 8).toBe(0);
    const nameSection = bytes.subarray(
      parsed.value.nameSectionOffset,
      parsed.value.dataSectionOffset,
    );
    const names = parsed.value.namePositions.map((position) => {
      const record = readDotnetResourceName(nameSection, position);
      return record.ok
        ? decodeDotnetResourceName(record.value.nameBytes)
        : null;
    });
    expect(names.sort()).toEqual(["a", "b"]);
  });

  it("asks for more bytes when the header continues past the prefix", () => {
    const bytes = dotnetResourcesFile({
      a: resourceSerialized("T".repeat(300), Buffer.alloc(0)),
    });
    const short = readDotnetResourceSetHeader(
      bytes.subarray(0, 200),
      bytes.length,
      LIMITS,
    );
    expect(short).toEqual({
      ok: false,
      error: { kind: "truncated", required: expect.any(Number) },
    });
    if (short.ok || short.error.kind !== "truncated") return;
    expect(short.error.required).toBeGreaterThan(200);
    expect(header(bytes).ok).toBe(true);
  });

  it("skips a newer ResourceManager header without naming its types", () => {
    const bytes = dotnetResourcesFile({ a: resourceInt32(1) });
    bytes.writeInt32LE(2, 4);
    expect(header(bytes)).toMatchObject({
      ok: true,
      value: {
        managerHeaderVersion: 2,
        readerType: null,
        resourceSetType: null,
      },
    });
  });

  it.each([
    [
      "unsupported set version",
      (bytes: Buffer, set: number) => bytes.writeInt32LE(3, set),
      "RuntimeResourceSet version 3 is not supported",
    ],
    [
      "negative resource count",
      (bytes: Buffer, set: number) => bytes.writeInt32LE(-1, set + 4),
      "The resource count is negative",
    ],
    [
      "negative type count",
      (bytes: Buffer, set: number) => bytes.writeInt32LE(-1, set + 8),
      "The type count is negative",
    ],
  ])("rejects a %s", (_label, corrupt, reason) => {
    const bytes = dotnetResourcesFile({ a: resourceInt32(1) });
    corrupt(bytes, 12 + bytes.readInt32LE(8));
    expect(header(bytes)).toEqual({
      ok: false,
      error: { kind: "malformed", reason },
    });
  });

  it("rejects a data section offset outside the set and stray name positions", () => {
    const bytes = dotnetResourcesFile({ a: resourceInt32(1) });
    const parsed = header(bytes);
    if (!parsed.ok) throw new Error("fixture header must parse");
    const dataField = parsed.value.nameSectionOffset - 4;
    const outside = Buffer.from(bytes);
    outside.writeInt32LE(bytes.length + 1, dataField);
    expect(header(outside)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    const stray = Buffer.from(bytes);
    stray.writeInt32LE(1000, dataField - 4);
    expect(header(stray)).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        reason: "A name position lies outside the name section",
      },
    });
  });

  it("reports the limit a header exceeds", () => {
    const bytes = dotnetResourcesFile({
      a: resourceInt32(1),
      b: resourceInt32(2),
      c: resourceSerialized("One", Buffer.alloc(0)),
      d: resourceSerialized("Two", Buffer.alloc(0)),
    });
    expect(header(bytes, { ...LIMITS, resource_count: 3 })).toEqual({
      ok: false,
      error: { kind: "limit", field: "resource_count", required: 4 },
    });
    expect(header(bytes, { ...LIMITS, type_count: 1 })).toEqual({
      ok: false,
      error: { kind: "limit", field: "type_count", required: 2 },
    });
    expect(header(bytes, { ...LIMITS, header_bytes: 64 })).toMatchObject({
      ok: false,
      error: { kind: "limit", field: "header_bytes" },
    });
  });
});

describe("readDotnetResourceName", () => {
  it("reads a record without decoding, and decodes ill-formed UTF-16 as null", () => {
    const lone = Buffer.concat([
      Buffer.of(2),
      Buffer.of(0x00, 0xd8),
      Buffer.of(7, 0, 0, 0),
    ]);
    const record = readDotnetResourceName(lone, 0);
    expect(record).toMatchObject({ ok: true, value: { dataOffset: 7 } });
    if (!record.ok) return;
    expect(record.value.nameBytes.equals(Buffer.of(0x00, 0xd8))).toBe(true);
    expect(decodeDotnetResourceName(record.value.nameBytes)).toBeNull();
    expect(decodeDotnetResourceName(Buffer.from("名前", "utf16le"))).toBe(
      "名前",
    );
    expect(
      readDotnetResourceName(Buffer.concat([Buffer.of(3), Buffer.alloc(7)]), 0),
    ).toMatchObject({ ok: false });
    expect(readDotnetResourceName(Buffer.of(4, 0x61, 0), 0)).toMatchObject({
      ok: false,
    });
  });
});

describe("readDotnetResourceValue", () => {
  it.each([
    ["Int32", resourceInt32(-5), -5],
    ["Boolean", resourceBoolean(true), true],
    ["Char", resourceChar(0x4e16), "世"],
    ["Int64", resourceInt64(-9_000_000_000_000n), "-9000000000000"],
    [
      "UInt64",
      resourceUInt64(18_000_000_000_000_000_000n),
      "18000000000000000000",
    ],
    ["Single", resourceSingle(1.5), 1.5],
    ["Double", resourceDouble(2.25), 2.25],
    ["Decimal", resourceDecimal(-795n, 1), "-79.5"],
    ["Decimal", resourceDecimal(5n, 3), "0.005"],
    ["TimeSpan", resourceTimeSpan(54_000_000_000n), "54000000000"],
  ])("decodes a %s scalar", (codeName, entry, expected) => {
    expect(value(entry)).toMatchObject({
      ok: true,
      value: {
        valueKind: "scalar",
        typeCodeName: codeName,
        payloadStart: 1,
        payloadLength: entry.payload.length,
        value: expected,
      },
    });
  });

  it("keeps values JSON cannot carry faithfully null", () => {
    for (const entry of [
      resourceDouble(Number.NaN),
      resourceSingle(Number.POSITIVE_INFINITY),
      resourceDouble(-0),
      resourceChar(0xd800),
    ])
      expect(value(entry)).toMatchObject({ ok: true, value: { value: null } });
  });

  it("decodes DateTime ticks and kinds", () => {
    const ticks =
      (BigInt(Date.UTC(2026, 11, 5, 13, 14, 15)) + 62_135_596_800_000n) *
        10_000n +
      1234n;
    expect(value(resourceDateTime(ticks, 1))).toMatchObject({
      ok: true,
      value: { value: "2026-12-05T13:14:15.0001234Z", dateTimeKind: "utc" },
    });
    expect(value(resourceDateTime(0n, 0))).toMatchObject({
      ok: true,
      value: {
        value: "0001-01-01T00:00:00.0000000",
        dateTimeKind: "unspecified",
      },
    });
    // ToBinary stores a Local value as its UTC instant.
    expect(value(resourceDateTime(ticks, 2))).toMatchObject({
      ok: true,
      value: { value: "2026-12-05T13:14:15.0001234Z", dateTimeKind: "local" },
    });
    // Past DateTime.MaxValue.
    expect(
      value(resourceDateTime(3_155_378_976_000_000_000n, 0)),
    ).toMatchObject({ ok: true, value: { value: null } });
  });

  it("serves strings, byte arrays and streams as payload ranges", () => {
    expect(value(resourceString("héllo"))).toMatchObject({
      ok: true,
      value: { valueKind: "string", payloadStart: 2, payloadLength: 6 },
    });
    expect(value(resourceBytes(Buffer.of(1, 2, 3)))).toMatchObject({
      ok: true,
      value: { valueKind: "bytes", payloadStart: 5, payloadLength: 3 },
    });
    expect(value(resourceStream(Buffer.alloc(0)))).toMatchObject({
      ok: true,
      value: { valueKind: "stream", payloadStart: 5, payloadLength: 0 },
    });
    expect(value(resourceNull())).toMatchObject({
      ok: true,
      value: { valueKind: "null", payloadLength: 0 },
    });
  });

  it("names a user type without decoding its serialized bytes", () => {
    expect(
      value(resourceSerialized("Contoso.Point", Buffer.of(9, 9, 9)), [
        "Contoso.Point",
      ]),
    ).toEqual({
      ok: true,
      value: {
        valueKind: "serialized",
        typeCode: 0x40,
        typeCodeName: null,
        userTypeName: "Contoso.Point",
        payloadStart: 1,
        payloadLength: 3,
        value: null,
      },
    });
    expect(value({ type: 0x41, payload: Buffer.alloc(0) }, ["One"])).toEqual({
      ok: false,
      error: "The entry names a type outside the type table",
    });
  });

  it("rejects a negative version 2 type code", () => {
    const negative = Buffer.of(0xff, 0xff, 0xff, 0xff, 0x0f);
    expect(readDotnetResourceValue(negative, 5, 2, [])).toEqual({
      ok: false,
      error: "The entry's type code is negative",
    });
  });

  it("reports reserved codes as unknown and overruns as malformed", () => {
    expect(value({ type: 0x11, payload: Buffer.of(1, 2) })).toMatchObject({
      ok: true,
      value: { valueKind: "unknown", typeCodeName: null, payloadLength: 2 },
    });
    const overrun = Buffer.concat([Buffer.of(0x20), Buffer.of(10, 0, 0, 0, 1)]);
    expect(readDotnetResourceValue(overrun, overrun.length, 2, [])).toEqual({
      ok: false,
      error: "The byte payload overruns the entry",
    });
    expect(readDotnetResourceValue(Buffer.of(0x08, 1, 2), 3, 2, [])).toEqual({
      ok: false,
      error: "The Int32 value is truncated",
    });
    expect(readDotnetResourceValue(Buffer.of(0x01, 9, 0x61), 3, 2, [])).toEqual(
      { ok: false, error: "The string overruns the entry" },
    );
  });

  it("lists version 1 values by type name and reads -1 as null", () => {
    expect(
      readDotnetResourceValue(Buffer.of(0x00, 7, 7), 3, 1, ["System.String"]),
    ).toMatchObject({
      ok: true,
      value: {
        valueKind: "serialized",
        typeCode: null,
        userTypeName: "System.String",
        payloadStart: 1,
        payloadLength: 2,
      },
    });
    expect(
      readDotnetResourceValue(
        Buffer.of(0xff, 0xff, 0xff, 0xff, 0x0f),
        5,
        1,
        [],
      ),
    ).toMatchObject({ ok: true, value: { valueKind: "null" } });
  });
});

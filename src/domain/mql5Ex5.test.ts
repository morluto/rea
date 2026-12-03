import { describe, expect, it } from "vitest";

import { ex5Program } from "./mql5Ex5.fixture.js";
import {
  MQL5_EX5_HEADER_BYTES,
  MQL5_EX5_MAX_RESOURCES,
  MQL5_EX5_RESOURCES_LIMIT,
  hasMql5Ex5Magic,
  mql5Ex5ResourceTableRange,
  parseMql5Ex5Header,
  parseMql5Ex5Layout,
} from "./mql5Ex5.js";
import { ParseFailureError } from "./parseFailure.js";

const layoutOf = (bytes: Buffer) => {
  const header = parseMql5Ex5Header(
    bytes.subarray(0, MQL5_EX5_HEADER_BYTES),
    bytes.length,
  );
  const range = mql5Ex5ResourceTableRange(header, bytes.length);
  return parseMql5Ex5Layout(
    header,
    range === undefined
      ? undefined
      : bytes.subarray(range.offset, range.offset + range.length),
    bytes.length,
  );
};

const failureOf = (run: () => unknown) => {
  try {
    run();
  } catch (cause) {
    if (cause instanceof ParseFailureError) return cause.failure;
    throw cause;
  }
  throw new Error("expected a parse failure");
};

describe("MQL5 EX5 header", () => {
  it("reads the program type, compiler build and property slots", () => {
    const { metadata, regions, limitations } = layoutOf(
      ex5Program({ programType: 4, compilerBuild: 3802, version: "5.50" }),
    );
    expect(metadata).toMatchObject({
      kind: "mql5-ex5",
      program_type: "indicator",
      program_type_code: 4,
      compiler_build: 3802,
      properties: {
        copyright: {
          offset: 0xa8,
          state: "declared",
          text: "Copyright 2026, Example",
        },
        link: {
          offset: 0x1a8,
          state: "declared",
          text: "https://example.test",
        },
        version: { offset: 0x2a8, state: "declared", text: "5.50" },
      },
      body: { offset: MQL5_EX5_HEADER_BYTES, length: 17 },
      resource_count: 0,
      resource_section: null,
    });
    expect(metadata.unknown_header_fields).toEqual([
      { offset: 0x04, width: 2, value: 113 },
      { offset: 0x08, width: 4, value: 0x400 },
      { offset: 0x0e, width: 2, value: 1 },
      { offset: 0x10, width: 4, value: 1252 },
    ]);
    expect(regions.map((region) => region.path)).toEqual(["body.stored"]);
    expect(limitations).toEqual([]);
  });

  it("keeps an unknown program type code and empty or ill-formed slots", () => {
    const bytes = ex5Program({ programType: 7, copyright: "" });
    // A lone high surrogate in the link slot.
    bytes.writeUInt16LE(0xd800, 0x1a8);
    bytes.writeUInt16LE(0x0041, 0x1aa);
    const { metadata } = layoutOf(bytes);
    expect(metadata.program_type).toBe("unknown");
    expect(metadata.program_type_code).toBe(7);
    expect(metadata.properties.copyright).toEqual({
      offset: 0xa8,
      state: "empty",
      text: null,
    });
    expect(metadata.properties.link).toEqual({
      offset: 0x1a8,
      state: "malformed",
      text: null,
    });
  });

  it("recognizes only the EX5 magic", () => {
    expect(hasMql5Ex5Magic(ex5Program())).toBe(true);
    expect(hasMql5Ex5Magic(Buffer.from("EX4\u0002"))).toBe(false);
    expect(
      failureOf(() => parseMql5Ex5Header(Buffer.from("MZ"), 2)),
    ).toMatchObject({ kind: "unrecognized", field: "magic" });
  });

  it("refuses a header shorter than its fixed size", () => {
    const bytes = ex5Program().subarray(0, 0x100);
    expect(
      failureOf(() => parseMql5Ex5Header(bytes, bytes.length)),
    ).toMatchObject({
      kind: "truncated",
      extent: { availableBytes: 0x100, requiredBytes: MQL5_EX5_HEADER_BYTES },
    });
  });
});

describe("MQL5 EX5 resources", () => {
  const resources = [
    {
      name: "res\\Close.bmp",
      payload: Buffer.from("close"),
      unpackedSize: 1078,
    },
    { name: "Textures\\checker.bmp", payload: Buffer.alloc(20, 7) },
  ];

  it("lists each resource payload as a stored range after the table", () => {
    const bytes = ex5Program({ resources });
    const { metadata, regions, limitations } = layoutOf(bytes);
    const tableOffset = MQL5_EX5_HEADER_BYTES + 17;
    expect(metadata.resource_count).toBe(2);
    expect(metadata.body).toEqual({
      offset: MQL5_EX5_HEADER_BYTES,
      length: 17,
    });
    expect(metadata.resource_section).toEqual({
      offset: tableOffset,
      length: bytes.length - tableOffset,
    });
    const payloadStart = tableOffset + 2 * 0x9c;
    expect(regions.slice(1)).toEqual([
      {
        path: "resources/0000.stored",
        offset: payloadStart,
        length: 5,
        metadata: {
          kind: "mql5-ex5-entry",
          role: "resource",
          table_index: 0,
          name: "res\\Close.bmp",
          resource_kind: 2,
          record_index: 1,
          unpacked_size: 1078,
        },
      },
      expect.objectContaining({
        path: "resources/0001.stored",
        offset: payloadStart + 16,
        length: 20,
      }),
    ]);
    expect(
      bytes.subarray(payloadStart, payloadStart + 5).toString("latin1"),
    ).toBe("close");
    expect(limitations).toEqual([]);
  });

  it("omits a payload that ends past the file and reports it", () => {
    const bytes = ex5Program({ resources });
    const tableOffset = bytes.readUInt32LE(0x18);
    bytes.writeUInt32LE(0xffff, tableOffset + 0x9c + 0x08);
    const { regions, limitations } = layoutOf(bytes);
    expect(regions.map((region) => region.path)).toEqual([
      "body.stored",
      "resources/0000.stored",
    ]);
    expect(limitations).toEqual([
      expect.stringContaining("record 1 payload of 65535 bytes"),
    ]);
  });

  it("refuses a resource table that is inconsistent with the file", () => {
    const bytes = ex5Program({ resources });
    const header = (patch: (copy: Buffer) => void) => {
      const copy = Buffer.from(bytes);
      patch(copy);
      return () =>
        mql5Ex5ResourceTableRange(
          parseMql5Ex5Header(copy, copy.length),
          copy.length,
        );
    };
    expect(
      failureOf(header((copy) => copy.writeUInt32LE(0x10, 0x18))),
    ).toMatchObject({ kind: "malformed", field: "resource_table_offset" });
    expect(
      failureOf(header((copy) => copy.writeUInt32LE(9, 0x14))),
    ).toMatchObject({ kind: "truncated", field: "resource_table" });
    expect(
      failureOf(header((copy) => copy.writeUInt32LE(1, 0x1c))),
    ).toMatchObject({ kind: "malformed", field: "resource_section_bytes" });
    expect(
      failureOf(
        header((copy) => copy.writeUInt32LE(MQL5_EX5_MAX_RESOURCES + 1, 0x14)),
      ),
    ).toMatchObject({
      kind: "limit",
      limit: {
        name: MQL5_EX5_RESOURCES_LIMIT,
        maximum: MQL5_EX5_MAX_RESOURCES,
        required: MQL5_EX5_MAX_RESOURCES + 1,
      },
    });
  });

  it("reports a stray table offset without resources as a limitation", () => {
    const bytes = ex5Program();
    bytes.writeUInt32LE(0x400, 0x18);
    const { metadata, limitations } = layoutOf(bytes);
    expect(metadata.resource_section).toBeNull();
    expect(metadata.body.length).toBe(bytes.length - MQL5_EX5_HEADER_BYTES);
    expect(limitations).toEqual([
      expect.stringContaining("declares no resources"),
    ]);
  });
});

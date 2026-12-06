import { describe, expect, it } from "vitest";

import { recognizeArtifactFormat } from "./artifactFormatRecognition.js";
import {
  chromiumPakCompression,
  chromiumPakNeedsWholeResource,
  chromiumPakRecognition,
  chromiumPakTablesBytes,
  parseChromiumPak,
} from "./chromiumPak.js";
import { chromiumPak, chromiumPakOffsetField } from "./chromiumPak.fixture.js";
import { chromiumPakMetadataSchema } from "./formatMetadata/chromiumPakMetadata.js";

const parse = (pak: Buffer) => parseChromiumPak(pak, pak.length);

const recognize = (bytes: Buffer) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
  });

describe("Chromium resource pack layout", () => {
  it("reads a version 5 header, its resources and an alias", () => {
    const pak = chromiumPak();
    const layout = parse(pak);
    // 12 header bytes, five 6-byte table entries, one 4-byte alias.
    const data = 12 + 5 * 6 + 4;
    expect(layout.limitations).toEqual([]);
    expect(chromiumPakMetadataSchema.parse(layout.metadata)).toEqual({
      kind: "chromium-pak",
      version: 5,
      encoding: 1,
      encoding_name: "utf-8",
      resource_count: 4,
      alias_count: 1,
      data_end: pak.length,
    });
    expect(layout.entries).toEqual([
      {
        path: "101",
        offset: data,
        length: 18,
        resourceId: 101,
        resourceIndex: 0,
        aliasOf: null,
      },
      {
        path: "205",
        offset: data + 18,
        length: 10,
        resourceId: 205,
        resourceIndex: 1,
        aliasOf: null,
      },
      {
        path: "307",
        offset: data + 28,
        length: 11,
        resourceId: 307,
        resourceIndex: 2,
        aliasOf: null,
      },
      {
        path: "409",
        offset: data + 39,
        length: 0,
        resourceId: 409,
        resourceIndex: 3,
        aliasOf: null,
      },
      {
        path: "150",
        offset: data,
        length: 18,
        resourceId: 150,
        resourceIndex: 0,
        aliasOf: 101,
      },
    ]);
    expect(chromiumPakTablesBytes(pak)).toBe(data);
  });

  it("reads a version 4 header, which has no alias table", () => {
    const pak = chromiumPak({ version: 4, encoding: 0 });
    const layout = parse(pak);
    expect(layout.metadata).toMatchObject({
      version: 4,
      encoding: 0,
      encoding_name: "binary",
      resource_count: 4,
      alias_count: 0,
    });
    expect(layout.entries[0]).toMatchObject({ path: "101", offset: 9 + 5 * 6 });
  });

  it("names the codec Chromium would apply from a resource's leading bytes", () => {
    expect(
      chromiumPakCompression(Buffer.from([0x1e, 0x9b, 0x34, 0x12, 0, 0, 0, 1])),
    ).toEqual({
      compression: "brotli",
      declared_uncompressed_bytes: 0x100_0000_1234,
    });
    const gzip = (flags: number, ...rest: number[]) =>
      Buffer.from([0x1f, 0x8b, 0x08, flags, 0, 0, 0, 0, 0, 3, ...rest]);
    expect(chromiumPakCompression(gzip(0))).toEqual({
      compression: "gzip",
      declared_uncompressed_bytes: null,
    });
    expect(
      chromiumPakCompression(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])),
    ).toEqual({
      compression: "zstd",
      declared_uncompressed_bytes: null,
    });
    // A brotli magic without the 8-byte header is not one Chromium decodes.
    expect(chromiumPakCompression(Buffer.from([0x1e, 0x9b, 1]))).toEqual({
      compression: null,
      declared_uncompressed_bytes: null,
    });
  });

  it.each([
    ["the gzip magic alone", Buffer.from([0x1f, 0x8b, 0x08]), null],
    [
      "a fixed header one byte short",
      Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0]),
      null,
    ],
    [
      "a file name without its terminator",
      Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 3, 0x61, 0x62]),
      null,
    ],
    [
      "a file name and its terminator",
      Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 3, 0x61, 0]),
      "gzip",
    ],
    [
      "an extra field cut short",
      Buffer.from([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 3, 4, 0, 1, 2]),
      null,
    ],
    [
      "an extra field, a comment and a header CRC",
      Buffer.from([
        0x1f, 0x8b, 0x08, 0x16, 0, 0, 0, 0, 0, 3, 1, 0, 9, 0x63, 0, 0xaa, 0xbb,
      ]),
      "gzip",
    ],
    [
      "a header CRC cut short",
      Buffer.from([0x1f, 0x8b, 0x08, 0x02, 0, 0, 0, 0, 0, 3, 0xaa]),
      null,
    ],
  ] as const)(
    "names gzip only for a complete header, as Chromium does: %s",
    (_label, bytes, codec) => {
      expect(chromiumPakCompression(bytes).compression).toBe(codec);
    },
  );

  it("asks for the whole resource only when gzip flags optional fields", () => {
    expect(
      chromiumPakNeedsWholeResource(Buffer.from([0x1f, 0x8b, 0x08, 0x08])),
    ).toBe(true);
    expect(
      chromiumPakNeedsWholeResource(Buffer.from([0x1f, 0x8b, 0x08, 0])),
    ).toBe(false);
    expect(
      chromiumPakNeedsWholeResource(Buffer.from([0x1e, 0x9b, 0x08, 0x08])),
    ).toBe(false);
  });

  it("reports an alias that repeats a resource ID", () => {
    const layout = parse(chromiumPak({ aliases: [[101, 1]] }));
    expect(layout.limitations).toEqual([
      expect.stringMatching(
        /^1 ID\(s\) name more than one resource or alias, starting with 101\./u,
      ),
    ]);
  });

  it.each([
    [
      "a gap after the tables",
      4,
      /^4 byte\(s\) from offset 0x2e, where the tables end/u,
    ],
    [
      "a first resource inside the tables",
      -2,
      /^The first resource starts at 0x2c, inside the tables/u,
    ],
  ] as const)("reports %s", (_label, shift, message) => {
    const pak = chromiumPak();
    const field = chromiumPakOffsetField(5, 0);
    pak.writeUInt32LE(pak.readUInt32LE(field) + shift, field);
    expect(parse(pak).limitations).toEqual([expect.stringMatching(message)]);
  });

  it("reports bytes after the last resource and IDs out of order", () => {
    const layout = parse(
      chromiumPak({
        resources: [
          [9, Buffer.from("a")],
          [3, Buffer.from("b")],
        ],
        aliases: [],
        trailing: Buffer.from("tail"),
      }),
    );
    expect(layout.limitations).toEqual([
      "1 resource or alias ID(s) do not follow a strictly increasing order. Chromium finds IDs by binary search, so it may not reach those entries.",
      expect.stringMatching(
        /^4 byte\(s\) from offset 0x[0-9a-f]+, where the end entry/u,
      ),
    ]);
  });

  it.each([
    [
      "an offset past the end of the file",
      (pak: Buffer) =>
        pak.writeUInt32LE(pak.length + 1, chromiumPakOffsetField(5, 4)),
      "resource_offset",
    ],
    [
      "offsets that decrease",
      (pak: Buffer) =>
        pak.writeUInt32LE(
          pak.readUInt32LE(chromiumPakOffsetField(5, 1)) - 1,
          chromiumPakOffsetField(5, 2),
        ),
      "resource_offset",
    ],
    [
      "an alias past the resource table",
      (pak: Buffer) => pak.writeUInt16LE(4, 12 + 5 * 6 + 2),
      "alias_resource_index",
    ],
    [
      "an encoding Chromium rejects",
      (pak: Buffer) => {
        pak[4] = 3;
      },
      "encoding",
    ],
  ] as const)(
    "refuses %s, as Chromium's loader does",
    (_label, corrupt, field) => {
      const pak = chromiumPak();
      corrupt(pak);
      expect(() => parse(pak)).toThrow(
        expect.objectContaining({
          failure: expect.objectContaining({ kind: "malformed", field }),
        }),
      );
    },
  );

  it("refuses tables that end past the file as truncated", () => {
    const pak = chromiumPak().subarray(0, 20);
    expect(() => parse(pak)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          field: "tables",
          offset: 20,
        }),
      }),
    );
  });
});

describe("Chromium resource pack recognition", () => {
  it.each([4, 5] as const)(
    "claims a version %s pack by its layout",
    (version) => {
      expect(recognize(chromiumPak({ version }))).toMatchObject({
        state: "recognized",
        format: "chromium-pak",
      });
    },
  );

  it("does not claim other bytes that start with a version word", () => {
    const other = Buffer.alloc(64, 0x41);
    other.writeUInt32LE(5, 0);
    other.fill(0, 4, 8);
    expect(chromiumPakRecognition(other, other.length)).toBeUndefined();
  });

  it("does not claim a pack whose first resource does not start after its tables", () => {
    const pak = chromiumPak();
    pak.writeUInt32LE(
      pak.readUInt32LE(chromiumPakOffsetField(5, 0)) + 4,
      chromiumPakOffsetField(5, 0),
    );
    expect(chromiumPakRecognition(pak, pak.length)).toBeUndefined();
  });

  it("refuses a pack whose tables end past the file", () => {
    const pak = chromiumPak();
    expect(chromiumPakRecognition(pak.subarray(0, 40), 40)).toMatchObject({
      state: "refused",
      reason: expect.stringContaining("tables end at offset 0x2e"),
    });
  });

  it("refuses a version 4 count that 16-bit IDs cannot name", () => {
    const pak = Buffer.alloc(9 + 6);
    pak.writeUInt32LE(4, 0);
    pak.writeUInt32LE(0x1_0001, 4);
    pak[8] = 1;
    const tablesEnd = 9 + 0x1_0002 * 6;
    pak.writeUInt32LE(tablesEnd, 11);
    expect(chromiumPakRecognition(pak, tablesEnd)).toMatchObject({
      state: "refused",
      reason: expect.stringContaining("16-bit resource IDs"),
    });
    expect(() => chromiumPakTablesBytes(pak)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({ kind: "unsupported" }),
      }),
    );
  });
});

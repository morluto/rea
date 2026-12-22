import { describe, expect, it } from "vitest";

import { recognizeArtifactFormat } from "../artifactFormatRecognition.js";
import {
  SILABS_GBL_MAX_FILE_BYTES,
  createSilabsGblDecoder,
  type SilabsGblImage,
} from "./silabsGbl.js";
import { GBL_TAG, gblFile, type GblFixture } from "./silabsGbl.fixture.js";

const decode = (bytes: Uint8Array) => {
  const decoder = createSilabsGblDecoder(bytes.length);
  if (!decoder.ok) return decoder;
  for (let offset = 0; offset < bytes.length; offset += 7) {
    const written = decoder.value.write(bytes.subarray(offset, offset + 7));
    if (!written.ok) return written;
  }
  return decoder.value.finish();
};

const image = (fixture: GblFixture): SilabsGblImage => {
  const decoded = decode(gblFile(fixture));
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const entryFacts = ({ entries }: SilabsGblImage) =>
  entries.map(({ path, dataOffset, tagCount, erasedFillBytes, bytes }) => ({
    path,
    dataOffset,
    tagCount,
    erasedFillBytes,
    bytes: [...bytes],
  }));

const program = (address: number, data: readonly number[]) => ({
  id: GBL_TAG.eraseProgram,
  words: [address],
  data,
});

describe("Silicon Labs GBL regions", () => {
  it("joins program tags separated by unwritten bytes of an erased flash page", () => {
    const decoded = image({
      tags: [
        {
          id: GBL_TAG.application,
          words: [1, 0x0102_0304, 0],
          data: Array.from({ length: 16 }, (_, index) => index),
        },
        program(0x4000, [1, 2, 3, 4]),
        program(0x4008, [5, 6, 7, 8]),
        program(0x400c, [9, 10, 11, 12]),
        { id: GBL_TAG.metadata, data: [0x7b, 0x7d] },
      ],
      trailing: [0xff, 0xff],
    });
    expect(entryFacts(decoded)).toEqual([
      {
        path: "program-0-0x00004000-0x0000400f.bin",
        dataOffset: null,
        tagCount: 3,
        erasedFillBytes: 4,
        bytes: [1, 2, 3, 4, 255, 255, 255, 255, 5, 6, 7, 8, 9, 10, 11, 12],
      },
      {
        path: "metadata-0.bin",
        dataOffset: 108,
        tagCount: 1,
        erasedFillBytes: 0,
        bytes: [0x7b, 0x7d],
      },
    ]);
    expect(decoded.complete).toBe(true);
    expect(decoded.limitations).toEqual([
      expect.stringMatching(
        /1 program region\(s\) join tags[\s\S]*those 4 byte\(s\) with 0xff[\s\S]*0x00004000/u,
      ),
    ]);
    expect(decoded.metadata).toMatchObject({
      encrypted: false,
      signed: false,
      application: {
        type: 1,
        type_names: ["zigbee"],
        version: 0x0102_0304,
        product_id: "000102030405060708090a0b0c0d0e0f",
      },
      program_region_count: 1,
      program_bytes: 12,
      tag_count: 7,
      omitted_tags: 0,
      trailing_bytes: 2,
    });
    expect(decoded.metadata.computed_crc32).toBe(
      decoded.metadata.declared_crc32,
    );
  });

  it.each([
    ["the next flash page", 0x4000, 0x4801],
    ["a lower address", 0x4000, 0x2000],
    ["an address inside the previous block", 0x4000, 0x4002],
  ])("keeps a program tag at %s as its own region", (_name, first, second) => {
    const decoded = image({
      tags: [program(first, [1, 2, 3, 4]), program(second, [5, 6, 7, 8])],
    });
    expect(
      decoded.entries.map(({ startAddress, dataOffset, erasedFillBytes }) => [
        startAddress,
        dataOffset !== null,
        erasedFillBytes,
      ]),
    ).toEqual([
      [first, true, 0],
      [second, true, 0],
    ]);
    expect(
      decoded.limitations.some((item) => item.includes("overlap in flash")),
    ).toBe(second === 0x4002);
  });

  it("joins up to the end of the erased page and no further", () => {
    expect(
      image({
        tags: [program(0x47fe, [1]), program(0x4800, [2])],
      }).entries,
    ).toHaveLength(1);
    expect(
      image({
        tags: [program(0x47ff, [1]), program(0x4801, [2])],
      }).entries,
    ).toHaveLength(2);
  });

  it("reports a bootloader, secure element and coded payloads as stored bytes", () => {
    const decoded = image({
      tags: [
        {
          id: GBL_TAG.bootloader,
          words: [0x0302_0000, 0x0800_0000],
          data: [1, 2],
        },
        {
          id: GBL_TAG.secureElementUpgrade,
          words: [3, 0x0201_0000],
          data: [3, 4, 5],
        },
        { id: GBL_TAG.programLzma, words: [0x4000], data: [6] },
        { id: GBL_TAG.deltaLz4, words: [7, 8, 0x6000], data: [7] },
      ],
    });
    expect(entryFacts(decoded).map(({ path, bytes }) => [path, bytes])).toEqual(
      [
        ["bootloader-0-0x08000000-0x08000001.bin", [1, 2]],
        ["secure-element-upgrade-0.bin", [3, 4, 5]],
        ["compressed-program-0-0x00004000.lzma", [6]],
        ["delta-0-0x00006000.lz4", [7]],
      ],
    );
    expect(decoded.metadata).toMatchObject({
      bootloader_version: 0x0302_0000,
      secure_element_version: 0x0201_0000,
      program_region_count: 0,
    });
    expect(decoded.limitations.join(" ")).toMatch(
      /LZMA and LZ4 payloads.*not a complete program/u,
    );
  });

  it("names encryption and lists encrypted tags without serving an entry", () => {
    const decoded = image({
      type: 0x101,
      tags: [
        { id: GBL_TAG.encryptionInit, data: new Uint8Array(16) },
        { id: GBL_TAG.encryptedData, data: [1, 2, 3] },
        { id: GBL_TAG.encryptedData, data: [4, 5] },
        { id: GBL_TAG.signature, data: new Uint8Array(64) },
      ],
    });
    expect(decoded.entries).toEqual([]);
    expect(decoded.complete).toBe(false);
    expect(decoded.metadata).toMatchObject({
      encrypted: true,
      signed: true,
      encrypted_bytes: 5,
    });
    expect(decoded.metadata.tags.map(({ name }) => name)).toEqual([
      "header",
      "encryption-init",
      "encrypted-data",
      "encrypted-data",
      "ecdsa-p256-signature",
      "end",
    ]);
    expect(decoded.limitations).toEqual([
      expect.stringContaining("AES-CCM encryption. 5 encrypted byte(s)"),
    ]);
  });

  it("bounds the inline tag list and keeps later tags in the regions", () => {
    const decoded = image({
      tags: Array.from({ length: 40 }, (_, index) =>
        program(0x4000 + index, [index]),
      ),
    });
    expect(decoded.metadata.tags).toHaveLength(32);
    expect(decoded.metadata).toMatchObject({ tag_count: 42, omitted_tags: 10 });
    expect(decoded.entries.map(({ bytes }) => bytes.length)).toEqual([40]);
  });

  it("numbers many stored tags and bounds the joined region note", () => {
    const decoded = image({
      tags: [
        ...Array.from({ length: 12 }, (_, index) =>
          program(0x1_0000 + index * 0x1000 + (index % 2) * 4, [index]),
        ).flatMap((tag) => [
          tag,
          { ...tag, words: [(tag.words[0] ?? 0) + 2] },
        ]),
        ...Array.from({ length: 20_000 }, () => ({
          id: GBL_TAG.metadata,
          data: [],
        })),
      ],
    });
    expect(decoded.entries.at(-1)?.path).toBe("metadata-19999.bin");
    expect(decoded.limitations).toHaveLength(1);
    expect(decoded.limitations[0]).toMatch(/12 program region.*8 more/u);
  });

  it("leaves coverage unknown for undefined tags and data after the end tag", () => {
    expect(image({ tags: [{ id: 0x1234_5678, data: [1] }] })).toMatchObject({
      complete: false,
      limitations: [expect.stringContaining("1 tag(s) have IDs outside")],
    });
    expect(image({ trailing: [1, 2] })).toMatchObject({
      complete: false,
      limitations: [expect.stringContaining("2 byte(s) follow the end tag")],
    });
  });
});

describe("Silicon Labs GBL refusals", () => {
  it.each<[string, GblFixture, string, string]>([
    [
      "another major version",
      { version: 0x0400_0000 },
      "unsupported",
      "0x04000000",
    ],
    [
      "a program tag without an address",
      { tags: [{ id: GBL_TAG.program, data: [1, 2] }] },
      "malformed",
      "fewer than its 4-byte fields",
    ],
    [
      "a program that wraps the address space",
      { tags: [program(0xffff_fffe, [1, 2, 3])] },
      "malformed",
      "wraps past 0xffffffff",
    ],
    [
      "a tag longer than the file",
      {
        tags: [
          { id: GBL_TAG.metadata, data: [1], declaredLength: 0xffff_ffff },
        ],
      },
      "truncated",
      "metadata tag declares 4294967295 bytes",
    ],
  ])("refuses %s", (_name, fixture, kind, message) => {
    expect(decode(gblFile(fixture))).toMatchObject({
      ok: false,
      error: { kind, message: expect.stringContaining(message) },
    });
  });

  it("reports every cut as truncated", () => {
    const bytes = gblFile({ tags: [program(0x4000, [1, 2, 3, 4])] });
    for (let length = 8; length < bytes.length; length += 1)
      expect(decode(bytes.subarray(0, length))).toMatchObject({
        ok: false,
        error: { kind: "truncated", extent: { availableBytes: length } },
      });
  });

  it("refuses a file over the fixed ceiling before allocating it", () => {
    expect(createSilabsGblDecoder(SILABS_GBL_MAX_FILE_BYTES + 1)).toMatchObject(
      { ok: false, error: { kind: "limit" } },
    );
  });
});

it("recognizes the header tag and not a boot sector that shares its first bytes", () => {
  const recognize = (bytes: Buffer) =>
    recognizeArtifactFormat({
      prefix: bytes,
      fileSize: bytes.length,
      espFlashLayout: false,
    });
  const bytes = gblFile();
  expect(recognize(bytes)).toMatchObject({ format: "silabs-gbl" });
  expect(recognize(bytes.subarray(0, 6))).toMatchObject({
    format: "silabs-gbl",
  });
  const other = Buffer.from(bytes);
  other.writeUInt32LE(12, 4);
  expect(recognize(other)).not.toMatchObject({ format: "silabs-gbl" });
});

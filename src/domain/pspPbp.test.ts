import { describe, expect, it } from "vitest";

import { ParseFailureError } from "./parseFailure.js";
import {
  buildPspPbpContainer,
  checkParamSfoByteLimit,
  observeDataPspPrefix,
  parseParamSfo,
  parsePspPbpHeader,
  PSP_PBP_FORMAT,
  PSP_PBP_HEADER_BYTES,
  PSP_PBP_MAX_PARAM_SFO_BYTES,
  PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
  PSP_PBP_MAX_PARAM_SFO_ENTRIES,
  PSP_PBP_PARAM_SFO_BYTES_LIMIT,
  PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT,
  PSP_PBP_PARAM_SFO_ENTRIES_LIMIT,
  pspPbpRecognition,
  readPspPbpContainer,
} from "./pspPbp.js";
import {
  buildParamSfoFixture,
  buildPspPbpFixture,
  defaultParamSfoFixture,
  encryptedPrxStubFixture,
  minimalPspElfFixture,
  repeatedRangeParamSfoFixture,
  syntheticIconBytes,
} from "./pspPbp.fixture.js";

describe("Sony PSP PBP domain parser", () => {
  it("recognizes valid PBP prefixes and refuses truncated magic prefixes", () => {
    const valid = buildPspPbpFixture();
    expect(pspPbpRecognition(valid, valid.length)).toEqual({
      state: "recognized",
    });
    expect(pspPbpRecognition(valid.subarray(0, 4), valid.length)).toEqual({
      state: "recognized",
    });
    expect(pspPbpRecognition(valid.subarray(0, 20), 20)).toEqual({
      state: "refused",
      reason: expect.stringContaining("needs 40 bytes"),
    });
    expect(pspPbpRecognition(Buffer.from("NOTPBP"), 100)).toBeUndefined();
  });

  it("parses header version, all 8 slot offsets/lengths, PARAM.SFO and ELF DATA.PSP", () => {
    const sfo = defaultParamSfoFixture();
    const icon = syntheticIconBytes();
    const elf = minimalPspElfFixture();
    const psar = Buffer.from("PSAR-STUB", "ascii");
    const pbp = buildPspPbpFixture({
      version: 0x0001_0001,
      sections: {
        "PARAM.SFO": sfo,
        "ICON0.PNG": icon,
        "DATA.PSP": elf,
        "DATA.PSAR": psar,
      },
    });

    const header = parsePspPbpHeader(
      pbp.subarray(0, PSP_PBP_HEADER_BYTES),
      pbp.length,
    );
    expect(header.versionRaw).toBe(0x0001_0001);
    expect(header.versionMajor).toBe(1);
    expect(header.versionMinor).toBe(1);
    expect(header.headerGapBytes).toBe(0);
    expect(header.limitations).toEqual([]);

    const container = buildPspPbpContainer(
      header,
      pbp.subarray(
        header.slots[0]!.offset,
        header.slots[0]!.offset + header.slots[0]!.length,
      ),
      pbp.subarray(header.slots[6]!.offset, header.slots[6]!.offset + 4),
    );
    expect(container.limitations).toEqual([]);
    expect(container.metadata).toMatchObject({
      kind: "psp-pbp",
      version_raw: 0x0001_0001,
      version_major: 1,
      version_minor: 1,
      file_bytes: pbp.length,
      header_gap_bytes: 0,
      data_psp_kind: "elf",
      data_psp_encrypted: false,
      data_psp_magic_hex: "7f454c46",
      param_sfo: {
        version_raw: 0x0000_0101,
        version_major: 1,
        version_minor: 1,
        entry_count: 7,
        title: "Synthetic Homebrew Demo",
        disc_id: "UCJS10041",
        category: "MG",
        app_ver: "01.00",
        psp_system_ver: "6.61",
        bootable: 1,
        parental_level: 1,
      },
    });
    expect(container.metadata.slots).toHaveLength(8);
    expect(container.regions.map((region) => region.path)).toEqual([
      "PARAM.SFO",
      "ICON0.PNG",
      "DATA.PSP",
      "DATA.PSAR",
    ]);
    expect(container.regions.every((region) => !region.encrypted)).toBe(true);
  });

  it("retains unknown PBP versions without rejecting them", () => {
    const pbp = buildPspPbpFixture({ version: 0x0002_0005 });
    const header = parsePspPbpHeader(pbp, pbp.length);
    expect(header.versionRaw).toBe(0x0002_0005);
    expect(header.versionMajor).toBe(2);
    expect(header.versionMinor).toBe(5);
  });

  it("reports header gap bytes when offsets[0] > 40", () => {
    const pbp = buildPspPbpFixture({ headerGapBytes: 24 });
    const header = parsePspPbpHeader(pbp, pbp.length);
    expect(header.headerGapBytes).toBe(24);
    expect(header.limitations).toEqual([
      expect.stringContaining("24 unattributed gap bytes"),
    ]);
  });

  it("decodes binary, UTF-8 null-terminated, uint32, and unknown SFO data formats", () => {
    const sfo = buildParamSfoFixture([
      { key: "TITLE", format: "utf8", value: "Test Title" },
      {
        key: "BINARY",
        format: "binary",
        bytes: Buffer.from([0xff, 0x00, 0x80, 0x01]),
      },
      {
        key: "BINARY_TEXT",
        format: "binary",
        bytes: Buffer.from("ABCD", "utf8"),
      },
      { key: "BOOTABLE", format: "uint32", value: 1 },
      {
        key: "CUSTOM_BIN",
        format: "raw",
        dataFormat: 0x0904,
        bytes: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo).not.toBeNull();
    expect(decoded.paramSfo?.entries).toEqual([
      expect.objectContaining({
        key: "TITLE",
        data_format: 0x0204,
        format_kind: "utf8",
        string_value: "Test Title",
        uint32_value: null,
        raw_hex: null,
      }),
      expect.objectContaining({
        key: "BINARY",
        data_format: 0x0004,
        format_kind: "binary",
        string_value: null,
        uint32_value: null,
        raw_hex: "ff008001",
      }),
      expect.objectContaining({
        key: "BINARY_TEXT",
        data_format: 0x0004,
        format_kind: "binary",
        string_value: null,
        uint32_value: null,
        raw_hex: "41424344",
      }),
      expect.objectContaining({
        key: "BOOTABLE",
        data_format: 0x0404,
        format_kind: "uint32",
        string_value: null,
        uint32_value: 1,
        raw_hex: null,
      }),
      expect.objectContaining({
        key: "CUSTOM_BIN",
        data_format: 0x0904,
        format_kind: "unknown",
        string_value: null,
        uint32_value: null,
        raw_hex: "deadbeef",
      }),
    ]);
    expect(decoded.limitations).toEqual([
      expect.stringContaining("unknown data format 0x0904"),
    ]);
  });

  it("preserves a leading U+FEFF in PARAM.SFO keys and values", () => {
    const sfo = buildParamSfoFixture([
      { key: "\uFEFFTITLE", format: "utf8", value: "Prefixed Key" },
      { key: "TITLE", format: "utf8", value: "Real Title" },
      { key: "DISC_ID", format: "utf8", value: "\uFEFFULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.title).toBe("Real Title");
    expect(decoded.paramSfo?.disc_id).toBe("\uFEFFULUS00000");
    expect(decoded.paramSfo?.entries.map((entry) => entry.key)).toEqual([
      "\uFEFFTITLE",
      "TITLE",
      "DISC_ID",
    ]);
    expect(decoded.paramSfo?.entries[0]).toEqual(
      expect.objectContaining({
        string_value: "Prefixed Key",
        raw_hex: null,
      }),
    );
  });

  it("leaves title unknown when PARAM.SFO repeats TITLE with conflicting values", () => {
    const sfo = buildParamSfoFixture([
      { key: "TITLE", format: "utf8", value: "First Title" },
      { key: "TITLE", format: "utf8", value: "Second Title" },
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.title).toBeNull();
    expect(decoded.paramSfo?.disc_id).toBe("ULUS00000");
    expect(
      decoded.paramSfo?.entries.filter((entry) => entry.key === "TITLE"),
    ).toEqual([
      expect.objectContaining({ string_value: "First Title" }),
      expect.objectContaining({ string_value: "Second Title" }),
    ]);
    expect(decoded.limitations).toEqual([
      expect.stringContaining(
        'repeats key "TITLE" in 2 entries with conflicting values',
      ),
    ]);
  });

  it("leaves bootable unknown when PARAM.SFO repeats BOOTABLE with conflicting uint32 values", () => {
    const sfo = buildParamSfoFixture([
      { key: "BOOTABLE", format: "uint32", value: 1 },
      { key: "BOOTABLE", format: "uint32", value: 0 },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.bootable).toBeNull();
    expect(decoded.paramSfo?.entries).toHaveLength(2);
    expect(decoded.limitations).toEqual([
      expect.stringContaining(
        'repeats key "BOOTABLE" in 2 entries with conflicting values',
      ),
    ]);
  });

  it("keeps the value when PARAM.SFO repeats a summary key with identical values", () => {
    const sfo = buildParamSfoFixture([
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.disc_id).toBe("ULUS00000");
    expect(decoded.paramSfo?.entries).toHaveLength(2);
    expect(decoded.limitations).toEqual([]);
  });

  it("counts a decodable summary entry repeated next to an undecodable hex entry as conflicting", () => {
    const sfo = buildParamSfoFixture([
      { key: "TITLE", format: "utf8", value: "Decoded Title" },
      {
        key: "TITLE",
        format: "raw",
        dataFormat: 0x0204,
        bytes: Buffer.from([0xff, 0xfe, 0x00]),
        maxLen: 4,
      },
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.title).toBeNull();
    expect(decoded.paramSfo?.disc_id).toBe("ULUS00000");
    expect(decoded.limitations).toEqual([
      expect.stringContaining("invalid UTF-8"),
      expect.stringContaining(
        'repeats key "TITLE" in 2 entries with conflicting values',
      ),
    ]);
  });

  it("leaves param_sfo null with a limitation on malformed PARAM.SFO without dropping other sections", () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": Buffer.from("BAD-SFO-PAYLOAD-BYTES"),
        "DATA.PSP": minimalPspElfFixture(),
      },
    });
    const header = parsePspPbpHeader(pbp, pbp.length);
    const container = buildPspPbpContainer(
      header,
      pbp.subarray(
        header.slots[0]!.offset,
        header.slots[0]!.offset + header.slots[0]!.length,
      ),
      pbp.subarray(header.slots[6]!.offset, header.slots[6]!.offset + 4),
    );
    expect(container.metadata.param_sfo).toBeNull();
    expect(container.metadata.data_psp_kind).toBe("elf");
    expect(container.regions.map((region) => region.path)).toEqual([
      "PARAM.SFO",
      "DATA.PSP",
    ]);
    expect(container.limitations).toEqual([
      expect.stringContaining("PSF magic"),
    ]);
  });

  it("classifies ~PSP encrypted PRX, empty, and unknown DATA.PSP payloads", () => {
    expect(observeDataPspPrefix(encryptedPrxStubFixture())).toEqual({
      kind: "encrypted-prx",
      encrypted: true,
      magicHex: "7e505350",
      limitations: [expect.stringContaining("~PSP encrypted PRX")],
    });
    expect(observeDataPspPrefix(undefined)).toEqual({
      kind: "empty",
      encrypted: false,
      magicHex: null,
      limitations: [],
    });
    expect(observeDataPspPrefix(Buffer.from([0x12, 0x34, 0x56, 0x78]))).toEqual(
      {
        kind: "unknown",
        encrypted: false,
        magicHex: "12345678",
        limitations: [],
      },
    );
  });

  it("reports a typed truncation when the final PBP slot offset is incomplete", () => {
    const pbp = buildPspPbpFixture();
    const header = pbp.subarray(0, PSP_PBP_HEADER_BYTES - 1);
    const parse = () => parsePspPbpHeader(header, pbp.length);

    expect(parse).toThrowError(ParseFailureError);
    expect(parse).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: PSP_PBP_FORMAT,
          offset: 0,
          field: "header",
          extent: {
            availableBytes: PSP_PBP_HEADER_BYTES - 1,
            requiredBytes: PSP_PBP_HEADER_BYTES,
          },
        }),
      }),
    );
  });

  it("rejects non-monotonic offsets, offsets before 40, and truncated headers", () => {
    const short = Buffer.from([0x00, 0x50, 0x42, 0x50, 0, 0, 1, 0]);
    expect(() => parsePspPbpHeader(short, short.length)).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          field: "header",
        }),
      }),
    );

    const beforeHeader = buildPspPbpFixture();
    beforeHeader.writeUInt32LE(20, 8);
    expect(() =>
      parsePspPbpHeader(beforeHeader, beforeHeader.length),
    ).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "malformed",
          field: "offsets[0]",
        }),
      }),
    );

    const nonMonotonic = buildPspPbpFixture();
    const first = nonMonotonic.readUInt32LE(8);
    nonMonotonic.writeUInt32LE(first + 16, 8);
    nonMonotonic.writeUInt32LE(first + 8, 12);
    expect(() =>
      parsePspPbpHeader(nonMonotonic, nonMonotonic.length),
    ).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "malformed",
          field: "offsets[1]",
        }),
      }),
    );
  });

  it("reports slots extending past EOF as limitations and omits them from regions", () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": defaultParamSfoFixture(),
        "DATA.PSP": minimalPspElfFixture(),
      },
    });
    const truncated = pbp.subarray(0, pbp.length - 16);
    const header = parsePspPbpHeader(truncated, truncated.length);
    const container = buildPspPbpContainer(
      header,
      truncated.subarray(
        header.slots[0]!.offset,
        header.slots[0]!.offset + header.slots[0]!.length,
      ),
      truncated.subarray(header.slots[6]!.offset, header.slots[6]!.offset + 4),
    );
    expect(container.regions.map((region) => region.path)).toEqual([
      "PARAM.SFO",
    ]);
    expect(container.metadata.param_sfo?.title).toBe("Synthetic Homebrew Demo");
    expect(container.limitations.join("\n")).toContain("DATA.PSP");
    expect(container.limitations.join("\n")).toContain("DATA.PSAR");
  });

  it("reports a non-empty DATA.PSP slot with no readable bytes as unknown, not empty", () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "DATA.PSP": minimalPspElfFixture(),
        "DATA.PSAR": Buffer.from("PSAR-STUB", "ascii"),
      },
    });
    const dataPspOffset = parsePspPbpHeader(pbp, pbp.length).slots[6]!.offset;
    const truncated = pbp.subarray(0, dataPspOffset);
    const header = parsePspPbpHeader(truncated, truncated.length);
    expect(header.slots[6]!.length).toBeGreaterThan(0);

    const container = buildPspPbpContainer(header, undefined, undefined);
    expect(container.metadata.data_psp_kind).toBe("unknown");
    expect(container.metadata.data_psp_magic_hex).toBeNull();
    expect(container.limitations).toContainEqual(
      expect.stringContaining("no leading bytes were readable"),
    );
  });

  it("enforces fixed ceilings on PARAM.SFO byte size and entry count", () => {
    expect(() =>
      checkParamSfoByteLimit({
        slot: "PARAM.SFO",
        slotIndex: 0,
        offset: 40,
        length: PSP_PBP_MAX_PARAM_SFO_BYTES + 1,
        inBounds: true,
      }),
    ).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          limit: expect.objectContaining({
            name: PSP_PBP_PARAM_SFO_BYTES_LIMIT,
            maximum: PSP_PBP_MAX_PARAM_SFO_BYTES,
          }),
        }),
      }),
    );

    const tooManyEntries = Buffer.alloc(20);
    tooManyEntries.set([0x00, 0x50, 0x53, 0x46], 0);
    tooManyEntries.writeUInt32LE(0x0000_0101, 4);
    tooManyEntries.writeUInt32LE(20, 8);
    tooManyEntries.writeUInt32LE(20, 12);
    tooManyEntries.writeUInt32LE(PSP_PBP_MAX_PARAM_SFO_ENTRIES + 1, 16);
    // The index table cannot fit, so this is malformed metadata, not a limit.
    expect(parseParamSfo(tooManyEntries)).toEqual({
      paramSfo: null,
      limitations: [
        expect.stringContaining("are inconsistent with 257 entries"),
      ],
    });
    const fittingTooManyEntries = repeatedRangeParamSfoFixture(
      PSP_PBP_MAX_PARAM_SFO_ENTRIES + 1,
      4,
    );
    expect(() => parseParamSfo(fittingTooManyEntries)).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          limit: expect.objectContaining({
            name: PSP_PBP_PARAM_SFO_ENTRIES_LIMIT,
            maximum: PSP_PBP_MAX_PARAM_SFO_ENTRIES,
          }),
        }),
      }),
    );
  });

  it("refuses repeated PARAM.SFO data ranges past the decoded byte allowance before decoding them", () => {
    const repeatedHex = repeatedRangeParamSfoFixture(
      PSP_PBP_MAX_PARAM_SFO_ENTRIES,
      4096,
    );
    expect(repeatedHex.length).toBeLessThan(PSP_PBP_MAX_PARAM_SFO_BYTES);
    expect(() => parseParamSfo(repeatedHex)).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          limit: expect.objectContaining({
            name: PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT,
            maximum: PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
          }),
        }),
      }),
    );

    const repeatedString = repeatedRangeParamSfoFixture(
      PSP_PBP_MAX_PARAM_SFO_ENTRIES,
      8192,
      0x0004,
    );
    expect(() => parseParamSfo(repeatedString)).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          limit: expect.objectContaining({
            name: PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT,
          }),
        }),
      }),
    );
  });

  it("charges only the retained hex when a UTF-8 PARAM.SFO value fails to decode", () => {
    const dataLen = 200 * 1024;
    const sfo = repeatedRangeParamSfoFixture(1, dataLen, 0x0204);
    const dataStart = sfo.length - dataLen;
    sfo.fill(0xff, dataStart, sfo.length - 1);
    sfo[sfo.length - 1] = 0;
    // String attempt plus hex would exceed 512 KiB; the retained hex does not.
    expect(dataLen + 2 * dataLen).toBeGreaterThan(
      PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
    );
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.entries[0]?.string_value).toBeNull();
    expect(decoded.paramSfo?.entries[0]?.raw_hex).toHaveLength(2 * dataLen);
    expect(decoded.limitations).toEqual([
      expect.stringContaining("invalid UTF-8"),
    ]);
  });

  it("reports a 0x0204 SFO value without a NUL in its declared length as malformed", () => {
    const sfo = buildParamSfoFixture([
      {
        key: "TITLE",
        format: "raw",
        dataFormat: 0x0204,
        bytes: Buffer.from("TEST", "utf8"),
        maxLen: 4,
      },
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.title).toBeNull();
    expect(decoded.paramSfo?.disc_id).toBe("ULUS00000");
    expect(decoded.paramSfo?.entries[0]).toEqual(
      expect.objectContaining({
        key: "TITLE",
        format_kind: "utf8",
        data_len: 4,
        data_max_len: 4,
        string_value: null,
        raw_hex: "54455354",
      }),
    );
    expect(decoded.limitations).toEqual([
      expect.stringContaining('"TITLE" is not NUL-terminated'),
    ]);
  });

  it("keeps a 0x0204 SFO value with bytes after its NUL terminator as hex", () => {
    const sfo = buildParamSfoFixture([
      {
        key: "TITLE",
        format: "raw",
        dataFormat: 0x0204,
        bytes: Buffer.from("Demo\0junk\0", "utf8"),
        maxLen: 12,
      },
      { key: "DISC_ID", format: "utf8", value: "ULUS00000" },
    ]);
    const decoded = parseParamSfo(sfo);
    expect(decoded.paramSfo?.title).toBeNull();
    expect(decoded.paramSfo?.disc_id).toBe("ULUS00000");
    expect(decoded.paramSfo?.entries[0]).toEqual(
      expect.objectContaining({
        key: "TITLE",
        format_kind: "utf8",
        string_value: null,
        raw_hex: Buffer.from("Demo\0junk\0", "utf8").toString("hex"),
      }),
    );
    expect(decoded.limitations).toEqual([
      expect.stringContaining(
        '"TITLE" has non-zero bytes after its NUL terminator',
      ),
    ]);
  });

  it("still decodes repeated PARAM.SFO ranges that fit the decoded byte allowance", () => {
    const decoded = parseParamSfo(
      repeatedRangeParamSfoFixture(PSP_PBP_MAX_PARAM_SFO_ENTRIES, 512),
    );
    expect(decoded.paramSfo?.entries).toHaveLength(
      PSP_PBP_MAX_PARAM_SFO_ENTRIES,
    );
    expect(decoded.paramSfo?.entries[0]?.raw_hex).toHaveLength(1024);
    expect(parseParamSfo(defaultParamSfoFixture()).paramSfo).not.toBeNull();
  });

  it("reads only the header, PARAM.SFO and the DATA.PSP magic through its read sequence", async () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": defaultParamSfoFixture(),
        "DATA.PSP": encryptedPrxStubFixture(256),
      },
    });
    const header = parsePspPbpHeader(pbp, pbp.length);
    const reads: Array<readonly [number, number]> = [];
    const container = await readPspPbpContainer(
      pbp.length,
      (offset, length) => {
        reads.push([offset, length]);
        return Promise.resolve(pbp.subarray(offset, offset + length));
      },
    );

    expect(reads).toEqual([
      [0, PSP_PBP_HEADER_BYTES],
      [header.slots[0]!.offset, header.slots[0]!.length],
      [header.slots[6]!.offset, 4],
    ]);
    expect(container.metadata).toMatchObject({
      data_psp_kind: "encrypted-prx",
      data_psp_encrypted: true,
    });
  });

  it("refuses an oversized PARAM.SFO before reading its bytes", async () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": Buffer.alloc(PSP_PBP_MAX_PARAM_SFO_BYTES + 1),
        "DATA.PSP": minimalPspElfFixture(),
      },
    });
    const reads: number[] = [];
    await expect(
      readPspPbpContainer(pbp.length, (offset, length) => {
        reads.push(offset);
        return Promise.resolve(pbp.subarray(offset, offset + length));
      }),
    ).rejects.toMatchObject({
      failure: {
        kind: "limit",
        limit: { name: PSP_PBP_PARAM_SFO_BYTES_LIMIT },
      },
    });
    expect(reads).toEqual([0]);
  });
});

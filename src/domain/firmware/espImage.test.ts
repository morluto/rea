import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";

import { describe, expect, it } from "vitest";
import { ESP_IMAGE_LIMITATIONS } from "./espImageFacts.js";
import { ESP_DESCRIPTOR_LIMITATIONS } from "./espImageStructures.js";

import {
  ESP8266_REFUSAL,
  admitEsp8266ImageHeader,
  createEsp8266ImageDecoder,
  createEspImageDecoder,
  recognizeEspImage,
} from "./espImage.js";
import {
  espSegmentPlacement,
  espChipForId,
  espSegmentLengthLimit,
  espPageSizedMappingAmbiguity,
} from "./espChips.js";
import {
  ESP32C3_APP_SEGMENTS,
  ESP32C3_BOOTLOADER_SEGMENTS,
  ESP8266_SEGMENTS,
  appDescriptor,
  bootloaderDescriptor,
  erasedTo4KiB,
  esp8266Image,
  esp8266ImageOf,
  espChecksum,
  espImage,
  pattern,
  signatureBlock,
  signedEspImage,
} from "../../../tests/fixtures/espImage.js";

const decode = (bytes: Uint8Array, chunkBytes = 7) => {
  const decoder = createEspImageDecoder(bytes.length);
  for (
    let offset = 0;
    offset < bytes.length && !decoder.satisfied;
    offset += chunkBytes
  )
    decoder.write(bytes.subarray(offset, offset + chunkBytes));
  return decoder.finish();
};

const image = (bytes: Uint8Array, chunkBytes?: number) => {
  const decoded = decode(bytes, chunkBytes);
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const classifications = (bytes: Uint8Array) =>
  image(bytes).segments.map(({ metadata }) => metadata.classification);

const APP = espImage({ segments: ESP32C3_APP_SEGMENTS });
const PADDED = erasedTo4KiB(APP);

const sector = (slots: readonly (Buffer | null)[]): Buffer => {
  const bytes = Buffer.alloc(4096, 0xff);
  slots.forEach((slot, index) => slot?.copy(bytes, index * 1216));
  return bytes;
};

describe("ESP image recognition", () => {
  it.each([
    ["an ESP32-C3 app", APP, "esp-image"],
    ["an image cut after its first header", APP.subarray(0, 40), "esp-image"],
    ["a header alone", APP.subarray(0, 24), "esp-image"],
    ["a header cut one byte before its end", APP.subarray(0, 23), "esp-image"],
    [
      "a header cut after both chip ID and possible ESP8266 segment header",
      APP.subarray(0, 16),
      "esp-image",
    ],
    ["an ESP8266 v1 image", esp8266Image(), "esp8266"],
    ["an ESP8266 image led by eboot", esp8266Image(0x4010_f000), "esp8266"],
    ["an ESP8266 v3 image led by IROM", esp8266Image(0x4020_1010), "esp8266"],
  ] as const)("recognizes %s", (_name, bytes, expected) => {
    expect(recognizeEspImage(bytes, bytes.length)).toBe(expected);
  });

  const changed = (offset: number, value: number): Buffer => {
    const bytes = Buffer.from(APP);
    bytes[offset] = value;
    return bytes;
  };

  it.each([
    ["another magic", changed(0, 0xea)],
    ["an image with no segments", espImage({ segments: [] })],
    ["17 segments", changed(1, 17)],
    ["a flash mode outside the enum", changed(2, 6)],
    ["a flash speed outside the enum", changed(3, 0x23)],
    ["a hash_appended byte of 2", changed(23, 2)],
    ["an unaligned first segment length", changed(28, 0x21)],
    ["fewer than four header bytes", APP.subarray(0, 3)],
    ["only the shared flash fields", APP.subarray(0, 4)],
    ["a possibly incomplete ESP8266 segment header", APP.subarray(0, 15)],
    ["an unknown chip in a short header", changed(13, 0xff).subarray(0, 23)],
    ["a short ESP8266 image header", esp8266Image().subarray(0, 8)],
    [
      "an x86 jump stub",
      Buffer.from([0xe9, 0x0d, 0x01, 0xb4, 0x09, ...Buffer.alloc(59)]),
    ],
    [
      "an x86 jump over zeros",
      Buffer.from([0xe9, 0x00, 0x01, ...Buffer.alloc(61)]),
    ],
    ["encrypted flash", pattern(4096, 0x5a)],
    ["nothing", Buffer.alloc(0)],
  ] as const)("does not recognize %s", (_name, bytes) => {
    expect(recognizeEspImage(bytes, bytes.length)).toBeUndefined();
  });
});

describe("ESP image decoding", () => {
  it("decodes identically from any chunking", () => {
    expect(image(APP).metadata.flash_dump).toBeNull();
    const signed = signedEspImage(APP, ["rsa", null, "ecdsa-p384"]);
    const expected = image(signed, signed.length);
    for (const chunkBytes of [1, 3, 16, 4096])
      expect(image(signed, chunkBytes)).toEqual(expected);
  });

  it("reads an image with no segments", () => {
    const decoded = image(espImage({ segments: [] }));
    expect(decoded.metadata).toMatchObject({
      checksum: { offset: 31, stored: 0xef, computed: 0xef, status: "valid" },
      appended_sha256: { offset: 32, status: "valid" },
      image_end: 64,
      descriptor: null,
    });
    expect(decoded.segments).toEqual([]);
    expect(decoded.coverage).toBe("complete");
  });

  it("reads a bootloader descriptor only with zero reserved bytes", () => {
    expect(
      image(espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS })).metadata
        .descriptor,
    ).toEqual({
      kind: "bootloader",
      offset: 32,
      secure_version: 1,
      version: 1,
      idf_ver: "v6.1",
      date_time: "Oct 27 2026 12:34:56",
    });
    const code = bootloaderDescriptor();
    code[1] = 0x41;
    const decoded = image(
      espImage({ segments: [{ address: 0x4038_0000, data: code }] }),
    );
    expect(decoded.metadata.descriptor).toBeNull();
    expect(decoded.limitations).toEqual([
      ESP_DESCRIPTOR_LIMITATIONS.reservedBytesNotZero,
    ]);
  });

  it("keeps invalid descriptor text unknown", () => {
    const descriptor = appDescriptor();
    descriptor[16] = 0xff;
    const decoded = image(
      espImage({ segments: [{ address: 0x3c00_0020, data: descriptor }] }),
    );
    expect(decoded.metadata.descriptor).toMatchObject({
      version: null,
      project_name: "rea_esp_fixture",
    });
    expect(decoded.limitations).toEqual([
      ESP_DESCRIPTOR_LIMITATIONS.fieldNotUtf8("version"),
    ]);
  });
});

describe("ESP image segment classification", () => {
  it("distinguishes overlapping declarations from padding, empty ranges and adjacent bytes", () => {
    const first = { address: 0x3ffb_0200, data: pattern(12, 1) };
    const padding = { address: 0, data: Buffer.alloc(8) };
    const empty = { address: first.address + 4, data: Buffer.alloc(0) };
    const tail = { address: first.address + 8, data: pattern(8, 2) };
    const other = { ...first, address: first.address + 32 };
    const multiple = image(
      espImage({ chipId: 0, segments: [first, other, other, tail] }),
    );
    expect(multiple.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.addressOverlap(0, 3, 0x3ffb_0208),
    ]);
    for (const [left, right] of [
      [first, tail],
      [tail, first],
    ] as const) {
      const segments = [left, padding, empty, padding, right];
      const decoded = image(espImage({ chipId: 0, segments }));
      expect(decoded.limitations).toEqual([
        ESP_IMAGE_LIMITATIONS.addressOverlap(0, 4, 0x3ffb_0208),
      ]);
      expect(decoded.coverage).toBe("complete");
      expect(
        decoded.segments.map(({ metadata }) => metadata.load_addr),
      ).toEqual(segments.map(({ address }) => address));
    }
    expect(
      image(
        espImage({
          chipId: 0,
          segments: [
            first,
            padding,
            empty,
            padding,
            { ...tail, address: first.address + 12 },
          ],
        }),
      ).limitations,
    ).toEqual([]);
  });

  it("classifies by the ESP32 memory map and keeps padding unloaded", () => {
    const bytes = espImage({
      chipId: 0,
      segments: [
        { address: 0x3f40_0020, data: appDescriptor() },
        { address: 0, data: pattern(16, 1) },
        { address: 0x3ffb_0000, data: pattern(16, 2) },
        { address: 0x4008_0000, data: pattern(16, 3) },
        { address: 0x400d_0020, data: pattern(16, 4) },
        { address: 0x5000_0000, data: pattern(16, 5) },
      ],
    });
    expect(image(bytes).metadata.chip).toEqual({
      target: "esp32",
      isa: "xtensa",
      source: "ESP-IDF v6.1",
    });
    expect(classifications(bytes)).toEqual([
      "mapped",
      "not-loaded",
      "loaded",
      "loaded",
      "mapped",
      "loaded",
    ]);
  });

  it("reports unknown chips without guessing a memory map", () => {
    const decoded = image(
      espImage({ chipId: 0x1f, segments: ESP32C3_APP_SEGMENTS }),
    );
    expect(decoded.metadata.chip).toBeNull();
    expect(decoded.metadata.header.chip_id).toBe(0x1f);
    expect(
      new Set(decoded.segments.map(({ metadata }) => metadata.classification)),
    ).toEqual(new Set(["unknown"]));
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.unknownChip(0x1f),
    ]);
  });

  it.each([
    { log2: 16, high: 0x4300_0000, placed: ["mapped", "mapped", "mapped"] },
    { log2: 15, high: 0x4280_0000, placed: ["mapped", "mapped", "unknown"] },
    { log2: 14, high: 0x4240_0000, placed: ["mapped", "unknown", "unknown"] },
    { log2: 13, high: 0x4220_0000, placed: ["unknown", "unknown", "unknown"] },
    { log2: 12, high: undefined, placed: ["unknown", "unknown", "unknown"] },
    { log2: 17, high: undefined, placed: ["unknown", "unknown", "unknown"] },
    { log2: 0, high: undefined, placed: ["unknown", "unknown", "unknown"] },
  ] as const)(
    "places ESP32-C6 segments with the app's declared MMU page size (2^$log2)",
    ({ log2, high, placed }) => {
      const bytes = espImage({
        chipId: 0x0d,
        segments: [
          {
            address: 0x4200_0020,
            data: appDescriptor({ mmuPageSizeLog2: log2 }),
          },
          { address: 0x4220_0000, data: pattern(16, 1) },
          { address: 0x4240_0000, data: pattern(16, 2) },
          { address: 0x4280_0000, data: pattern(16, 3) },
          { address: 0x4300_0000, data: pattern(16, 4) },
        ],
      });
      const chip = espChipForId(0x0d);
      if (chip?.pageSizedMapping === undefined)
        throw new Error("Expected ESP32-C6 page sizes");
      const ambiguity = { low: 0x4220_0000, high: 0x4300_0000 };
      expect(espPageSizedMappingAmbiguity(chip.pageSizedMapping)).toEqual(
        ambiguity,
      );
      expect(
        espSegmentPlacement(chip, 0x4200_0000, 2 ** log2).endExclusive,
      ).toBe(high ?? 0x4200_0000 + 2 ** log2 * 256);
      expect(classifications(bytes)).toEqual(["mapped", ...placed, "loaded"]);
      const kinds: readonly string[] = placed;
      expect(image(bytes).limitations).toEqual([
        ...(kinds.includes("mapped")
          ? [
              ESP_IMAGE_LIMITATIONS.declaredPages(
                "esp32c6",
                2 ** log2,
                ambiguity.low,
              ),
            ]
          : []),
        ...(kinds.includes("unknown")
          ? [
              ESP_IMAGE_LIMITATIONS.unclassifiedPages(
                "esp32c6",
                ambiguity.low,
                ambiguity.high,
              ),
            ]
          : []),
      ]);
    },
  );

  it("derives the ISA from chip_id, not from the series letter", () => {
    expect(espChipForId(0x20)).toMatchObject({
      target: "esp32s31",
      isa: "riscv",
    });
    expect(espChipForId(0x09)).toMatchObject({
      target: "esp32s3",
      isa: "xtensa",
    });
    expect(
      espSegmentPlacement(espChipForId(0x12), 0x4800_0000).classification,
    ).toBe("mapped");
  });
});

describe("ESP image integrity", () => {
  it("reports a checksum mismatch as an integrity fact", () => {
    const computed = espChecksum(ESP32C3_APP_SEGMENTS);
    const stored = computed ^ 0x5a;
    const decoded = image(
      espImage({ segments: ESP32C3_APP_SEGMENTS, checksum: stored }),
    );
    expect(decoded.metadata.checksum).toMatchObject({
      offset: 463,
      stored,
      computed,
      status: "invalid",
    });
    expect(decoded.metadata.appended_sha256.status).toBe("valid");
    expect(decoded.coverage).toBe("complete");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.checksumMismatch(stored, 0x1cf, computed),
    ]);
  });

  it("reports an appended SHA-256 mismatch", () => {
    const bytes = Buffer.from(APP);
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    const decoded = image(bytes);
    expect(decoded.metadata.checksum.status).toBe("valid");
    expect(decoded.metadata.appended_sha256).toMatchObject({
      offset: 464,
      status: "invalid",
      stored: bytes.subarray(464).toString("hex"),
      computed: createHash("sha256")
        .update(bytes.subarray(0, 464))
        .digest("hex"),
    });
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.digestMismatch(0x1d0),
    ]);
  });

  it("marks an image without a digest", () => {
    expect(
      image(espImage({ segments: ESP32C3_APP_SEGMENTS, hashAppended: false }))
        .metadata.appended_sha256,
    ).toEqual({
      offset: null,
      stored: null,
      computed: null,
      status: "not-appended",
    });
  });
});

describe("ESP image framing and segment limits", () => {
  it("keeps the app descriptor's fields when the file ends in its reserved tail", () => {
    const decoded = image(APP.subarray(0, 32 + 200));
    expect(decoded.metadata.descriptor).toMatchObject({
      kind: "app",
      offset: 32,
      observed_length: 200,
      version: "1.2.3",
      mmu_page_size: 16,
      spi_flash_mode: 2,
    });
    expect(decoded.segments[0]?.availableLength).toBe(200);
    expect(decoded.coverage).toBe("unknown");
  });

  it.each([
    [20, { secure_version: 0, version: null, app_elf_sha256: null }],
    [
      176,
      {
        idf_ver: "v6.1",
        app_elf_sha256: "ab".repeat(32),
        min_efuse_blk_rev_full: null,
        max_efuse_blk_rev_full: null,
        mmu_page_size: null,
        spi_flash_mode: null,
      },
    ],
    [
      181,
      { max_efuse_blk_rev_full: 199, mmu_page_size: 16, spi_flash_mode: null },
    ],
  ] as const)(
    "keeps the descriptor fields a file cut at byte %i holds in full",
    (length, fields) => {
      const decoded = image(APP.subarray(0, 32 + length));
      expect(decoded.metadata.descriptor).toMatchObject({
        kind: "app",
        observed_length: length,
        ...fields,
      });
      expect(decoded.limitations).toEqual([
        ESP_IMAGE_LIMITATIONS.truncatedSegment(0, 288, 32, length),
      ]);
    },
  );

  it("keeps a truncated segment as an image with unavailable integrity", () => {
    const decoded = image(APP.subarray(0, 360));
    expect(decoded.metadata).toMatchObject({
      checksum: { offset: null, computed: null, status: "unavailable" },
      appended_sha256: { offset: null, computed: null, status: "unavailable" },
      image_end: null,
    });
    expect(
      decoded.segments.map(({ availableLength }) => availableLength),
    ).toEqual([288, 16, 8]);
    expect(decoded.metadata.header.segment_count).toBe(4);
    expect(decoded.segments[2]).toMatchObject({
      dataOffset: 352,
      availableLength: 8,
      metadata: { index: 2, header_offset: 344, data_len: 32 },
    });
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.truncatedSegment(2, 32, 0x160, 8),
    ]);
  });

  it("reports a file that ends before a declared segment header", () => {
    const decoded = image(APP.subarray(0, 344));
    expect(decoded.segments).toHaveLength(2);
    expect(decoded.metadata).toMatchObject({
      header: { segment_count: 4 },
      checksum: { status: "unavailable" },
      appended_sha256: { status: "unavailable" },
      image_end: null,
    });
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.truncatedSegmentHeaders(4, 2),
    ]);
  });

  it.each([
    ["checksum", 460, "unavailable"],
    ["appended SHA-256", 470, "valid"],
  ] as const)(
    "keeps coverage unknown when the file ends before its %s",
    (_name, end, checksumStatus) => {
      const decoded = image(APP.subarray(0, end));
      expect(decoded.metadata).toMatchObject({
        checksum: { offset: 463, status: checksumStatus },
        appended_sha256: {
          offset: 464,
          stored: null,
          status: "unavailable",
          computed:
            end < 464
              ? null
              : createHash("sha256").update(APP.subarray(0, 464)).digest("hex"),
        },
        image_end: null,
      });
      expect(decoded.limitations).toEqual([
        checksumStatus === "unavailable"
          ? ESP_IMAGE_LIMITATIONS.truncatedBeforeChecksum(463)
          : ESP_IMAGE_LIMITATIONS.truncatedBeforeDigest(464),
      ]);
      expect(decoded.coverage).toBe("unknown");
    },
  );
});

describe("ESP image segment constraints", () => {
  it("reports an unaligned segment length that ESP-IDF rejects", () => {
    const decoded = image(
      espImage({
        segments: [
          { address: 0x3c00_0020, data: appDescriptor() },
          { address: 0x4038_0000, data: pattern(6, 1) },
          { address: 0x3fc8_8000, data: Buffer.alloc(0) },
        ],
      }),
    );
    expect(decoded.metadata.checksum.status).toBe("valid");
    expect(decoded.segments[1]).toMatchObject({
      availableLength: 6,
      metadata: { index: 1, data_len: 6 },
    });
    expect(decoded.segments[2]).toMatchObject({
      availableLength: 0,
      metadata: { index: 2, data_len: 0 },
    });
    expect(decoded.coverage).toBe("complete");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.segmentLengthUnaligned(1, 6),
    ]);
  });

  it.each([
    ["esp32c3", 0x0005, true],
    ["esp32s3", 0x0009, false],
  ] as const)(
    "applies ESP-IDF's 16 MiB segment limit to %s by its cache address width",
    (target, chipId, limited) => {
      const bytes = Buffer.from(
        espImage({
          chipId,
          segments: [{ address: 0x3fc8_8000, data: pattern(16, 1) }],
        }),
      );
      bytes.writeUInt32LE(0x100_0000, 28);
      const decoded = image(bytes);
      const chip = espChipForId(chipId);
      expect(chip?.target).toBe(target);
      if (chip === undefined) throw new Error("Expected a known fixture chip");
      expect(espSegmentLengthLimit(chip)).toBe(
        limited ? 0x100_0000 : undefined,
      );
      expect(decoded.segments[0]).toMatchObject({
        dataOffset: 32,
        availableLength: bytes.length - 32,
        metadata: { data_len: 0x100_0000 },
      });
      expect(decoded.metadata.checksum.status).toBe("unavailable");
      expect(decoded.coverage).toBe("unknown");
      expect(decoded.limitations).toEqual([
        ...(limited
          ? [
              ESP_IMAGE_LIMITATIONS.segmentLengthTooLarge(
                0,
                0x100_0000,
                0x100_0000,
                target,
              ),
            ]
          : []),
        ESP_IMAGE_LIMITATIONS.truncatedSegment(
          0,
          0x100_0000,
          0x20,
          bytes.length - 0x20,
        ),
      ]);
    },
  );
});

describe("ESP image trailing bytes", () => {
  it("describes erased flash that runs past the signature slots", () => {
    const decoded = image(
      Buffer.concat([APP, Buffer.alloc(0x1_0000 - APP.length, 0xff)]),
    );
    expect(decoded.metadata.undescribed_trailing).toEqual([]);
    expect(decoded.coverage).toBe("complete");
  });

  it.each([
    ["inside the padding", Buffer.concat([APP, Buffer.alloc(1000, 0xff)])],
    ["at the sector boundary", PADDED],
  ] as const)(
    "keeps coverage unknown when erased flash ends %s",
    (_name, bytes) => {
      const decoded = image(bytes);
      expect(decoded.metadata.undescribed_trailing).toEqual([]);
      expect(decoded.metadata.image_end).toBe(APP.length);
      expect(decoded.metadata.signature_sector_offset).toBeNull();
      expect(decoded.signatureBlocks).toEqual([]);
      expect(decoded.coverage).toBe("unknown");
      expect(decoded.limitations).not.toHaveLength(0);
    },
  );

  it("reports flash segments that a RAM-only header leaves uncounted", () => {
    const headerOnly = espImage({
      segments: ESP32C3_APP_SEGMENTS.slice(1, 3),
      hashAppended: false,
    });
    const flash = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 16, 0, 0, 0]),
      Buffer.alloc(16),
    ]);
    const decoded = image(Buffer.concat([headerOnly, flash]));
    expect(decoded.metadata).toMatchObject({
      checksum: { status: "valid" },
      appended_sha256: { status: "not-appended" },
      image_end: 96,
      undescribed_trailing: [{ offset: 96, length: 24 }],
    });
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.undescribedTrailing(24, 1, 0x60),
    ]);
  });

  it("starts an undescribed range at the first byte that is not erased", () => {
    const bytes = Buffer.concat([
      PADDED,
      Buffer.alloc(4096, 0xff),
      pattern(64, 1),
    ]);
    expect(image(bytes).metadata.undescribed_trailing).toEqual([
      { offset: 8192, length: 64 },
    ]);
  });

  it("reports disjoint undescribed ranges around a signature sector", () => {
    const padded = Buffer.concat([APP, Buffer.alloc(4096 - APP.length)]);
    const bytes = Buffer.concat([
      padded,
      sector([signatureBlock("rsa", padded)]),
      Buffer.alloc(64, 0x11),
    ]);
    const decoded = image(bytes);
    expect(decoded.signatureBlocks).toHaveLength(1);
    expect(decoded.metadata.undescribed_trailing).toEqual([
      { offset: 496, length: 3600 },
      { offset: 8192, length: 64 },
    ]);
    expect(decoded.coverage).toBe("unknown");
  });
});

describe("Secure Boot v2 signature blocks", () => {
  it("observes blocks without verifying them", () => {
    const signed = signedEspImage(APP, ["rsa", "ecdsa-p256", "ecdsa-p384"]);
    const decoded = image(signed);
    const content = signed.subarray(0, 4096);
    expect(decoded.metadata).toMatchObject({
      signature_sector_offset: 4096,
      undescribed_trailing: [],
    });
    expect(decoded.coverage).toBe("complete");
    expect(decoded.limitations).toEqual([]);
    const block = (
      offset: number,
      facts: Record<string, unknown>,
      keyStart: number,
      keyEnd: number,
    ) => [
      offset,
      {
        kind: "esp-image-signature-block",
        ...facts,
        public_key_sha256: sha256(
          signed.subarray(offset + keyStart, offset + keyEnd),
        ),
        signature_status: "unverified",
      },
    ];
    const sha256Fields = {
      digest_algorithm: "sha256",
      image_digest: sha256(content),
      image_digest_matches: true,
    };
    expect(
      decoded.signatureBlocks.map(({ offset, metadata }) => [offset, metadata]),
    ).toEqual([
      block(
        4096,
        {
          index: 0,
          version: 2,
          scheme: "rsa",
          sha_version: null,
          curve_id: null,
          ...sha256Fields,
        },
        36,
        812,
      ),
      block(
        5312,
        {
          index: 1,
          version: 3,
          scheme: "ecdsa",
          sha_version: 0,
          curve_id: 2,
          ...sha256Fields,
        },
        36,
        101,
      ),
      block(
        6528,
        {
          index: 2,
          version: 3,
          scheme: "ecdsa",
          sha_version: 1,
          curve_id: 3,
          digest_algorithm: "sha384",
          image_digest: createHash("sha384").update(content).digest("hex"),
          image_digest_matches: true,
        },
        52,
        149,
      ),
    ]);
  });

  it("examines every slot, so an erased slot does not hide a later block", () => {
    const decoded = image(signedEspImage(APP, ["rsa", null, "ecdsa-p256"]));
    expect(
      decoded.signatureBlocks.map(({ offset, metadata }) => [
        offset,
        metadata.index,
      ]),
    ).toEqual([
      [4096, 0],
      [6528, 2],
    ]);
    expect(decoded.coverage).toBe("complete");
  });

  it("does not admit a slot whose CRC32 does not match", () => {
    const decoded = image(
      Buffer.concat([
        PADDED,
        sector([
          signatureBlock("rsa", PADDED),
          signatureBlock("rsa", PADDED, { crc: 0 }),
        ]),
      ]),
    );
    expect(
      decoded.signatureBlocks.map(({ metadata }) => metadata.index),
    ).toEqual([0]);
    expect(decoded.metadata.undescribed_trailing).toEqual([
      { offset: 5312, length: 1216 },
    ]);
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).not.toHaveLength(0);
    const stray = image(
      Buffer.concat([PADDED, Buffer.from([0xe7]), pattern(100, 3)]),
    );
    expect(stray.metadata.signature_sector_offset).toBeNull();
    expect(stray.signatureBlocks).toEqual([]);
    expect(stray.coverage).toBe("unknown");
    expect(stray.metadata.undescribed_trailing).toEqual([
      { offset: 4096, length: 101 },
    ]);
    expect(stray.limitations).not.toHaveLength(0);
  });

  it("reports a damaged slot when no slot holds a valid block", () => {
    const decoded = image(
      Buffer.concat([
        PADDED,
        sector([signatureBlock("rsa", PADDED, { crc: 0 })]),
      ]),
    );
    expect(decoded.signatureBlocks).toEqual([]);
    expect(decoded.metadata.undescribed_trailing).toEqual([
      { offset: 4096, length: 4096 },
    ]);
    expect(decoded.limitations).not.toHaveLength(0);
    expect(decoded.coverage).toBe("unknown");
  });
});

describe("Secure Boot v2 block layouts and sector bounds", () => {
  it.each([
    [
      "an unknown ECDSA sha_version",
      { shaVersion: 2 },
      { version: 3, scheme: "ecdsa", sha_version: 2 },
    ],
    [
      "an unknown version",
      { version: 4 },
      { version: 4, scheme: null, sha_version: null },
    ],
  ] as const)("leaves layout facts unknown for %s", (_name, options, known) => {
    const decoded = image(
      Buffer.concat([
        PADDED,
        sector([signatureBlock("ecdsa-p256", PADDED, options)]),
      ]),
    );
    expect(decoded.signatureBlocks[0]?.metadata).toEqual({
      kind: "esp-image-signature-block",
      index: 0,
      ...known,
      curve_id: null,
      digest_algorithm: null,
      image_digest: null,
      image_digest_matches: null,
      public_key_sha256: null,
      signature_status: "unverified",
    });
  });

  it("hashes a P-192 key as espsecure does, with its point zero-padded to 64 bytes", () => {
    const point = Buffer.concat([pattern(48, 7), Buffer.alloc(16)]);
    const block = signatureBlock("ecdsa-p256", PADDED);
    block[36] = 1; // CURVE_ID_P192
    point.copy(block, 37);
    pattern(64, 8).copy(block, 101);
    block.writeUInt32LE(crc32(block.subarray(0, 1196)), 1196);
    const metadata = image(Buffer.concat([PADDED, sector([block])]))
      .signatureBlocks[0]?.metadata;
    expect(metadata).toMatchObject({
      scheme: "ecdsa",
      curve_id: 1,
      public_key_sha256: sha256(Buffer.concat([Buffer.from([1]), point])),
    });
  });

  it("reports a block whose image digest does not match as a limitation", () => {
    const decoded = image(
      Buffer.concat([
        PADDED,
        sector([
          signatureBlock("rsa", PADDED, { imageDigest: Buffer.alloc(32) }),
        ]),
      ]),
    );
    expect(decoded.signatureBlocks[0]?.metadata).toMatchObject({
      image_digest_matches: false,
      signature_status: "unverified",
    });
    expect(decoded.coverage).toBe("complete");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.signatureDigestMismatch(0, 4096),
    ]);
  });

  it("reports a digest that does not match and bytes in the sector slack", () => {
    const slack = sector([
      signatureBlock("rsa", PADDED, { imageDigest: Buffer.alloc(32) }),
    ]);
    slack[3700] = 0;
    const decoded = image(Buffer.concat([PADDED, slack]));
    expect(decoded.signatureBlocks[0]?.metadata.image_digest_matches).toBe(
      false,
    );
    expect(decoded.metadata.undescribed_trailing).toEqual([
      { offset: 4096 + 3700, length: 396 },
    ]);
  });

  it("reports a truncated sector and describes an erased tail after it", () => {
    const signed = signedEspImage(APP, ["rsa"]);
    const cut = image(signed.subarray(0, 4096 + 1300));
    expect(cut.coverage).toBe("unknown");
    expect(cut.signatureBlocks).toHaveLength(1);
    expect(cut.metadata.signature_sector_offset).toBe(4096);
    expect(cut.signatureBlocks[0]?.offset).toBe(4096);
    expect(cut.limitations).not.toHaveLength(0);
    expect(
      image(Buffer.concat([signed, Buffer.alloc(32, 0xff)])).coverage,
    ).toBe("complete");
    expect(
      image(Buffer.concat([signed, Buffer.alloc(32)])).metadata
        .undescribed_trailing,
    ).toEqual([{ offset: 8192, length: 32 }]);
  });
});

describe("ESP image refusals", () => {
  it.each([0x4010_0000, 0x4010_f000, 0x4020_1010])(
    "refuses an ESP8266 image whose first segment loads at %i",
    (address) => {
      expect(decode(esp8266Image(address))).toEqual({
        ok: false,
        error: { kind: "unsupported", message: ESP8266_REFUSAL },
      });
    },
  );

  it("refuses bytes that are not an ESP image header", () => {
    expect(decode(pattern(64, 0x5a))).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });

  it("refuses input that stops before the admitted size", () => {
    expect(image(APP.subarray(0, 100)).coverage).toBe("unknown");
    const decoder = createEspImageDecoder(APP.length);
    decoder.write(APP.subarray(0, 100));
    expect(decoder.finish()).toMatchObject({
      ok: false,
      error: {
        kind: "malformed",
      },
    });
  });
});

const decodeEsp8266 = (bytes: Uint8Array, chunkBytes = 7) => {
  const decoder = createEsp8266ImageDecoder(bytes.length);
  for (
    let offset = 0;
    offset < bytes.length && !decoder.satisfied;
    offset += chunkBytes
  )
    decoder.write(bytes.subarray(offset, offset + chunkBytes));
  return decoder.finish();
};

const esp8266 = (bytes: Uint8Array, chunkBytes?: number) => {
  const decoded = decodeEsp8266(bytes, chunkBytes);
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const ESP8266 = esp8266ImageOf({ segments: ESP8266_SEGMENTS });

it.each([
  ["ESP32", image, espImage({ segments: [], hashAppended: false }), 29],
  ["ESP8266", esp8266, ESP8266, 77],
] as const)(
  "locates nonzero %s padding without changing the checksum",
  (_, read, original, offset) => {
    const clean = read(original);
    expect(clean.coverage).toBe("complete");
    const bytes = Buffer.from(original);
    bytes[offset] = 0x41;
    bytes[offset + 1] = 0xff;
    const decoded = read(bytes, 1);
    expect(decoded).toEqual(read(bytes, bytes.length));
    expect(decoded.metadata).toEqual(clean.metadata);
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).toContain(
      `The first nonzero byte in the padding before the ESP image checksum is at file offset 0x${offset.toString(16)}.`,
    );
  },
);

describe("ESP8266 image decoding", () => {
  it("reports repeated addresses even if both segment payloads are identical", () => {
    const segment = { address: 0x4010_0000, data: pattern(4, 1) };
    const result = esp8266(esp8266ImageOf({ segments: [segment, segment] }));
    expect(result.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.addressOverlap(0, 1, 0x4010_0000),
    ]);
    expect(result.segments.map((s) => s.dataOffset)).toEqual([16, 28]);
  });

  it("reports header, segment, checksum and coverage facts", () => {
    const decoded = esp8266(ESP8266);
    expect(decoded.metadata).toEqual({
      kind: "esp8266-image",
      header: {
        segment_count: 2,
        spi_mode: 0,
        spi_speed: 0,
        spi_size: 2,
        entry_addr: 0x4010_0004,
      },
      checksum: {
        offset: 79,
        stored: espChecksum(ESP8266_SEGMENTS),
        computed: espChecksum(ESP8266_SEGMENTS),
        status: "valid",
      },
      image_end: 80,
      undescribed_trailing: [],
    });
    expect(
      decoded.segments.map(({ dataOffset, availableLength, metadata }) => [
        metadata.index,
        metadata.load_addr,
        metadata.data_len,
        metadata.header_offset,
        dataOffset,
        availableLength,
        metadata.classification,
      ]),
    ).toEqual([
      [0, 0x4010_0000, 32, 8, 16, 32, "unknown"],
      [1, 0x3ffe_8000, 16, 48, 56, 16, "unknown"],
    ]);
    expect(decoded.coverage).toBe("complete");
    expect(decoded.limitations).toEqual([]);
    expect(decoded.signatureBlocks).toEqual([]);
  });

  it("reads bytes that the ESP32-family decoder refuses", () => {
    expect(decode(ESP8266)).toEqual({
      ok: false,
      error: { kind: "unsupported", message: ESP8266_REFUSAL },
    });
  });

  it("decodes identically from any chunking", () => {
    const bytes = Buffer.concat([
      ESP8266,
      Buffer.alloc(9, 0xff),
      pattern(5, 1),
    ]);
    const expected = esp8266(bytes, bytes.length);
    for (const chunkBytes of [1, 3, 16, 4096])
      expect(esp8266(bytes, chunkBytes)).toEqual(expected);
  });

  it("describes erased flash after the checksum and reports other bytes", () => {
    expect(
      esp8266(Buffer.concat([ESP8266, Buffer.alloc(4096, 0xff)])).coverage,
    ).toBe("complete");
    const decoded = esp8266(
      Buffer.concat([
        ESP8266,
        Buffer.alloc(16, 0xff),
        pattern(32, 1),
        Buffer.alloc(16, 0xff),
      ]),
    );
    expect(decoded.metadata.undescribed_trailing).toEqual([
      { offset: 96, length: 48 },
    ]);
    expect(decoded.coverage).toBe("unknown");
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.esp8266UndescribedTrailing(48, 96),
    ]);
  });

  it("stops reading at the first byte after the image that is not erased", () => {
    const bytes = Buffer.concat([
      ESP8266,
      Buffer.alloc(4, 0xff),
      Buffer.alloc(1 << 20),
    ]);
    const decoder = createEsp8266ImageDecoder(bytes.length);
    decoder.write(bytes.subarray(0, 4096));
    expect(decoder.satisfied).toBe(true);
    expect(decoder.finish()).toMatchObject({
      ok: true,
      value: {
        metadata: {
          undescribed_trailing: [{ offset: 84, length: bytes.length - 84 }],
        },
      },
    });
  });
});

describe("ESP8266 image integrity and refusals", () => {
  it("reports a checksum that does not match", () => {
    const computed = espChecksum(ESP8266_SEGMENTS);
    const decoded = esp8266(
      esp8266ImageOf({ segments: ESP8266_SEGMENTS, checksum: computed ^ 1 }),
    );
    expect(decoded.metadata.checksum).toEqual({
      offset: 79,
      stored: computed ^ 1,
      computed,
      status: "invalid",
    });
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.checksumMismatch(computed ^ 1, 79, computed),
    ]);
  });

  it("reports truncation inside a segment and before the checksum", () => {
    const cut = esp8266(ESP8266.subarray(0, 40));
    expect(cut.segments[0]?.availableLength).toBe(24);
    expect(cut.metadata).toMatchObject({
      checksum: { status: "unavailable", computed: null },
      image_end: null,
    });
    expect(cut.coverage).toBe("unknown");
    expect(cut.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.truncatedSegment(0, 32, 16, 24),
    ]);
    const headers = esp8266(ESP8266.subarray(0, 50));
    expect(headers.segments).toHaveLength(1);
    expect(headers.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.truncatedSegmentHeaders(2, 1),
    ]);
    const checksum = esp8266(ESP8266.subarray(0, 78));
    expect(checksum.coverage).toBe("unknown");
    expect(checksum.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.truncatedBeforeChecksum(79),
    ]);
  });

  it("reads an image with no segments", () => {
    const decoded = esp8266(esp8266ImageOf({ segments: [] }));
    expect(decoded.metadata).toMatchObject({
      header: { segment_count: 0 },
      checksum: { offset: 15, stored: 0xef, computed: 0xef, status: "valid" },
      image_end: 16,
    });
    expect(decoded.coverage).toBe("complete");
  });

  it("reports segments esptool warns about or would not write", () => {
    const decoded = esp8266(
      esp8266ImageOf({
        segments: [
          { address: 0x4020_1010, data: pattern(0x1_0004, 1) },
          { address: 0x3ffe_8000, data: pattern(6, 2) },
        ],
      }),
    );
    expect(decoded.limitations).toEqual([
      ESP_IMAGE_LIMITATIONS.esp8266SuspiciousSegment(0, 0x4020_1010, 0x1_0004),
      ESP_IMAGE_LIMITATIONS.esp8266SegmentLengthUnaligned(1, 6),
    ]);
  });

  it("keeps the facts of an ESP32-family image a caller named ESP8266", () => {
    const decoded = esp8266(APP);
    expect(decoded.segments[0]?.metadata).toMatchObject({
      load_addr: 0xee,
      data_len: 5,
    });
    expect(decoded.limitations).toContain(
      ESP_IMAGE_LIMITATIONS.esp8266SuspiciousSegment(0, 0xee, 5),
    );
    expect(decoded.coverage).toBe("unknown");
  });

  it.each([
    [
      "the v2 magic",
      Buffer.from([0xea, ...ESP8266.subarray(1)]),
      "unsupported",
    ],
    ["another magic", pattern(64, 0x5a), "malformed"],
    [
      "17 segments",
      esp8266ImageOf({ segments: [], segmentCount: 17 }),
      "malformed",
    ],
    ["fewer than 8 bytes", ESP8266.subarray(0, 7), "truncated"],
  ] as const)("refuses %s", (_name, bytes, kind) => {
    expect(decodeEsp8266(bytes)).toMatchObject({ ok: false, error: { kind } });
  });

  it("admits the header the resolver and inventory check", () => {
    expect(admitEsp8266ImageHeader(ESP8266, ESP8266.length)).toEqual({
      ok: true,
      value: null,
    });
    expect(admitEsp8266ImageHeader(ESP8266, 7)).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        message: "ESP8266 image header needs 8 bytes; the file holds 7",
        extent: { availableBytes: 7, requiredBytes: 8 },
      },
    });
    expect(admitEsp8266ImageHeader(ESP8266, 0)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    expect(admitEsp8266ImageHeader(pattern(7, 0x5a), 7)).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });
});

describe("ESP8266 segment warnings", () => {
  it.each([
    [0x3ffe_0000, 0x1_0000, false],
    [0x4020_0000, 0x1_0000, false],
    [0x3ffd_fffc, 4, true],
    [0x4020_0004, 4, true],
    [0x4010_0000, 0x1_0004, true],
  ] as const)(
    "warns for a segment at %i of %i bytes: %s",
    (address, length, warned) => {
      const decoded = esp8266(
        esp8266ImageOf({ segments: [{ address, data: pattern(length, 1) }] }),
      );
      expect(decoded.limitations).toEqual(
        warned
          ? [ESP_IMAGE_LIMITATIONS.esp8266SuspiciousSegment(0, address, length)]
          : [],
      );
    },
  );
});

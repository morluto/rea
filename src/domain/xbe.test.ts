import { describe, expect, it } from "vitest";

import { recognizeArtifactFormat } from "./artifactFormatRecognition.js";
import {
  xbeEntryMetadataSchema,
  xbeMetadataSchema,
} from "./formatMetadata/xbeMetadata.js";
import { parseXbe } from "./xbe.js";
import { XBE_FIXTURE_ENTRY, XBE_FIXTURE_TITLE_ID, xbe } from "./xbe.fixture.js";

const parse = (image: Buffer) => parseXbe(image, image.length);

const recognize = (bytes: Buffer) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
  });

describe("XBE header", () => {
  it("reports the image header, certificate, libraries and sections", () => {
    const image = parse(xbe());
    expect(image.limitations).toEqual([]);
    expect(xbeMetadataSchema.parse(image.metadata)).toEqual({
      kind: "xbe",
      file_bytes: 0x1a00,
      base_address: 0x1_0000,
      headers_bytes: 0x1000,
      image_bytes: 0x3000,
      image_header_bytes: 0x178,
      time_date: 0x3f1c_2a77,
      initialization_flags: 5,
      entry_point_encoded: (XBE_FIXTURE_ENTRY ^ 0xa8fc_57ab) >>> 0,
      entry_point_candidates: [
        { build: "retail", address: XBE_FIXTURE_ENTRY, section_index: 0 },
      ],
      kernel_thunk_encoded: (0x1_2000 ^ 0x5b6d_40b6) >>> 0,
      tls_address: 0x1_2100,
      section_count: 2,
      debug_filename: "default.exe",
      certificate: {
        title_id: XBE_FIXTURE_TITLE_ID,
        title_name: "Test Title",
        time_date: 0x3f1c_2a00,
        allowed_media_types: 2,
        game_region: 7,
        regions: ["north-america", "japan", "rest-of-world"],
        game_ratings: 3,
        disk_number: 1,
        version: 0x10,
      },
      library_versions: [
        {
          name: "XAPILIB",
          major: 1,
          minor: 0,
          build: 5849,
          qfe: 1,
          approved: 2,
          debug: false,
        },
        {
          name: "D3D8",
          major: 1,
          minor: 0,
          build: 5849,
          qfe: 0,
          approved: 1,
          debug: true,
        },
      ],
    });
    expect(image.entries).toEqual([
      {
        path: "header.bin",
        offset: 0,
        length: 0x1000,
        metadata: {
          kind: "xbe-entry",
          role: "header",
          section_index: null,
          name: null,
          virtual_address: null,
          virtual_size: null,
          raw_size: null,
          flags: null,
        },
      },
      {
        path: "section-0.bin",
        offset: 0x1000,
        length: 0x800,
        metadata: {
          kind: "xbe-entry",
          role: "section",
          section_index: 0,
          name: ".text",
          virtual_address: 0x1_1000,
          virtual_size: 0x900,
          raw_size: 0x800,
          flags: {
            writable: false,
            preload: true,
            executable: true,
            inserted_file: false,
            head_page_read_only: false,
            tail_page_read_only: false,
          },
        },
      },
      {
        path: "section-1.bin",
        offset: 0x1800,
        length: 0x200,
        metadata: {
          kind: "xbe-entry",
          role: "section",
          section_index: 1,
          name: ".data",
          virtual_address: 0x1_2000,
          virtual_size: 0x400,
          raw_size: 0x200,
          flags: {
            writable: true,
            preload: true,
            executable: false,
            inserted_file: false,
            head_page_read_only: false,
            tail_page_read_only: false,
          },
        },
      },
    ]);
  });

  it("does not report certificate key bytes", () => {
    expect(JSON.stringify(parse(xbe()).metadata)).not.toContain(
      String(0xcccc_cccc),
    );
  });

  it("names the debug entry key when only it lands in a section", () => {
    expect(
      parse(xbe({ entryKey: 0x9485_9d4b })).metadata.entry_point_candidates,
    ).toEqual([
      { build: "debug", address: XBE_FIXTURE_ENTRY, section_index: 0 },
    ]);
  });

  it("lists every section that contains the entry point", () => {
    expect(
      parse(xbe({ dataAddress: 0x1_1000 })).metadata.entry_point_candidates,
    ).toEqual([
      { build: "retail", address: XBE_FIXTURE_ENTRY, section_index: 0 },
      { build: "retail", address: XBE_FIXTURE_ENTRY, section_index: 1 },
    ]);
  });

  it("clips a section cut short by the end of the file", () => {
    const image = parse(xbe({ fileBytes: 0x1900 }));
    expect(image.entries.map((entry) => [entry.path, entry.length])).toEqual([
      ["header.bin", 0x1000],
      ["section-0.bin", 0x800],
      ["section-1.bin", 0x100],
    ]);
    expect(image.limitations).toEqual([
      "Section 1 declares 512 raw bytes from offset 0x1800; the file ends at offset 0x1900, so section-1.bin holds 256 bytes.",
    ]);
  });

  it.each([
    ["without raw bytes", { dataRawBytes: 0 }, 0, []],
    [
      "whose raw bytes are all missing",
      { fileBytes: 0x1800 },
      0x200,
      [
        "Section 1 declares 512 raw bytes from offset 0x1800; the file ends at offset 0x1800, so section-1.bin holds 0 bytes.",
      ],
    ],
  ] as const)(
    "keeps the facts of a section %s",
    (_, options, rawSize, limitations) => {
      const image = parse(xbe(options));
      expect(image.entries[2]).toMatchObject({
        path: "section-1.bin",
        length: 0,
        metadata: {
          name: ".data",
          virtual_address: 0x1_2000,
          virtual_size: 0x400,
          raw_size: rawSize,
          flags: { writable: true },
        },
      });
      expect(image.limitations).toEqual(limitations);
    },
  );

  it.each([
    [
      "outside the headers",
      { debugFilenameAddress: 0x2_0000 },
      "The debug file name at 0x20000 does not lie inside the loaded header bytes.",
    ],
    [
      "without a NUL",
      { headersBytes: 0x505 },
      "The debug file name at 0x10500 has no NUL before the loaded header bytes end.",
    ],
  ] as const)(
    "reports a debug file name %s as unread",
    (_, options, limitation) => {
      const image = parse(xbe(options));
      expect(image.metadata.debug_filename).toBeNull();
      expect(image.limitations).toEqual([limitation]);
    },
  );

  it("keeps an absent debug file name distinct from an unread one", () => {
    const image = parse(xbe({ debugFilenameAddress: 0 }));
    expect(image.metadata.debug_filename).toBeNull();
    expect(image.limitations).toEqual([]);
  });

  it("keeps the stored bytes of names outside printable ASCII", () => {
    const names = (first: number) => {
      const bytes = xbe();
      for (const at of [0x400, 0x480, 0x500]) bytes[at] = first;
      const { metadata, entries, limitations } = parse(bytes);
      expect(limitations).toEqual([]);
      const { debug_filename, debug_filename_hex, library_versions } =
        xbeMetadataSchema.parse(metadata);
      const section = xbeEntryMetadataSchema.parse(entries[1]?.metadata);
      return [
        [section.name, section.name_hex],
        [library_versions[0]?.name, library_versions[0]?.name_hex],
        [debug_filename, debug_filename_hex],
      ];
    };
    expect(names(0xe9)).toEqual([
      ["?text", "e974657874"],
      ["?APILIB", "e94150494c4942"],
      ["?efault.exe", "e9656661756c742e657865"],
    ]);
    expect(names(0x3f)).toEqual([
      ["?text", undefined],
      ["?APILIB", undefined],
      ["?efault.exe", undefined],
    ]);
  });

  it("stops reading names that together exceed the headers holding them", () => {
    const image = xbe({ sectionCount: 20 });
    image.writeUInt32LE(0x1_0600, 0x120);
    for (let index = 0; index < 20; index++)
      image.writeUInt32LE(0x1_0b00, 0x600 + index * 0x38 + 0x14);
    image.fill("A", 0xb00, 0xf00);
    const { entries, limitations, metadata } = parse(image);
    const names = entries.slice(1).map((entry) => entry.metadata.name);
    expect(names).toHaveLength(20);
    expect(names.slice(0, 4)).toEqual(Array(4).fill("A".repeat(0x400)));
    expect(names.slice(4)).toEqual(Array(16).fill(null));
    expect(metadata.debug_filename).toBeNull();
    expect(limitations).toEqual([
      "The section and debug file names overlap and together exceed the 4096 loaded header bytes; the section 4 name and later names are not read.",
    ]);
  });

  it.each([0, 0x20, 0xaf])(
    "reads no certificate field when it declares %i bytes",
    (certificateBytes) => {
      const image = parse(xbe({ certificateBytes }));
      expect(image.metadata.certificate).toBeNull();
      expect(image.entries).toHaveLength(3);
      expect(image.limitations).toEqual([
        expect.stringContaining(
          `declares 0x${certificateBytes.toString(16)} bytes, fewer than the 0xb0`,
        ),
      ]);
    },
  );

  it("reads a certificate that holds exactly its reported fields", () => {
    const image = parse(xbe({ certificateBytes: 0xb0 }));
    expect(image.metadata.certificate).toMatchObject({ version: 0x10 });
    expect(image.limitations).toEqual([]);
  });

  it("keeps sections when the certificate lies outside the headers", () => {
    const image = parse(xbe({ certificateAddress: 0x2_0000 }));
    expect(image.metadata.certificate).toBeNull();
    expect(image.limitations).toEqual([
      "The certificate at 0x20000 does not lie inside the loaded header bytes.",
    ]);
    expect(image.entries).toHaveLength(3);
  });

  it("keeps a title name that is not UTF-16LE as null", () => {
    const image = parse(
      xbe({ titleName: Buffer.from([0x00, 0xd8, 0x41, 0x00]) }),
    );
    expect(image.metadata.certificate?.title_name).toBeNull();
    expect(image.limitations).toEqual([
      "The certificate title name is not well-formed UTF-16LE.",
    ]);
  });

  it("refuses section headers that run past the headers", () => {
    expect(() => parse(xbe({ sectionCount: 0x100 }))).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "malformed",
          field: "section-headers",
        }),
      }),
    );
  });

  it("reports headers the file ends inside as truncated", () => {
    expect(() => parse(xbe({ fileBytes: 0x300 }))).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          field: "section-headers",
        }),
      }),
    );
  });

  it("refuses a headers size smaller than the image header", () => {
    expect(() => parse(xbe({ headersBytes: 0x100 }))).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "malformed",
          field: "headers-size",
        }),
      }),
    );
  });

  it("refuses an image header cut short with the offset where the file ends", () => {
    const image = xbe().subarray(0, 0x100);
    expect(() => parse(image)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: "xbe",
          offset: 0x100,
        }),
      }),
    );
    expect(recognize(image)).toMatchObject({
      state: "refused",
      format: "xbe",
      reason: expect.stringContaining("file ends at offset 0x100"),
    });
  });

  it("recognizes the magic and nothing without it", () => {
    expect(recognize(xbe())).toMatchObject({
      state: "recognized",
      format: "xbe",
    });
    const other = xbe();
    other.write("XBEX", 0, "latin1");
    expect(recognize(other)).toBeUndefined();
  });
});

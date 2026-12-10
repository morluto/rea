import { describe, expect, it } from "vitest";
import {
  NSIS_INSTALLER_LIMITATIONS,
  nsisInstallerSchema,
  type NsisInstaller,
} from "../../domain/native/nsisInstaller.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { peOverlayImage } from "./PeOverlay.fixture.js";
import {
  BZIP2_STREAM,
  DEFLATE_STREAM,
  LZMA_STREAM,
  nsisCompressedBlock,
  nsisInstallerImage,
  nsisStoredBlock,
} from "./NsisInstaller.fixture.js";
import { parseNsisInstaller } from "./NsisInstallerParser.js";

const artifactFor = (bytes: Buffer): NsisInstaller["artifact"] => ({
  path: "/artifacts/setup.exe",
  sha256: "ab".repeat(32),
  bytes: bytes.length,
});
const parse = (bytes: Buffer): NsisInstaller =>
  parseNsisInstaller(bytes, artifactFor(bytes));

const failure = (bytes: Buffer) => {
  try {
    parse(bytes);
  } catch (cause) {
    expect(cause).toBeInstanceOf(ParseFailureError);
    if (cause instanceof ParseFailureError) return cause.failure;
  }
  throw new Error("Expected a parse failure");
};

describe("parseNsisInstaller", () => {
  it("reports the first header and a stored non-solid header block", () => {
    const bytes = nsisInstallerImage({ flags: 0x2 });
    const report = parse(bytes);
    expect(nsisInstallerSchema.parse(report)).toEqual(report);
    expect(report).toMatchObject({
      format: "pe32",
      image_end: 0x400,
      first_header_offset: 0x400,
      silent: true,
      uninstaller: false,
      no_crc: false,
      header_length: 300,
      data_end: bytes.length,
      crc_offset: bytes.length - 4,
      trailing_bytes: 0,
      header_block: {
        layout: "non_solid",
        compressed: false,
        size: 16,
        compression: "none",
      },
      limitations: [...NSIS_INSTALLER_LIMITATIONS],
    });
  });

  it("finds the header at the next 512-byte boundary after the image", () => {
    const report = parse(nsisInstallerImage({ padding: 512 }));
    expect(report.first_header_offset).toBe(0x600);
  });

  it("reads flags, a PE32+ image, and bytes after the data", () => {
    const bytes = nsisInstallerImage({ plus: true, flags: 0x1 | 0x8 | 0x10 });
    const withTail = Buffer.concat([bytes, Buffer.alloc(7)]);
    expect(parse(withTail)).toMatchObject({
      format: "pe32-plus",
      uninstaller: true,
      force_crc: true,
      unknown_flags: 0x10,
      trailing_bytes: 7,
    });
  });

  it("omits the CRC when the no-CRC flag is set", () => {
    expect(parse(nsisInstallerImage({ noCrc: true }))).toMatchObject({
      no_crc: true,
      crc_offset: null,
    });
  });

  it.each([
    ["lzma", LZMA_STREAM],
    ["bzip2", BZIP2_STREAM],
    ["deflate", DEFLATE_STREAM],
  ] as const)("classifies a non-solid %s header block", (name, stream) => {
    const report = parse(
      nsisInstallerImage({ stream: nsisCompressedBlock(stream) }),
    );
    expect(report.header_block).toEqual({
      layout: "non_solid",
      compressed: true,
      size: stream.length,
      compression: name,
    });
  });

  it.each([
    ["lzma", LZMA_STREAM],
    ["bzip2", BZIP2_STREAM],
  ] as const)(
    "classifies a solid %s stream before reading a size word",
    (name, stream) => {
      const report = parse(nsisInstallerImage({ stream }));
      expect(report.header_block).toEqual({
        layout: "solid",
        compression: name,
      });
    },
  );

  it("classifies a stream with no size word as solid deflate", () => {
    const stream = Buffer.concat([DEFLATE_STREAM, Buffer.alloc(8)]);
    expect(parse(nsisInstallerImage({ stream })).header_block).toEqual({
      layout: "solid",
      compression: "deflate",
    });
  });

  it("frames a stored 1,841-byte block whose size word looks like bzip2", () => {
    const stream = nsisStoredBlock(Buffer.alloc(1841, 3));
    expect(stream.subarray(0, 4).equals(Buffer.from([0x31, 0x07, 0, 0]))).toBe(
      true,
    );
    const report = parse(nsisInstallerImage({ stream, headerLength: 1841 }));
    expect(report.header_block).toEqual({
      layout: "non_solid",
      compressed: false,
      size: 1841,
      compression: "none",
    });
  });

  it("frames a compressed 1,841-byte block whose size word looks like bzip2", () => {
    const stream = nsisCompressedBlock(
      Buffer.concat([
        DEFLATE_STREAM,
        Buffer.alloc(1841 - DEFLATE_STREAM.length),
      ]),
    );
    expect(
      stream.subarray(0, 4).equals(Buffer.from([0x31, 0x07, 0, 0x80])),
    ).toBe(true);
    expect(parse(nsisInstallerImage({ stream })).header_block).toEqual({
      layout: "non_solid",
      compressed: true,
      size: 1841,
      compression: "deflate",
    });
  });

  it("frames a compressed block holding bzip2 behind a bzip2-looking size word", () => {
    const body = Buffer.concat([
      BZIP2_STREAM,
      Buffer.alloc(1841 - BZIP2_STREAM.length),
    ]);
    expect(
      parse(nsisInstallerImage({ stream: nsisCompressedBlock(body) }))
        .header_block,
    ).toEqual({
      layout: "non_solid",
      compressed: true,
      size: 1841,
      compression: "bzip2",
    });
  });

  it("keeps a solid LZMA stream whose dictionary bits look like a size word", () => {
    const stream = Buffer.concat([LZMA_STREAM, Buffer.alloc(200)]);
    expect(parse(nsisInstallerImage({ stream })).header_block).toEqual({
      layout: "solid",
      compression: "lzma",
    });
  });

  it("reports the highest unknown flag bit as an unsigned value", () => {
    const report = parse(nsisInstallerImage({ flags: 0x80000000 }));
    expect(nsisInstallerSchema.parse(report).unknown_flags).toBe(0x80000000);
  });

  it("does not read a stored block's size word as a compressed one", () => {
    const stream = nsisStoredBlock(Buffer.alloc(40, 9));
    expect(parse(nsisInstallerImage({ stream })).header_block).toMatchObject({
      compressed: false,
      size: 40,
    });
  });
});

describe("parseNsisInstaller failures", () => {
  it("rejects an image with no overlay as unrecognized", () => {
    expect(failure(peOverlayImage())).toMatchObject({
      kind: "unrecognized",
      format: "nsis-installer",
      detail: "The PE image has no overlay",
    });
  });

  it("rejects an overlay without the signature as unrecognized", () => {
    expect(
      failure(peOverlayImage({ trailing: Buffer.alloc(64, 7) })),
    ).toMatchObject({
      kind: "unrecognized",
      detail: "No NSIS first header follows the PE image",
    });
  });

  it("ignores a header that is not on a 512-byte boundary", () => {
    expect(failure(nsisInstallerImage({ padding: 16 })).kind).toBe(
      "unrecognized",
    );
  });

  it("reports data that runs past the file as truncated", () => {
    const bytes = nsisInstallerImage({ dataLength: 0x10000 });
    expect(failure(bytes)).toMatchObject({
      kind: "truncated",
      field: "length_of_all_following_data",
      extent: { availableBytes: bytes.length - 0x400, requiredBytes: 0x10000 },
    });
  });

  it("reports a data length too small for its own structure as malformed", () => {
    expect(failure(nsisInstallerImage({ dataLength: 20 }))).toMatchObject({
      kind: "malformed",
      field: "length_of_all_following_data",
    });
  });

  it("reports a zero header length as malformed", () => {
    expect(failure(nsisInstallerImage({ headerLength: 0 }))).toMatchObject({
      kind: "malformed",
      field: "length_of_header",
    });
  });
});

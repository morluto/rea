import { BinaryReader } from "./binaryContainer.js";
import type { XnbMetadata } from "./formatMetadata/xnbMetadata.js";
import { hexLiteral as hex } from "./hexLiteral.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const XNB_FORMAT = "xnb";
export const XNB_HEADER_BYTES = 10;
export const XNB_COMPRESSED_HEADER_BYTES = 14;

const FLAG_HI_DEF = 0x01;
const FLAG_LZ4 = 0x40;
const FLAG_LZX = 0x80;
const PLATFORM = /^[A-Za-z0-9]$/u;

export const hasXnbHeader = (prefix: Uint8Array): boolean => {
  if (prefix.length < 6) return false;
  const version = prefix[4] ?? 0;
  return (
    Buffer.from(prefix.subarray(0, 3)).toString("latin1") === "XNB" &&
    PLATFORM.test(String.fromCharCode(prefix[3] ?? 0)) &&
    (version === 4 || version === 5)
  );
};

export interface XnbHeader {
  readonly headerBytes: number;
  readonly facts: Pick<
    XnbMetadata,
    | "declared_file_bytes"
    | "platform"
    | "format_version"
    | "flags"
    | "hi_def"
    | "compression"
    | "decompressed_bytes"
  >;
}

export const parseXnbHeader = (
  prefix: Uint8Array,
  fileSize: number,
): XnbHeader => {
  if (!hasXnbHeader(prefix))
    throw malformedInput(
      XNB_FORMAT,
      "The file does not start with an XNB signature, platform and version 4 or 5.",
      { offset: 0, field: "signature" },
    );
  const flags = prefix[5] ?? 0;
  const compression =
    (flags & FLAG_LZX) !== 0
      ? "lzx"
      : (flags & FLAG_LZ4) !== 0
        ? "lz4"
        : "none";
  const headerBytes =
    compression === "none" ? XNB_HEADER_BYTES : XNB_COMPRESSED_HEADER_BYTES;
  if (prefix.length < headerBytes)
    throw truncatedInput(
      XNB_FORMAT,
      `The XNB header ends at ${hex(headerBytes)}; the file ends at offset ${hex(fileSize)}.`,
      {
        offset: fileSize,
        field: "header",
        extent: { availableBytes: fileSize, requiredBytes: headerBytes },
      },
    );
  const reader = BinaryReader.fromView(prefix, true, XNB_FORMAT);
  return {
    headerBytes,
    facts: {
      declared_file_bytes: reader.u32(6),
      platform: String.fromCharCode(prefix[3] ?? 0),
      format_version: prefix[4] ?? 0,
      flags,
      hi_def: (flags & FLAG_HI_DEF) !== 0,
      compression,
      decompressed_bytes: compression === "none" ? null : reader.u32(10),
    },
  };
};

export interface XnbManifest {
  readonly typeReaders: NonNullable<XnbMetadata["type_readers"]>;
  readonly sharedResourceCount: number;
}

export const parseXnbManifest = (
  bytes: Uint8Array,
): XnbManifest | { readonly problem: string } => {
  const reader = BinaryReader.fromView(bytes, true, XNB_FORMAT);
  let cursor = 0;
  const encoded = (): number | undefined => {
    let value = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = bytes[cursor];
      if (byte === undefined) return undefined;
      cursor += 1;
      value += (byte & 0x7f) * 2 ** (index * 7);
      if ((byte & 0x80) === 0) return value <= 0xffff_ffff ? value : undefined;
    }
    return undefined;
  };
  const cut = {
    problem: `ends or is malformed at payload offset ${hex(bytes.length)} or earlier`,
  };
  const count = encoded();
  if (count === undefined) return cut;
  const typeReaders: { name: string; version: number }[] = [];
  for (let index = 0; index < count; index += 1) {
    const length = encoded();
    if (length === undefined || length + 4 > bytes.length - cursor) return cut;
    const name = decodeUtf8PreservingBomOrNull(
      bytes.subarray(cursor, cursor + length),
    );
    if (name === null)
      return {
        problem: `has a name at payload offset ${hex(cursor)} that is not UTF-8`,
      };
    cursor += length;
    typeReaders.push({ name, version: reader.u32(cursor) | 0 });
    cursor += 4;
  }
  const sharedResourceCount = encoded();
  return sharedResourceCount === undefined
    ? cut
    : { typeReaders, sharedResourceCount };
};

import { BinaryReader } from "./binaryContainer.js";
import type { XnbMetadata } from "./formatMetadata/xnbMetadata.js";
import { hexLiteral as hex } from "./hexLiteral.js";
import { readInt7 } from "./managed/dotnetResources.js";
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

export const xnbDeclaresFileSize = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix.length >= XNB_HEADER_BYTES &&
  BinaryReader.fromView(prefix, true, XNB_FORMAT).u32(6) === fileSize;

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

export interface XnbManifestProblem {
  readonly kind: "truncated" | "malformed";
  readonly detail: string;
}

export interface XnbManifest {
  readonly typeReaderCount: number | null;
  readonly typeReaders: XnbMetadata["type_readers"];
  readonly sharedResourceCount: number | null;
  readonly problem: XnbManifestProblem | null;
}

export const parseXnbManifest = (bytes: Uint8Array): XnbManifest => {
  const reader = BinaryReader.fromView(bytes, true, XNB_FORMAT);
  let cursor = 0;
  const problem = (
    kind: XnbManifestProblem["kind"],
    field: string,
    reason: string,
  ): XnbManifestProblem => ({
    kind,
    detail: `The ${field} at payload offset ${hex(cursor)} ${reason}.`,
  });
  const count = (field: string): number | XnbManifestProblem => {
    const decoded = readInt7(bytes, cursor);
    if (!decoded.ok)
      return problem(
        decoded.error,
        field,
        decoded.error === "truncated"
          ? "runs past the bytes read"
          : "is not a 7-bit encoded Int32",
      );
    const { value, size } = decoded.value;
    if (value < 0)
      return problem("malformed", field, `is negative (${String(value)})`);
    cursor += size;
    return value;
  };
  const typeReaderCount = count("type reader count");
  if (typeof typeReaderCount !== "number")
    return {
      typeReaderCount: null,
      typeReaders: null,
      sharedResourceCount: null,
      problem: typeReaderCount,
    };
  const typeReaders: { name: string; version: number }[] = [];
  const stoppedBy = (cause: XnbManifestProblem): XnbManifest => ({
    typeReaderCount,
    typeReaders,
    sharedResourceCount: null,
    problem: cause,
  });
  for (let index = 0; index < typeReaderCount; index += 1) {
    const field = `type reader ${String(index)}`;
    const length = count(`${field} name length`);
    if (typeof length !== "number") return stoppedBy(length);
    if (length + 4 > bytes.length - cursor)
      return stoppedBy(problem("truncated", field, "runs past the bytes read"));
    const name = decodeUtf8PreservingBomOrNull(
      bytes.subarray(cursor, cursor + length),
    );
    if (name === null)
      return stoppedBy(problem("malformed", `${field} name`, "is not UTF-8"));
    cursor += length;
    typeReaders.push({ name, version: reader.u32(cursor) | 0 });
    cursor += 4;
  }
  const sharedResourceCount = count("shared resource count");
  return typeof sharedResourceCount === "number"
    ? { typeReaderCount, typeReaders, sharedResourceCount, problem: null }
    : stoppedBy(sharedResourceCount);
};

import { decodeLimit, type ParseFailureError } from "./parseFailure.js";

export const XAR_MAGIC = 0x78_61_72_21;
export const XAR_MAGIC_TEXT = "xar!";
export const XAR_HEADER_MIN_BYTES = 28;
export const XAR_MAGIC_BYTES = Buffer.from(XAR_MAGIC_TEXT, "latin1");

export const hasTruncatedXarMagicPrefix = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix.length === fileSize &&
  prefix.length > 0 &&
  prefix.length < XAR_MAGIC_BYTES.length &&
  XAR_MAGIC_BYTES.subarray(0, prefix.length).equals(prefix);
export const XAR_HEADER_MAX_BYTES = 256;
export const XAR_VERSION = 1;

export const MACOS_PKG_MAX_TOC_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MACOS_PKG_MAX_TOC_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MACOS_PKG_MAX_TOC_FILES = 4096;
export const MACOS_PKG_MAX_TOC_PATH_BYTES = 4 * 1024 * 1024;
export const MACOS_PKG_MAX_TOC_XML_NODES = MACOS_PKG_MAX_TOC_FILES * 256;
export const MACOS_PKG_MAX_CPIO_MEMBERS = 4096;
export const MACOS_PKG_MAX_CPIO_NAME_BYTES = 4096;
export const MACOS_PKG_MAX_CPIO_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MACOS_PKG_CPIO_BYTES_PER_MEMBER = 16 * 1024;
export const MACOS_PKG_CPIO_BYTES_PER_PATH_BYTE = 16;

const normalizedExpandedBytes = (value: number | undefined) =>
  value === undefined ? undefined : Math.max(0, Math.floor(value));

export interface MacosPkgCpioBudget {
  readonly maxArchiveBytes: number;
  readonly maxMembers: number;
  readonly maxPathBytes: number;
  readonly callerControlled: boolean;
}

export const macosPkgCpioBudget = (
  expandedBytes: number | undefined,
): MacosPkgCpioBudget => {
  const callerBytes = normalizedExpandedBytes(expandedBytes);
  const scaledMembers = Math.floor(
    (callerBytes ?? 0) / MACOS_PKG_CPIO_BYTES_PER_MEMBER,
  );
  const scaledPathBytes = Math.floor(
    (callerBytes ?? 0) / MACOS_PKG_CPIO_BYTES_PER_PATH_BYTE,
  );
  return {
    maxArchiveBytes: callerBytes ?? MACOS_PKG_MAX_CPIO_ARCHIVE_BYTES,
    maxMembers: Math.max(MACOS_PKG_MAX_CPIO_MEMBERS, scaledMembers),
    maxPathBytes: Math.max(MACOS_PKG_MAX_TOC_PATH_BYTES, scaledPathBytes),
    callerControlled: callerBytes !== undefined,
  };
};
export const MACOS_PKG_MAX_METADATA_XML_BYTES = 1 * 1024 * 1024;
export const MACOS_PKG_MAX_TOTAL_METADATA_XML_BYTES = 4 * 1024 * 1024;
export const MACOS_PKG_MAX_METADATA_RECORDS = 4096;
export const MACOS_PKG_METADATA_BYTES_PER_RECORD = 1024;
export const MACOS_PKG_METADATA_XML_NODES_PER_RECORD = 16;
export const MACOS_PKG_MAX_METADATA_XML_NODES =
  MACOS_PKG_MAX_METADATA_RECORDS * MACOS_PKG_METADATA_XML_NODES_PER_RECORD;

export interface MacosPkgMetadataBudget {
  readonly totalBytes: number;
  readonly perDocumentBytes: number;
  readonly maxRecords: number;
  readonly maxXmlNodes: number;
  readonly callerControlled: boolean;
}

export const macosPkgMetadataBudget = (
  expandedBytes: number | undefined,
): MacosPkgMetadataBudget => {
  const callerBytes = normalizedExpandedBytes(expandedBytes);
  const scaledRecords = Math.floor(
    (callerBytes ?? 0) / MACOS_PKG_METADATA_BYTES_PER_RECORD,
  );
  const maxRecords = Math.max(MACOS_PKG_MAX_METADATA_RECORDS, scaledRecords);
  const maxXmlNodes = Math.min(
    Number.MAX_SAFE_INTEGER,
    maxRecords * MACOS_PKG_METADATA_XML_NODES_PER_RECORD,
  );
  return {
    totalBytes: callerBytes ?? MACOS_PKG_MAX_TOTAL_METADATA_XML_BYTES,
    perDocumentBytes: callerBytes ?? MACOS_PKG_MAX_METADATA_XML_BYTES,
    maxRecords,
    maxXmlNodes,
    callerControlled: callerBytes !== undefined,
  };
};
export const MACOS_PKG_MAX_SYMLINK_TARGET_BYTES = 4096;
export const MACOS_PKG_FORMAT = "macos-pkg";

export const XAR_CHECKSUM_ALGORITHMS: Readonly<Record<number, string>> = {
  0: "none",
  1: "sha1",
  2: "md5",
  3: "sha256",
  4: "sha512",
};

export type MacosPkgParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

export interface XarHeader {
  readonly magic: typeof XAR_MAGIC;
  readonly headerSize: number;
  readonly version: number;
  readonly tocCompressedLength: number;
  readonly tocUncompressedLength: number;
  readonly checksumAlgorithmId: number;
  readonly checksumAlgorithm: string;
  readonly heapOffset: number;
}

export const macosPkgLimitFailure = (
  message: string,
  limit: {
    readonly name: string;
    readonly maximum: number;
    readonly required?: number;
  },
  field?: string,
): MacosPkgParseError =>
  decodeLimit(
    MACOS_PKG_FORMAT,
    message,
    limit,
    field === undefined ? undefined : { field },
  );

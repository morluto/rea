import { BinaryReader } from "./binaryContainer.js";
import type {
  VpkEntryMetadata,
  VpkMetadata,
} from "./formatMetadata/vpkMetadata.js";
import { hexLiteral as hex } from "./hexLiteral.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
  type ParseFailureError,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const VPK_FORMAT = "vpk";
export const VPK_SIGNATURE = 0x55aa_1234;
export const VPK_V1_HEADER_BYTES = 12;
export const VPK_V2_HEADER_BYTES = 28;

const VPK_EMBEDDED_ARCHIVE = 0x7fff;
const VPK_ENTRY_TERMINATOR = 0xffff;
const VPK_ENTRY_BYTES = 18;
const VPK_ABSENT_NAME = " ";
const VPK_PAUSE_BYTES = 64 * 1024;

const readerOf = (bytes: Uint8Array): BinaryReader =>
  BinaryReader.fromView(bytes, true, VPK_FORMAT);

const versionOf = (prefix: Uint8Array): number | undefined => {
  if (prefix.length < 8) return undefined;
  const reader = readerOf(prefix);
  return reader.u32(0) === VPK_SIGNATURE ? reader.u32(4) : undefined;
};

const headerBytesOf = (version: 1 | 2): number =>
  version === 1 ? VPK_V1_HEADER_BYTES : VPK_V2_HEADER_BYTES;

export interface VpkHeader {
  readonly version: 1 | 2;
  readonly headerBytes: number;
  readonly treeBytes: number;
  readonly sections: VpkMetadata["sections"];
}

export const parseVpkHeader = (
  prefix: Uint8Array,
  fileSize: number,
): VpkHeader => {
  const version = versionOf(prefix);
  if (version === undefined)
    throw malformedInput(
      VPK_FORMAT,
      `The file does not start with the VPK signature ${hex(VPK_SIGNATURE)}.`,
      { offset: 0, field: "signature" },
    );
  if (version !== 1 && version !== 2)
    throw unsupportedInput(
      VPK_FORMAT,
      `VPK version ${hex(version)} is not 1 or 2.`,
      { offset: 4, field: "version" },
    );
  const headerBytes = headerBytesOf(version);
  if (prefix.length < headerBytes)
    throw truncatedInput(
      VPK_FORMAT,
      `The version ${String(version)} header ends at ${hex(headerBytes)}; the file ends at offset ${hex(fileSize)}.`,
      {
        offset: fileSize,
        field: "header",
        extent: { availableBytes: fileSize, requiredBytes: headerBytes },
      },
    );
  const reader = readerOf(prefix);
  const treeBytes = reader.u32(8);
  return {
    version,
    headerBytes,
    treeBytes,
    sections:
      version === 1
        ? null
        : {
            file_data_bytes: reader.u32(12),
            archive_md5_bytes: reader.u32(16),
            other_md5_bytes: reader.u32(20),
            signature_bytes: reader.u32(24),
          },
  };
};

export const vpkTreeTruncation = (
  { headerBytes, treeBytes }: VpkHeader,
  fileSize: number,
): ParseFailureError<"truncated"> | undefined =>
  treeBytes <= fileSize - headerBytes
    ? undefined
    : truncatedInput(
        VPK_FORMAT,
        `The directory tree ends at ${hex(headerBytes + treeBytes)}; the file ends at offset ${hex(fileSize)}.`,
        {
          offset: fileSize,
          field: "tree",
          extent: {
            availableBytes: fileSize - headerBytes,
            requiredBytes: treeBytes,
          },
        },
      );

export const observeVpkHeader = (
  prefix: Uint8Array,
  fileSize: number,
): { readonly state: "complete" | "incomplete" } | undefined => {
  const version = versionOf(prefix);
  if (version !== 1 && version !== 2) return undefined;
  return prefix.length >= headerBytesOf(version) &&
    vpkTreeTruncation(parseVpkHeader(prefix, fileSize), fileSize) === undefined
    ? { state: "complete" }
    : { state: "incomplete" };
};

export const vpkSizeLimitation = (
  { version, headerBytes, treeBytes, sections }: VpkHeader,
  fileSize: number,
): string | undefined => {
  const treeEnd = headerBytes + treeBytes;
  const declared =
    sections === null
      ? treeEnd
      : treeEnd +
        sections.file_data_bytes +
        sections.archive_md5_bytes +
        sections.other_md5_bytes +
        sections.signature_bytes;
  return declared === fileSize || (sections === null && declared < fileSize)
    ? undefined
    : `The version ${String(version)} header declares ${String(declared)} bytes; the file has ${String(fileSize)}.`;
};

export const vpkDataLimitation = (
  { ranges, metadata }: Pick<VpkEntry, "ranges" | "metadata">,
  { sections }: VpkHeader,
  fileSize: number,
): string | undefined => {
  if (ranges === null) return undefined;
  const end = metadata.data_offset + metadata.data_bytes;
  if (
    metadata.data_bytes > 0 &&
    sections !== null &&
    end > sections.file_data_bytes
  )
    return `The member's data ends at byte ${String(end)} of a data section the header declares as ${String(sections.file_data_bytes)} bytes.`;
  return ranges.some((range) => range.offset + range.length > fileSize)
    ? "The member's data extends past the end of the file."
    : undefined;
};

export interface VpkRange {
  readonly offset: number;
  readonly length: number;
}

export interface VpkEntry {
  readonly path: string;
  readonly bytes: number;
  readonly ranges: readonly VpkRange[] | null;
  readonly metadata: VpkEntryMetadata;
}

export const vpkEntries = function* (
  tree: Uint8Array,
  header: VpkHeader,
  admitPath: (bytes: number) => void,
): Generator<VpkEntry | "pause", number> {
  const reader = readerOf(tree);
  const base = header.headerBytes;
  const truncation = vpkTreeTruncation(header, base + tree.length);
  const pastTree = (detail: string, offset: number, field: string): Error =>
    truncation ?? malformedInput(VPK_FORMAT, detail, { offset, field });
  let cursor = 0;
  const text = (
    field: string,
  ): { readonly value: string; readonly bytes: number } => {
    const end = tree.indexOf(0, cursor);
    if (end < 0)
      throw pastTree(
        `The ${field} at offset ${hex(base + cursor)} has no NUL before the directory tree ends.`,
        base + cursor,
        field,
      );
    const value = decodeUtf8PreservingBomOrNull(tree.subarray(cursor, end));
    if (value === null)
      throw malformedInput(
        VPK_FORMAT,
        `The ${field} at offset ${hex(base + cursor)} is not UTF-8.`,
        { offset: base + cursor, field },
      );
    const bytes = end - cursor;
    cursor = end + 1;
    return { value, bytes };
  };
  let index = 0;
  let pauseAt = VPK_PAUSE_BYTES;
  for (;;) {
    const extension = text("extension");
    if (extension.value === "") {
      if (truncation !== undefined) throw truncation;
      return cursor;
    }
    for (;;) {
      if (cursor >= pauseAt) {
        pauseAt = cursor + VPK_PAUSE_BYTES;
        yield "pause";
      }
      const directory = text("directory");
      if (directory.value === "") break;
      for (;;) {
        const nameOffset = base + cursor;
        const name = text("file name");
        if (name.value === "") break;
        if (tree.length - cursor < VPK_ENTRY_BYTES)
          throw pastTree(
            `The directory entry at offset ${hex(base + cursor)} runs past the directory tree.`,
            base + cursor,
            "entry",
          );
        const at = cursor;
        const preloadBytes = reader.u16(at + 4);
        const archiveIndex = reader.u16(at + 6);
        const dataOffset = reader.u32(at + 8);
        const dataBytes = reader.u32(at + 12);
        if (reader.u16(at + 16) !== VPK_ENTRY_TERMINATOR)
          throw malformedInput(
            VPK_FORMAT,
            `The directory entry at offset ${hex(base + at)} does not end with ${hex(VPK_ENTRY_TERMINATOR)}.`,
            { offset: base + at + 16, field: "entry-terminator" },
          );
        cursor += VPK_ENTRY_BYTES;
        if (tree.length - cursor < preloadBytes)
          throw pastTree(
            `The ${String(preloadBytes)} preload bytes at offset ${hex(base + cursor)} run past the directory tree.`,
            base + cursor,
            "preload",
          );
        const preload = { offset: base + cursor, length: preloadBytes };
        cursor += preloadBytes;
        const named = name.value !== VPK_ABSENT_NAME;
        const extended = extension.value !== VPK_ABSENT_NAME;
        const nested = directory.value !== VPK_ABSENT_NAME;
        admitPath(
          (named ? name.bytes : 0) +
            (extended ? extension.bytes + 1 : 0) +
            (nested ? directory.bytes + 1 : 0),
        );
        const file = `${named ? name.value : ""}${extended ? `.${extension.value}` : ""}`;
        if (file === "")
          throw malformedInput(
            VPK_FORMAT,
            `The entry at offset ${hex(nameOffset)} has neither a file name nor an extension.`,
            { offset: nameOffset, field: "file name" },
          );
        const embedded = archiveIndex === VPK_EMBEDDED_ARCHIVE;
        const data = {
          offset: base + header.treeBytes + dataOffset,
          length: dataBytes,
        };
        const storage =
          dataBytes === 0
            ? "tree"
            : !embedded
              ? "archive"
              : preloadBytes === 0
                ? "data-section"
                : "tree-and-data-section";
        yield {
          path: nested ? `${directory.value}/${file}` : file,
          bytes: preloadBytes + dataBytes,
          ranges:
            storage === "archive"
              ? null
              : storage === "tree"
                ? [preload]
                : storage === "data-section"
                  ? [data]
                  : [preload, data],
          metadata: {
            kind: "vpk-entry",
            index,
            declared_crc32: reader.u32(at),
            storage,
            preload_bytes: preloadBytes,
            archive_index: embedded ? null : archiveIndex,
            data_offset: dataOffset,
            data_bytes: dataBytes,
          },
        };
        index += 1;
      }
    }
  }
};

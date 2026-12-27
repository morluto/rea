import {
  BinaryReader,
  matchesMagic,
  safeUnsignedBinaryNumber,
} from "./binaryContainer.js";
import {
  ZSTANDARD_MAXIMUM_HEADER_BYTES,
  zstandardDeclaredContentBytes,
  zstandardFrameMagicStatus,
} from "./compression/zstandardFrameWire.js";

const QT_RESOURCE_MAGIC = Buffer.from("qres", "latin1");
const HEADER_FIELDS_BYTES = 20;
const FLAGGED_HEADER_BYTES = 24;
const FLAG_ZLIB = 1;
const FLAG_DIRECTORY = 2;
const FLAG_ZSTD = 4;
const ENTRY_LENGTH_BYTES = 4;
const ZLIB_SIZE_BYTES = 4;
const ROOT_ANCHOR_OFFSET = 5;
const ROOT_ANCHOR = Buffer.from([FLAG_DIRECTORY, 0]);

export const QT_RESOURCE_LATEST_VERSION = 3;
export const QT_RESOURCE_NAME_PREFIX_BYTES = 6;
export const QT_RESOURCE_ROOT_BYTES = 14;
export const QT_RESOURCE_ENTRY_HEADER_BYTES =
  ENTRY_LENGTH_BYTES + ZSTANDARD_MAXIMUM_HEADER_BYTES;
export const QT_RESOURCE_NODE_BYTES = [22, 14] as const;
export type QtResourceNodeBytes = (typeof QT_RESOURCE_NODE_BYTES)[number];
export type QtResourceCompression = "none" | "zlib" | "zstd";

export const hasQtResourceMagic = (prefix: Uint8Array): boolean =>
  matchesMagic(prefix, QT_RESOURCE_MAGIC);

export const qtResourceReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, false, "qt-rcc");

export const qtResourceHeaderBytes = (version: number): number =>
  version >= 3 ? FLAGGED_HEADER_BYTES : HEADER_FIELDS_BYTES;

export const readQtResourceVersion = (prefix: Buffer): number =>
  qtResourceReader(prefix).u32(4);

export interface QtResourceHeader {
  readonly version: number;
  readonly treeOffset: number;
  readonly dataOffset: number;
  readonly namesOffset: number;
  readonly flags: number | null;
}

export const readQtResourceHeader = (bytes: Buffer): QtResourceHeader => {
  const reader = qtResourceReader(bytes);
  const version = reader.u32(4);
  return {
    version,
    treeOffset: reader.u32(8),
    dataOffset: reader.u32(12),
    namesOffset: reader.u32(16),
    flags: version >= 3 ? reader.u32(20) : null,
  };
};

interface NodeIdentity {
  readonly nameOffset: number;
  parent: number;
}

export interface QtResourceDirectoryNode extends NodeIdentity {
  readonly kind: "directory";
}

export interface QtResourceFileNode extends NodeIdentity {
  readonly kind: "file";
  readonly compression: QtResourceCompression;
  readonly territory: number;
  readonly language: number;
  readonly dataOffset: number;
  readonly modifiedMs: number | null;
}

export type QtResourceNode = QtResourceDirectoryNode | QtResourceFileNode;

export type QtResourceTreeRead =
  | { readonly state: "tree"; readonly nodes: readonly QtResourceNode[] }
  | { readonly state: "short"; readonly requiredBytes: number }
  | { readonly state: "limit" }
  | { readonly state: "invalid"; readonly reason: string };

const compressionOf = (flags: number): QtResourceCompression | undefined =>
  flags === 0
    ? "none"
    : flags === FLAG_ZLIB
      ? "zlib"
      : flags === FLAG_ZSTD
        ? "zstd"
        : undefined;

const isZeroFill = (
  previous: QtResourceNode | undefined,
  file: QtResourceFileNode,
): boolean =>
  previous?.kind === "file" &&
  [previous, file].every(
    ({ nameOffset, language, dataOffset }) =>
      nameOffset === 0 && language === 0 && dataOffset === 0,
  );

export const readQtResourceTree = (
  bytes: Buffer,
  nodeBytes: QtResourceNodeBytes,
  maximumNodes: number,
): QtResourceTreeRead => {
  const reader = qtResourceReader(bytes);
  const invalid = (node: number, problem: string): QtResourceTreeRead => ({
    state: "invalid",
    reason: `node ${String(node)} ${problem}`,
  });
  const nodes: QtResourceNode[] = [];
  const children: { first: number; count: number; parent: number }[] = [];
  let declared = 1;
  for (let index = 0; index < declared; index++) {
    if (index >= maximumNodes) return { state: "limit" };
    const offset = index * nodeBytes;
    if (offset + nodeBytes > bytes.length)
      return { state: "short", requiredBytes: declared * nodeBytes };
    const nameOffset = reader.u32(offset);
    const flags = reader.u16(offset + 4);
    if (flags === FLAG_DIRECTORY) {
      const count = reader.u32(offset + 6);
      const first = reader.u32(offset + 10);
      if (count > 0) {
        if (first <= index) return invalid(index, "lists an earlier node");
        children.push({ first, count, parent: index });
        declared = Math.max(declared, first + count);
      }
      nodes.push({ kind: "directory", nameOffset, parent: -1 });
      continue;
    }
    if (index === 0) return invalid(0, "is not a directory");
    const compression = compressionOf(flags);
    if (compression === undefined)
      return invalid(index, `has unknown flags ${String(flags)}`);
    const file: QtResourceFileNode = {
      kind: "file",
      nameOffset,
      parent: -1,
      compression,
      territory: reader.u16(offset + 6),
      language: reader.u16(offset + 8),
      dataOffset: reader.u32(offset + 10),
      modifiedMs:
        nodeBytes === 14
          ? null
          : safeUnsignedBinaryNumber(reader.word(offset + 14, 64)),
    };
    if (isZeroFill(nodes.at(-1), file)) return invalid(index, "is zero fill");
    nodes.push(file);
  }
  let next = 1;
  for (const { first, count, parent } of children.sort(
    (left, right) => left.first - right.first,
  )) {
    if (first !== next)
      return invalid(parent, "does not list the next unlisted node");
    for (; next < first + count; next++) nodes[next]!.parent = parent;
  }
  return { state: "tree", nodes };
};

const nameHash = (text: string): number => {
  let hash = 0;
  for (let index = 0; index < text.length; index++) {
    hash = ((hash << 4) + text.charCodeAt(index)) >>> 0;
    hash ^= (hash & 0xf0000000) >>> 23;
    hash = (hash & 0x0fffffff) >>> 0;
  }
  return hash;
};

export const qtResourceNameUnits = (
  reader: BinaryReader,
  offset: number,
): number => reader.u16(offset);

export interface QtResourceName {
  readonly text: string;
  readonly end: number;
  readonly hashMatches: boolean;
}

export const readQtResourceName = (
  table: Buffer,
  offset: number,
): QtResourceName | undefined => {
  if (offset + QT_RESOURCE_NAME_PREFIX_BYTES > table.length) return undefined;
  const reader = qtResourceReader(table);
  const end =
    offset +
    QT_RESOURCE_NAME_PREFIX_BYTES +
    qtResourceNameUnits(reader, offset) * 2;
  if (end > table.length) return undefined;
  const text = Buffer.from(
    table.subarray(offset + QT_RESOURCE_NAME_PREFIX_BYTES, end),
  )
    .swap16()
    .toString("utf16le");
  return { text, end, hashMatches: nameHash(text) === reader.u32(offset + 2) };
};

export const qtResourceNameOffsets = (
  nodes: readonly QtResourceNode[],
): readonly number[] =>
  [...new Set(nodes.slice(1).map(({ nameOffset }) => nameOffset))].sort(
    (left, right) => left - right,
  );

export const qtResourceRootOffsets = function* (
  chunk: Buffer,
): Generator<number> {
  const reader = qtResourceReader(chunk);
  const last = chunk.length - QT_RESOURCE_ROOT_BYTES;
  for (
    let anchor = chunk.indexOf(ROOT_ANCHOR);
    anchor >= 0;
    anchor = chunk.indexOf(ROOT_ANCHOR, anchor + 1)
  ) {
    const offset = anchor - ROOT_ANCHOR_OFFSET;
    if (offset > last) return;
    if (
      offset >= 0 &&
      reader.u32(offset) === 0 &&
      reader.u8(offset + 4) === 0 &&
      reader.u32(offset + 6) > 0 &&
      reader.u32(offset + 10) === 1
    )
      yield offset;
  }
};

export const qtResourceEntryEnd = (
  reader: BinaryReader,
  offset: number,
): number => offset + ENTRY_LENGTH_BYTES + reader.u32(offset);

export interface QtResourceEntryHeader {
  readonly end: number;
  readonly contentOffset: number;
  readonly size: number | null;
  readonly signatureMatches: boolean;
}

const zlibSignature = (reader: BinaryReader, offset: number): boolean =>
  (reader.u8(offset) & 0x0f) === 8 && reader.u16(offset) % 31 === 0;

export const readQtResourceEntryHeader = (
  prefix: Buffer,
  compression: QtResourceCompression,
): QtResourceEntryHeader | undefined => {
  if (prefix.length < ENTRY_LENGTH_BYTES) return undefined;
  const reader = qtResourceReader(prefix);
  const end = qtResourceEntryEnd(reader, 0);
  const stored = prefix.subarray(ENTRY_LENGTH_BYTES, end);
  if (compression === "zlib") {
    const contentOffset = ENTRY_LENGTH_BYTES + ZLIB_SIZE_BYTES;
    return {
      end,
      contentOffset,
      size:
        stored.length < ZLIB_SIZE_BYTES ? null : reader.u32(ENTRY_LENGTH_BYTES),
      signatureMatches:
        stored.length >= ZLIB_SIZE_BYTES + 2 &&
        zlibSignature(reader, contentOffset),
    };
  }
  const plain = compression === "none";
  return {
    end,
    contentOffset: ENTRY_LENGTH_BYTES,
    size: plain
      ? end - ENTRY_LENGTH_BYTES
      : zstandardDeclaredContentBytes(stored),
    signatureMatches: plain || zstandardFrameMagicStatus(stored, 0) === "zstd",
  };
};

export interface QtResourceCollection {
  readonly nodeBytes: QtResourceNodeBytes;
  readonly treeOffset: number;
  readonly namesOffset: number;
  readonly dataOffset: number | null;
  readonly nodes: readonly QtResourceNode[];
  readonly names: ReadonlyMap<number, string>;
}

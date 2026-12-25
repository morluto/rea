import { Budget } from "../domain/budget.js";
import type { FileHandle } from "node:fs/promises";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  malformedArtifactFor,
  truncatedArtifact,
  assertArtifactReadActive,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { decodeLz4Block } from "../compression/Lz4Block.js";
import { decodeLzmaBlock } from "../compression/LzmaBlock.js";
import {
  BinaryReader,
  BinaryFormatFailure,
  BinaryResourceFailure,
} from "../domain/binaryContainer.js";
import { setImmediate } from "node:timers/promises";
import {
  observeUnityFsHeader,
  UNITYFS_COMPRESSION_LZ4,
  UNITYFS_COMPRESSION_LZ4HC,
  UNITYFS_COMPRESSION_LZMA,
  UNITYFS_COMPRESSION_NONE,
  UNITYFS_FLAG_BLOCKS_INFO_AT_END,
  UNITYFS_FLAG_COMPRESSION_MASK,
  UNITYFS_FORMAT_VERSION_MAX,
  UNITYFS_FORMAT_VERSION_MIN,
  UNITYFS_HEADER_PREFIX_BYTES,
  unityFsLayoutFlags,
} from "../domain/unityfsFormat.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { unityFsCoverageLimitations } from "./UnityFsCoverage.js";

const MAX_BLOCK_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_BLOCK_ENCODED_BYTES =
  MAX_BLOCK_UNCOMPRESSED_BYTES +
  Math.floor(MAX_BLOCK_UNCOMPRESSED_BYTES / 255) +
  16;
const MAX_TABLE_BYTES = 16 * 1024 * 1024;
const DIRECTORY_BUDGET_BYTES = 64 * 1024 * 1024;

const directoryLimit = (): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "limit",
    "UnityFS directory exceeds its 16 MiB buffer or 64 MiB representation budget",
    { boundary: "memory" },
  );

export interface UnityFsHeader {
  readonly formatVersion: number;
  readonly playerVersion: string;
  readonly engineVersion: string;
  readonly declaredSize: number;
  readonly flags: number;
  readonly compressedBlocksInfoSize: number;
  readonly uncompressedBlocksInfoSize: number;
  readonly blocksInfoAtEnd: boolean;
  readonly compression: number;
  readonly layout:
    | {
        readonly status:
          | "encrypted"
          | "unsupported-compression"
          | "unsupported-layout";
      }
    | {
        readonly status: "available";
        readonly blocksInfoOffset: number;
        readonly afterFixed: number;
        readonly afterHeader: number;
        readonly dataPadding: boolean;
      };
}

export interface UnityFsBlock {
  readonly uncompressedSize: number;
  readonly compressedSize: number;
  readonly flags: number;
  readonly compression: number;
  readonly unavailable:
    | "unsupported-compression"
    | "decoded-budget"
    | "encoded-budget"
    | undefined;
  readonly unavailableCount: number;
  readonly compressedStart: number;
  readonly streamStart: number;
}

export interface UnityFsNode {
  readonly offset: number;
  readonly size: number;
  readonly flags: number;
  readonly path: string;
}

export interface UnityFsBlocksInfo {
  readonly dataHash: string;
  readonly blocks: readonly UnityFsBlock[];
  readonly nodes: readonly UnityFsNode[];
  readonly dataStart: number;
  readonly limitations: readonly string[];
}

export const unityFsFormatFailure = malformedArtifactFor("unityfs", "UnityFS");

const unityFsTruncatedFailure = (
  detail: string,
  site?: Parameters<typeof truncatedArtifact>[2],
): ArtifactReaderFailure =>
  truncatedArtifact("unityfs", `UnityFS is truncated: ${detail}`, site);

const align16 = (value: number): number => (value + 15) & ~15;

export const unityFsBlockCodec = (
  compression: number,
): "LZMA" | "LZ4" | undefined => {
  if (compression === UNITYFS_COMPRESSION_LZMA) return "LZMA";
  if (
    compression === UNITYFS_COMPRESSION_LZ4 ||
    compression === UNITYFS_COMPRESSION_LZ4HC
  )
    return "LZ4";
  return undefined;
};

/**
 * Whether a block's content can be decoded within this reader's per-decode
 * budget. UnityFS writers emit one LZMA block for a whole data stream, so an
 * over-budget block must not erase the directory that describes it.
 */
const blockUnavailability = (
  compression: number,
  uncompressedSize: number,
  compressedSize: number,
): UnityFsBlock["unavailable"] => {
  if (uncompressedSize === 0 || compression === UNITYFS_COMPRESSION_NONE)
    return undefined;
  if (unityFsBlockCodec(compression) === undefined)
    return "unsupported-compression";
  if (uncompressedSize > MAX_BLOCK_UNCOMPRESSED_BYTES) return "decoded-budget";
  if (compressedSize > MAX_BLOCK_ENCODED_BYTES) return "encoded-budget";
  return undefined;
};

export const UNITYFS_BLOCK_DECODED_BUDGET_BYTES = MAX_BLOCK_UNCOMPRESSED_BYTES;
export const UNITYFS_BLOCK_ENCODED_BUDGET_BYTES = MAX_BLOCK_ENCODED_BYTES;

export const readUnityFsHeader = async (
  handle: FileHandle,
  size: number,
  signal?: AbortSignal,
): Promise<UnityFsHeader | undefined> => {
  const prefix = await readArtifactFileBytes(
    "unityfs",
    handle,
    0,
    Math.min(size, UNITYFS_HEADER_PREFIX_BYTES),
    size,
    signal,
  );
  const observed = observeUnityFsHeader(prefix);
  if (observed === undefined) return undefined;
  if (observed.state === "truncated")
    throw truncatedArtifact(
      "unityfs",
      `UnityFS is truncated: header needs ${observed.lowerBound ? "at least " : ""}${String(observed.requiredBytes)} bytes; the file has ${String(observed.availableBytes)}`,
      {
        offset: 0,
        field: "header",
        availableBytes: observed.availableBytes,
        requiredBytes: observed.requiredBytes,
      },
    );
  if (observed.state === "malformed")
    throw unityFsFormatFailure(observed.detail);
  const { facts } = observed;
  if (
    facts.formatVersion < UNITYFS_FORMAT_VERSION_MIN ||
    facts.formatVersion > UNITYFS_FORMAT_VERSION_MAX
  )
    throw new ArtifactReaderFailure(
      "unavailable",
      `UnityFS format ${String(facts.formatVersion)} is unsupported; ${String(UNITYFS_FORMAT_VERSION_MIN)}-${String(UNITYFS_FORMAT_VERSION_MAX)} are supported`,
    );
  if (facts.declaredSize > BigInt(size))
    throw truncatedArtifact(
      "unityfs",
      "UnityFS is truncated: declared size exceeds the file",
      {
        field: "bundle",
        offset: 0,
        ...(facts.declaredSize <= BigInt(Number.MAX_SAFE_INTEGER)
          ? { availableBytes: size, requiredBytes: Number(facts.declaredSize) }
          : {}),
      },
    );
  if (facts.declaredSize < BigInt(facts.afterFixed))
    throw unityFsFormatFailure("declared size excludes the header");
  const declaredSize = Number(facts.declaredSize);
  if (facts.compressedBlocksInfoSize > declaredSize - facts.afterFixed)
    throw unityFsFormatFailure(
      "declared blocks-info exceeds the bundle extent",
    );
  const blocksInfoAtEnd = (facts.flags & UNITYFS_FLAG_BLOCKS_INFO_AT_END) !== 0;
  const compression = facts.flags & UNITYFS_FLAG_COMPRESSION_MASK;
  const common = {
    formatVersion: facts.formatVersion,
    playerVersion: facts.playerVersion,
    engineVersion: facts.engineVersion,
    declaredSize,
    flags: facts.flags,
    compressedBlocksInfoSize: facts.compressedBlocksInfoSize,
    uncompressedBlocksInfoSize: facts.uncompressedBlocksInfoSize,
    blocksInfoAtEnd,
    compression,
  };
  const layout = unityFsLayoutFlags(
    facts.formatVersion,
    facts.engineVersion,
    facts.flags,
  );
  if (layout.encrypted === true)
    return { ...common, layout: { status: "encrypted" } };
  if (
    layout.encrypted === undefined ||
    layout.headerAligned === undefined ||
    layout.dataPadding === undefined
  )
    return { ...common, layout: { status: "unsupported-layout" } };
  if (
    compression !== UNITYFS_COMPRESSION_NONE &&
    unityFsBlockCodec(compression) === undefined
  )
    return { ...common, layout: { status: "unsupported-compression" } };
  const position = layout.headerAligned
    ? align16(facts.afterFixed)
    : facts.afterFixed;
  if (position > declaredSize)
    throw unityFsFormatFailure("declared size excludes the padded header");
  const blocksInfoOffset = blocksInfoAtEnd
    ? declaredSize - facts.compressedBlocksInfoSize
    : position;
  if (
    blocksInfoOffset < position ||
    facts.compressedBlocksInfoSize > declaredSize - blocksInfoOffset
  )
    throw unityFsFormatFailure(
      "declared blocks-info exceeds the bundle extent",
    );
  return {
    ...common,
    layout: {
      status: "available",
      afterFixed: facts.afterFixed,
      afterHeader: position,
      blocksInfoOffset,
      dataPadding: layout.dataPadding,
    },
  };
};

const decodeBlocksInfoTable = async (
  header: UnityFsHeader,
  compressed: Buffer,
  signal?: AbortSignal,
): Promise<Buffer> => {
  const compression = header.compression;
  if (compression === UNITYFS_COMPRESSION_NONE) {
    if (compressed.length !== header.uncompressedBlocksInfoSize)
      throw unityFsFormatFailure(
        "plain directory size disagrees with its declaration",
      );
    return compressed;
  }
  const codec = unityFsBlockCodec(compression);
  if (codec !== undefined)
    return decodeUnityFsCompressedBlock(
      codec,
      compressed,
      header.uncompressedBlocksInfoSize,
      signal,
    );
  throw new ArtifactReaderFailure(
    "unavailable",
    `UnityFS blocks-info compression ${String(compression)} is unsupported`,
  );
};

export const decodeUnityFsCompressedBlock = async (
  codec: "LZ4" | "LZMA",
  encoded: Buffer,
  expected: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  const decode = codec === "LZ4" ? decodeLz4Block : decodeLzmaBlock;
  try {
    return await decode(
      encoded,
      expected,
      MAX_BLOCK_UNCOMPRESSED_BYTES,
      signal,
    );
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) throw cause;
    if (cause instanceof BinaryResourceFailure)
      throw new ArtifactReaderFailure(
        "limit",
        `UnityFS ${codec} exceeds the decoder memory budget`,
        { cause, boundary: "memory" },
      );
    if (cause instanceof BinaryFormatFailure)
      throw malformedArtifact(
        "unityfs",
        `UnityFS is malformed: ${codec} block does not decode to its declared size`,
        { cause, field: "block" },
      );
    throw cause;
  }
};

const parseBlocks = async (
  table: BinaryReader,
  dataBytes: number,
  budget: Budget,
  signal?: AbortSignal,
) => {
  if (table.bytes.length < 24)
    throw unityFsTruncatedFailure("decoded blocks-info table is incomplete", {
      offset: 0,
      field: "blocks-info",
      availableBytes: table.bytes.length,
      requiredBytes: 24,
    });
  const blockCount = table.u32(16);
  if (20 + blockCount * 10 + 4 > table.bytes.length)
    throw unityFsFormatFailure("declared block count exceeds the table");
  budget.charge(blockCount * 256, directoryLimit);
  const blocks: UnityFsBlock[] = [];
  let cursor = 20;
  let compressedStart = 0;
  let streamStart = 0;
  let unavailableCount = 0;
  for (let index = 0; index < blockCount; index++) {
    if (index % 256 === 0) await setImmediate();
    assertArtifactReadActive(signal);
    const uncompressedSize = table.u32(cursor);
    const compressedSize = table.u32(cursor + 4);
    const flags = table.u16(cursor + 8);
    if (compressedSize > dataBytes - compressedStart)
      throw unityFsFormatFailure(
        "declared data area exceeds the bundle extent",
      );
    const compression = flags & UNITYFS_FLAG_COMPRESSION_MASK;
    cursor += 10;
    if (
      compression === UNITYFS_COMPRESSION_NONE &&
      compressedSize !== uncompressedSize
    )
      throw unityFsFormatFailure(
        "plain block size disagrees with its declaration",
      );
    if (compression !== UNITYFS_COMPRESSION_NONE && compressedSize === 0)
      throw unityFsFormatFailure("compressed block declares no bytes");
    const unavailable = blockUnavailability(
      compression,
      uncompressedSize,
      compressedSize,
    );
    if (unavailable !== undefined) unavailableCount++;
    blocks.push({
      uncompressedSize,
      compressedSize,
      flags,
      compression,
      unavailable,
      unavailableCount,
      compressedStart,
      streamStart,
    });
    compressedStart += compressedSize;
    streamStart += uncompressedSize;
  }
  return {
    blocks,
    nodeOffset: cursor,
    streamSize: streamStart,
    compressedBytes: compressedStart,
  };
};

const parseNodes = async (
  table: BinaryReader,
  blockTable: { readonly nodeOffset: number; readonly streamSize: number },
  budget: Budget,
  signal?: AbortSignal,
) => {
  let cursor = blockTable.nodeOffset;
  if (cursor + 4 > table.bytes.length)
    throw unityFsFormatFailure("node count is missing from the table");
  const nodeCount = table.u32(cursor);
  cursor += 4;
  if (cursor + nodeCount * 21 > table.bytes.length)
    throw unityFsFormatFailure("declared node count exceeds the table");
  budget.charge(nodeCount * 512, directoryLimit);
  const { streamSize } = blockTable;
  const nodes: UnityFsNode[] = [];
  for (let index = 0; index < nodeCount; index++) {
    if (index % 256 === 0) await setImmediate();
    assertArtifactReadActive(signal);
    if (cursor + 20 > table.bytes.length)
      throw unityFsTruncatedFailure(
        `node fixed fields at offset ${String(cursor)} in the decoded blocks-info table are incomplete`,
        {
          offset: cursor,
          field: "node",
          availableBytes: table.bytes.length - cursor,
          requiredBytes: 20,
        },
      );
    const offsetBig = table.word(cursor, 64);
    const sizeBig = table.word(cursor + 8, 64);
    const flags = table.u32(cursor + 16);
    cursor += 20;
    const nameEnd = table.bytes.indexOf(0, cursor);
    if (nameEnd === -1) throw unityFsFormatFailure("node path is unterminated");
    budget.charge((nameEnd - cursor) * 24, directoryLimit);
    const name = table.range(cursor, nameEnd - cursor, "UnityFS node path");
    let path: string;
    try {
      path = decodeStrictUtf8(name, "preserve");
    } catch (cause: unknown) {
      throw malformedArtifact(
        "unityfs",
        "UnityFS node path is not valid UTF-8",
        {
          cause,
          offset: cursor,
          field: "node-path",
        },
      );
    }
    cursor = nameEnd + 1;
    if (path.length === 0) throw unityFsFormatFailure("empty member path");
    if (
      offsetBig > BigInt(streamSize) ||
      sizeBig > BigInt(streamSize) - offsetBig
    )
      throw unityFsFormatFailure(`member exceeds the stream: ${path}`);
    nodes.push({
      offset: Number(offsetBig),
      size: Number(sizeBig),
      flags,
      path,
    });
  }
  return { nodes, tableEnd: cursor };
};

export const readUnityFsBlocksInfo = async (
  handle: FileHandle,
  header: UnityFsHeader,
  signal?: AbortSignal,
): Promise<UnityFsBlocksInfo> => {
  const layout = header.layout;
  if (layout.status !== "available")
    throw new ArtifactReaderFailure(
      "unavailable",
      "UnityFS directory layout is unavailable",
    );
  if (
    header.compressedBlocksInfoSize > MAX_TABLE_BYTES ||
    header.uncompressedBlocksInfoSize > MAX_TABLE_BYTES
  )
    throw directoryLimit();
  const unalignedDataStart = header.blocksInfoAtEnd
    ? layout.afterHeader
    : layout.blocksInfoOffset + header.compressedBlocksInfoSize;
  const dataStart = layout.dataPadding
    ? align16(unalignedDataStart)
    : unalignedDataStart;
  const dataEnd = header.blocksInfoAtEnd
    ? layout.blocksInfoOffset
    : header.declaredSize;
  if (dataStart < 0 || dataStart > dataEnd)
    throw unityFsFormatFailure("declared data area exceeds the bundle extent");
  const budget = new Budget(DIRECTORY_BUDGET_BYTES);
  budget.charge(header.compressedBlocksInfoSize, directoryLimit);
  if (header.compression !== UNITYFS_COMPRESSION_NONE)
    budget.charge(header.uncompressedBlocksInfoSize, directoryLimit);
  const compressed = await readArtifactFileBytes(
    "unityfs",
    handle,
    layout.blocksInfoOffset,
    header.compressedBlocksInfoSize,
    header.declaredSize,
    signal,
  );
  const table = new BinaryReader(
    await decodeBlocksInfoTable(header, compressed, signal),
    false,
    "unityfs",
  );
  const parsed = await parseBlocks(table, dataEnd - dataStart, budget, signal);
  const { nodes, tableEnd } = await parseNodes(table, parsed, budget, signal);
  return {
    dataHash: table.range(0, 16, "UnityFS data hash").toString("hex"),
    blocks: parsed.blocks,
    nodes,
    dataStart,
    limitations: await unityFsCoverageLimitations({
      handle,
      header,
      layout,
      unalignedDataStart,
      dataStart,
      compressedBytes: parsed.compressedBytes,
      streamSize: parsed.streamSize,
      nodes,
      tableEnd,
      signal,
    }),
  };
};

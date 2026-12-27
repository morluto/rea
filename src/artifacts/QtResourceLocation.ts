import { setImmediate } from "node:timers/promises";

import type { QtResourceReaderLimits } from "../domain/artifactReaderLimits.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import { readByteSourceSlice, type ByteSource } from "../domain/byteSource.js";
import {
  QT_RESOURCE_NODE_BYTES,
  qtResourceNameOffsets,
  readQtResourceName,
  readQtResourceTree,
  type QtResourceCollection,
  type QtResourceCompression,
  type QtResourceNode,
  type QtResourceNodeBytes,
} from "../domain/qtResourceFormat.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
} from "../resources/index.js";

const SCAN_CHUNK_BYTES = 64 * 1024;
const YIELD_BYTES = 16 * SCAN_CHUNK_BYTES;
const TREE_WINDOW_BYTES = 64 * 1024;
const MAXIMUM_GAP_BYTES = 63;
const TABLE_ALIGNMENT = 16;
const LONGEST_NAME_UNITS = 0xffff;
const NAME_PREFIX_BYTES = 6;
const LONGEST_NAME_BYTES = NAME_PREFIX_BYTES + LONGEST_NAME_UNITS * 2;
const ENTRY_PREFIX_BYTES = 10;
const ROOT_BYTES = 14;
const ROOT_ANCHOR_OFFSET = 5;
const ROOT_ANCHOR = Buffer.from([2, 0]);

export interface QtResourceAdmission {
  readonly kind: "qt-rcc";
  readonly source: StableRegularFileDescriptor;
  readonly collections: readonly QtResourceCollection[];
}

interface TableRange {
  readonly start: number;
  readonly end: number;
}

interface NameTable extends TableRange {
  readonly side: "before" | "after";
  readonly names: ReadonlyMap<number, string>;
}

const lowestBit = (value: number): number => value & -value;

const isZero = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const plainSegment = (text: string): boolean =>
  text !== "." && text !== ".." && !/[\p{Cc}/]/u.test(text);

const readNameTable = (
  window: Buffer,
  start: number,
  offsets: readonly number[],
): { names: Map<number, string>; end: number } | undefined => {
  const names = new Map<number, string>();
  let end = start;
  for (const offset of offsets) {
    if (start + offset !== end) return undefined;
    const name = readQtResourceName(window, end);
    if (
      name === undefined ||
      !name.hashMatches ||
      name.text === "" ||
      !plainSegment(name.text)
    )
      return undefined;
    names.set(offset, name.text);
    end = name.end;
  }
  return { names, end };
};

const directoryLimit = (directory: Budget, bytes: number) =>
  artifactReaderLimitFailure(
    "artifact_limits.qt_rcc.directory_bytes",
    directory.maximum,
    "bytes",
    { lowerBound: BigInt(directory.used) + BigInt(bytes) },
    "capacity",
  );

const locateNames = async (
  source: ByteSource,
  tree: TableRange,
  offsets: readonly number[],
  directory: Budget,
): Promise<NameTable | undefined> => {
  const last = offsets.at(-1);
  if (
    last === undefined ||
    offsets[0] !== 0 ||
    offsets.some(
      (offset, index) =>
        offset - (offsets[index - 1] ?? 0) > LONGEST_NAME_BYTES,
    )
  )
    return undefined;
  const required = tree.end - tree.start + last;
  if (required > directory.remaining) throw directoryLimit(directory, required);
  const longest = MAXIMUM_GAP_BYTES + last + LONGEST_NAME_BYTES;
  const after = await readByteSourceSlice(source, tree.end, longest);
  for (let gap = 0; gap <= MAXIMUM_GAP_BYTES; gap++) {
    if (!isZero(after.subarray(0, gap))) break;
    const table = readNameTable(after, gap, offsets);
    if (table !== undefined)
      return {
        side: "after",
        names: table.names,
        start: tree.end + gap,
        end: tree.end + table.end,
      };
  }
  const windowStart = Math.max(0, tree.start - longest);
  const before = await readByteSourceSlice(
    source,
    windowStart,
    tree.start - windowStart,
  );
  const reader = new BinaryReader(before, false, "qt-rcc");
  let gaps = 0;
  while (
    gaps < MAXIMUM_GAP_BYTES &&
    gaps < before.length &&
    reader.u8(before.length - gaps - 1) === 0
  )
    gaps += 1;
  for (let units = 1; units <= LONGEST_NAME_UNITS; units++) {
    for (let gap = 0; gap <= gaps; gap++) {
      const end = before.length - gap;
      const lastName = end - NAME_PREFIX_BYTES - units * 2;
      if (lastName < last) break;
      if (reader.u16(lastName) !== units) continue;
      const table = readNameTable(before, lastName - last, offsets);
      if (table !== undefined)
        return {
          side: "before",
          names: table.names,
          start: windowStart + lastName - last,
          end: windowStart + end,
        };
    }
  }
  return undefined;
};

interface StoredEntry {
  readonly offset: number;
  readonly compression: QtResourceCompression;
}

const storedEntries = (
  nodes: readonly QtResourceNode[],
): readonly StoredEntry[] => {
  const entries = new Map<number, StoredEntry>();
  for (const node of nodes)
    if (node.kind === "file")
      entries.set(node.dataOffset, {
        offset: node.dataOffset,
        compression: node.compression,
      });
  return [...entries.values()].sort(
    (left, right) => left.offset - right.offset,
  );
};

const compressedAs = (
  reader: BinaryReader,
  compression: QtResourceCompression,
): boolean =>
  compression === "zlib"
    ? (reader.u8(8) & 0x0f) === 8 &&
      ((reader.u8(8) << 8) | reader.u8(9)) % 31 === 0
    : compression !== "zstd" || reader.u32(4) === 0x28b52ffd;

const holdsEntries = async (
  source: ByteSource,
  start: number,
  entries: readonly StoredEntry[],
  end: number,
): Promise<boolean> => {
  let next = start;
  let content = false;
  for (const { offset, compression } of entries) {
    if (start + offset !== next) return false;
    const prefix = await readByteSourceSlice(source, next, ENTRY_PREFIX_BYTES);
    if (prefix.length < 4) return false;
    const reader = new BinaryReader(prefix, false, "qt-rcc");
    const length = reader.u32(0);
    next += 4 + length;
    if (next > end) return false;
    if (
      compression !== "none" &&
      (length < ENTRY_PREFIX_BYTES - 4 ||
        prefix.length < ENTRY_PREFIX_BYTES ||
        !compressedAs(reader, compression))
    )
      return false;
    content ||= length > 0;
  }
  return content;
};

const dataAfterNames = async (
  source: ByteSource,
  tree: TableRange,
  names: TableRange,
  entries: readonly StoredEntry[],
): Promise<number | null> => {
  const gapBytes = await readByteSourceSlice(
    source,
    names.end,
    MAXIMUM_GAP_BYTES,
  );
  const found: number[] = [];
  for (let gap = 0; gap <= MAXIMUM_GAP_BYTES; gap++) {
    if (!isZero(gapBytes.subarray(0, gap))) break;
    const start = names.end + gap;
    if (await holdsEntries(source, start, entries, source.size))
      found.push(start);
  }
  if (found.length <= 1) return found[0] ?? null;
  const packed = found.filter((start) => start === names.end);
  const aligned = found.filter(
    (start) => start % 4 === 0 && start - names.end < lowestBit(start),
  );
  const treeGap = names.start - tree.end;
  const candidates =
    tree.start % 4 !== 0 ||
    names.start % 4 !== 0 ||
    (tree.end % 4 !== 0 && treeGap === 0)
      ? packed
      : treeGap > 0
        ? aligned
        : [...new Set([...packed, ...aligned])];
  return candidates.length === 1 ? candidates[0]! : null;
};

const dataBeforeNames = async (
  source: ByteSource,
  tree: TableRange,
  names: TableRange,
  entries: readonly StoredEntry[],
  floor: number,
): Promise<number | null> => {
  const last = entries.at(-1)!.offset;
  const lowest = floor + last;
  const found: number[] = [];
  const maximumGap = Math.min(MAXIMUM_GAP_BYTES, lowestBit(names.start) - 1);
  for (let end = names.start; end - 4 >= lowest;) {
    const start = Math.max(lowest, end - SCAN_CHUNK_BYTES);
    const reader = new BinaryReader(
      await readByteSourceSlice(source, start, end - start),
      false,
      "qt-rcc",
    );
    for (let offset = end - start - 4; offset >= 0; offset--) {
      const entry = start + offset;
      const entryEnd = entry + 4 + reader.u32(offset);
      const gap = names.start - entryEnd;
      if (gap < 0 || gap > maximumGap) continue;
      if (!isZero(await readByteSourceSlice(source, entryEnd, gap))) continue;
      const table = entry - last;
      if (await holdsEntries(source, table, entries, names.start))
        found.push(table);
    }
    if (start === lowest) break;
    end = start + 3;
    await setImmediate();
  }
  if (found.length <= 1) return found[0] ?? null;
  const aligned =
    tree.start % TABLE_ALIGNMENT === 0 && names.start % TABLE_ALIGNMENT === 0
      ? found.filter((table) => table % TABLE_ALIGNMENT === 0)
      : [];
  return aligned.length === 1 ? aligned[0]! : null;
};

interface SearchBudgets {
  readonly directory: Budget;
  readonly entries: Budget;
}

const treeAt = async (
  source: ByteSource,
  offset: number,
  nodeBytes: QtResourceNodeBytes,
  { directory, entries }: SearchBudgets,
): Promise<readonly QtResourceNode[] | undefined> => {
  let window = TREE_WINDOW_BYTES;
  for (;;) {
    const bytes = await readByteSourceSlice(source, offset, window);
    const read = readQtResourceTree(bytes, nodeBytes, entries.remaining);
    if (read.state === "limit")
      throw artifactReaderLimitFailure(
        "artifact_limits.qt_rcc.entry_count",
        entries.maximum,
        "count",
        { lowerBound: BigInt(entries.maximum) + 1n },
        "capacity",
      );
    if (read.state === "tree") return read.nodes;
    if (
      read.state === "invalid" ||
      bytes.length < window ||
      read.requiredBytes > source.size - offset
    )
      return undefined;
    if (window >= directory.remaining)
      throw directoryLimit(directory, read.requiredBytes);
    window = Math.min(window * 4, directory.remaining);
  }
};

interface CollectionReading {
  readonly collection: QtResourceCollection;
  readonly tableBytes: number;
  readonly end: number;
}

const readingAt = async (
  source: ByteSource,
  offset: number,
  nodeBytes: QtResourceNodeBytes,
  floor: number,
  budgets: SearchBudgets,
): Promise<CollectionReading | undefined> => {
  const { directory } = budgets;
  const nodes = await treeAt(source, offset, nodeBytes, budgets);
  if (nodes === undefined) return undefined;
  const tree = { start: offset, end: offset + nodes.length * nodeBytes };
  const names = await locateNames(
    source,
    tree,
    qtResourceNameOffsets(nodes),
    directory,
  );
  if (names === undefined) return undefined;
  const tableBytes = tree.end - tree.start + names.end - names.start;
  if (tableBytes > directory.remaining)
    throw directoryLimit(directory, tableBytes);
  const entries = storedEntries(nodes);
  const dataOffset =
    entries[0]?.offset !== 0
      ? null
      : names.side === "after"
        ? await dataAfterNames(source, tree, names, entries)
        : await dataBeforeNames(source, tree, names, entries, floor);
  return {
    collection: {
      nodeBytes,
      treeOffset: tree.start,
      namesOffset: names.start,
      dataOffset,
      nodes,
      names: names.names,
    },
    tableBytes,
    end: Math.max(tree.end, names.end),
  };
};

const verifiedSignatures = ({
  collection: { nodes, dataOffset },
}: CollectionReading): number =>
  dataOffset === null
    ? -1
    : nodes.filter(
        (node) => node.kind === "file" && node.compression !== "none",
      ).length;

const collectionAt = async (
  source: ByteSource,
  offset: number,
  floor: number,
  budgets: SearchBudgets,
): Promise<CollectionReading | undefined> => {
  let selected: CollectionReading | undefined;
  let stopped: ArtifactReaderFailure | undefined;
  for (const nodeBytes of QT_RESOURCE_NODE_BYTES)
    try {
      const reading = await readingAt(
        source,
        offset,
        nodeBytes,
        floor,
        budgets,
      );
      if (
        reading !== undefined &&
        (selected === undefined ||
          verifiedSignatures(reading) > verifiedSignatures(selected))
      )
        selected = reading;
    } catch (cause: unknown) {
      if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "limit")
        throw cause;
      stopped ??= cause;
    }
  if (selected === undefined) {
    if (stopped !== undefined) throw stopped;
    return undefined;
  }
  budgets.directory.tryCharge(selected.tableBytes);
  budgets.entries.tryCharge(selected.collection.nodes.length);
  return selected;
};

const rootOffsets = function* (chunk: Buffer): Generator<number> {
  const reader = new BinaryReader(chunk, false, "qt-rcc");
  const last = chunk.length - ROOT_BYTES;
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

export const locateEmbeddedQtResources = async (
  source: ByteSource,
  limits: QtResourceReaderLimits,
  signal?: AbortSignal,
): Promise<readonly QtResourceCollection[]> => {
  const collections: QtResourceCollection[] = [];
  const budgets = {
    directory: new Budget(limits.directory_bytes),
    entries: new Budget(limits.entry_count),
  };
  const window = Buffer.alloc(
    Math.min(source.size, SCAN_CHUNK_BYTES + ROOT_BYTES - 1),
  );
  let floor = 0;
  for (
    let start = 0;
    start + ROOT_BYTES <= source.size;
    start += SCAN_CHUNK_BYTES
  ) {
    assertArtifactReadActive(signal);
    const chunk = await readByteSourceSlice(
      source,
      start,
      SCAN_CHUNK_BYTES + ROOT_BYTES - 1,
      window,
    );
    for (const index of rootOffsets(chunk)) {
      const offset = start + index;
      if (offset < floor) continue;
      const found = await collectionAt(source, offset, floor, budgets);
      assertArtifactReadActive(signal);
      if (found === undefined) continue;
      collections.push(found.collection);
      floor = found.end;
    }
    if (start % YIELD_BYTES === 0) await setImmediate();
  }
  return collections;
};

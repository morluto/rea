import { inflateSync } from "node:zlib";

import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import { isZlibOutputLimitError } from "./macosPkg/XarInflate.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
} from "../domain/parseFailure.js";
import { Budget } from "../domain/budget.js";
import {
  RENPY_ARCHIVE_FORMAT,
  type RenpyIndexFile,
  type RenpyIndexSegment,
} from "../domain/renpyArchive.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import {
  calleeName,
  exactInt,
  PickleWalker,
  PickleWork,
  type PickleNode,
} from "../domain/pickle/PickleWalker.js";

export const RENPY_INDEX_BYTES_LIMIT = "renpy_archive.index_bytes";
export const RENPY_INDEX_MEMORY_LIMIT = "renpy_archive.index_memory";
export const RENPY_INDEX_STEPS_LIMIT = "renpy_archive.index_steps";

export interface RenpyIndexLimits {
  readonly maxIndexBytes: number;
  readonly maxIndexMemory: number;
  readonly maxIndexSteps: number;
}

export const DEFAULT_RENPY_INDEX_LIMITS: RenpyIndexLimits = {
  maxIndexBytes: 64 * 1024 * 1024,
  maxIndexMemory: 256 * 1024 * 1024,
  maxIndexSteps: 4_194_304,
};

export const readRenpyIndex = (
  stored: Buffer,
  indexOffset: number,
  limits: RenpyIndexLimits,
): {
  readonly storedBytes: number;
  readonly files: readonly RenpyIndexFile[];
} => {
  const { bytes, storedBytes } = inflateIndex(
    stored,
    indexOffset,
    limits.maxIndexBytes,
  );
  return { storedBytes, files: indexFiles(walkIndex(bytes, limits), limits) };
};

const malformedIndex = (detail: string, offset?: number) =>
  malformedInput(RENPY_ARCHIVE_FORMAT, `Ren'Py archive index ${detail}`, {
    field: "index",
    ...(offset === undefined ? {} : { offset }),
  });

const inflateIndex = (
  stored: Buffer,
  offset: number,
  maximum: number,
): { readonly bytes: Buffer; readonly storedBytes: number } => {
  try {
    const { buffer, consumedBytes } = nodeCodecResult(
      inflateSync(stored, { info: true, maxOutputLength: maximum }),
    );
    return { bytes: buffer, storedBytes: consumedBytes };
  } catch (cause: unknown) {
    if (isZlibOutputLimitError(cause))
      throw indexLimit(RENPY_INDEX_BYTES_LIMIT, maximum, "bytes");
    throw cause instanceof Error &&
      "code" in cause &&
      cause.code === "Z_BUF_ERROR"
      ? truncatedInput(
          RENPY_ARCHIVE_FORMAT,
          "Ren'Py archive index ends inside its zlib stream",
          { offset, field: "index" },
        )
      : malformedIndex("is not a zlib stream", offset);
  }
};

export const indexLimit = (name: string, maximum: number, unit: string) =>
  decodeLimit(
    RENPY_ARCHIVE_FORMAT,
    `Ren'Py archive index needs more than ${String(maximum)} ${unit}`,
    { name, maximum },
  );

const walkIndex = (bytes: Buffer, limits: RenpyIndexLimits): PickleNode => {
  const memory = new Budget(limits.maxIndexMemory);
  const heap = {
    charge: (bytes: number) => {
      memory.charge(bytes, () =>
        indexLimit(RENPY_INDEX_MEMORY_LIMIT, memory.maximum, "bytes of memory"),
      );
    },
  };
  const walker = new PickleWalker(
    { fileOffset: null, member: "the archive index" },
    new PickleWork(
      {
        max_pickle_opcodes: limits.maxIndexSteps,
        max_pickle_memo_entries: limits.maxIndexSteps,
      },
      RENPY_ARCHIVE_FORMAT,
      heap,
      heap,
    ),
  );
  try {
    walker.feed(bytes, true);
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    if (
      cause.failure.kind === "limit" &&
      cause.failure.limit.name !== RENPY_INDEX_MEMORY_LIMIT
    )
      throw indexLimit(
        RENPY_INDEX_STEPS_LIMIT,
        limits.maxIndexSteps,
        "pickle steps",
      );
    throw cause;
  }
  return walker.result!;
};

const SEGMENT_BYTES = 64;

const indexFiles = (
  root: PickleNode,
  limits: RenpyIndexLimits,
): RenpyIndexFile[] => {
  if (root.kind !== "dict")
    throw malformedIndex("is not a dictionary of file names");
  const expanded = new Budget(limits.maxIndexBytes);
  return root.entries.map(([key, value]) => {
    if (key.kind !== "str" || value.kind !== "list")
      throw malformedIndex("does not map file names to lists of byte ranges");
    expanded.charge(value.items.length * SEGMENT_BYTES, () =>
      indexLimit(RENPY_INDEX_BYTES_LIMIT, expanded.maximum, "bytes"),
    );
    const name = fileName(key);
    return { name, segments: value.items.map(segmentOf) };
  });
};

const fileName = (node: Extract<PickleNode, { kind: "str" }>): string =>
  node.identity?.startsWith("b") === true
    ? (decodeUtf8PreservingBomOrNull(Buffer.from(node.value, "latin1")) ??
      node.value)
    : node.value;

const segmentOf = (node: PickleNode): RenpyIndexSegment => {
  const items = node.kind === "tuple" || node.kind === "list" ? node.items : [];
  const offset = exactInt(items[0]);
  const length = exactInt(items[1]);
  const prefix = items[2];
  if (
    offset === undefined ||
    length === undefined ||
    items.length > 3 ||
    (prefix !== undefined && !isByteString(prefix))
  )
    throw malformedIndex("holds an entry that is not an offset and a length");
  return {
    offset,
    length,
    hasPrefix: prefix !== undefined && !isEmptyByteString(prefix),
  };
};

const isByteString = (node: PickleNode): boolean =>
  node.kind === "str" ||
  node.kind === "bytes" ||
  (node.kind === "call" &&
    /^(?:__builtin__|builtins)\.bytes$|^_codecs\.encode$/u.test(
      calleeName(node.callable) ?? "",
    ));

const isEmptyByteString = (node: PickleNode): boolean => {
  if (node.kind === "str") return node.value === "";
  if (node.kind === "bytes") return node.length === 0;
  return (
    node.kind === "call" &&
    node.args.kind === "tuple" &&
    node.args.items.length === 0
  );
};

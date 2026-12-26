import { crc32 } from "node:zlib";

import { byteToHex } from "../../kernel/byteToHex.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../artifactReaderLimits.js";
import { BinaryReader } from "../binaryContainer.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { decodeNuitkaName } from "./NuitkaNameCodec.js";
import {
  NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
  readNuitkaConstantValue,
  skipNuitkaConstantValue,
} from "./NuitkaConstantValueReader.js";
import type {
  Kept,
  NuitkaConstantValueBudget,
  NuitkaConstantValueFailure,
} from "./NuitkaConstantValueRead.js";
import { nuitkaConstantRepresentationBytes } from "./NuitkaConstantValueSpec.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";
import {
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_CONSTANTS_CHUNK_NAME_LIMIT,
  NUITKA_CONSTANTS_MIN_PART_SIZE,
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES,
  NUITKA_CONST_TAG,
  NUITKA_FILES_CHUNK_NAME,
  NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
  NUITKA_GLOBAL_CONSTANTS_LABEL,
  NUITKA_PROTECTION_DIGEST_BYTES,
  NUITKA_U32_SIZE,
} from "./NuitkaWireFormat.js";

export interface NuitkaConstantFact {
  readonly moduleRef: string;
  readonly index: number;
  readonly sourceOffset: number;
  readonly decoded: "complete" | "partial" | "undecoded";
  readonly value: NuitkaConstantValue;
  readonly repeatsPrevious: boolean;
  readonly limitations: readonly string[];
}

export interface NuitkaChunkFact {
  readonly name: string;
  readonly kind: "bytecode" | "constants" | "global-constants" | "files";
  readonly offset: number;
  readonly size: number;
  readonly declaredValueCount: number | null;
}

export interface NuitkaBytecodeChunkFact {
  readonly exists: boolean;
  readonly size: number;
  readonly codeObjectCount: number | null;
}

export interface NuitkaModuleDecodeResult {
  readonly moduleListing: "decoded" | "unknown";
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly crcStatus: "verified" | "mismatch" | "absent" | "unverified";
  readonly chunkCount: number | null;
  readonly modules: readonly string[];
  readonly constants: readonly NuitkaConstantFact[];
  readonly bytecodeChunk: NuitkaBytecodeChunkFact | null;
  readonly chunks: readonly NuitkaChunkFact[];
  readonly constantsPartial: boolean;
  readonly limitations: readonly string[];
  readonly listingLimitations: readonly string[];
  readonly decodingLimitations: readonly string[];
  readonly limit: NuitkaModuleDecodeLimit | null;
  readonly ceiling: NuitkaModuleDecodeCeiling | null;
}

export type NuitkaModuleLimitParameter =
  | "artifact_limits.nuitka.module_count"
  | "artifact_limits.nuitka.constant_count"
  | "artifact_limits.nuitka.constant_value_bytes"
  | "artifact_limits.nuitka.representation_bytes";

export interface NuitkaModuleDecodeLimit {
  readonly parameter: NuitkaModuleLimitParameter;
  readonly unit: "count" | "bytes";
  readonly maximum: number;
  readonly required: number;
}

export interface NuitkaModuleDecodeCeiling {
  readonly limit: number;
  readonly unit: "digits";
  readonly required: number;
}

export interface NuitkaModuleDecodeLimits {
  readonly module_count: number;
  readonly constant_count: number;
  readonly constant_value_bytes: number;
  readonly constant_nesting_depth: number;
  readonly representation_bytes: number;
}

export interface NuitkaModuleDecodeOptions {
  readonly declaredCrc32?: number;
  readonly declaredSize?: number;
  readonly protection?: NuitkaModuleDecodeResult["protection"];
  readonly limits?: NuitkaModuleDecodeLimits;
  readonly retainedRepresentationBytes?: number;
}

interface ChunkRecord {
  readonly name: string;
  readonly partOffset: number;
  readonly partSize: number;
}

type StreamWalk =
  | { readonly ok: true; readonly chunks: readonly ChunkRecord[] }
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: false; readonly limit: NuitkaModuleDecodeLimit };

const NON_MODULE_CHUNK_COUNT = 3;

const unknownResult = (
  limitations: readonly string[],
  protection: NuitkaModuleDecodeResult["protection"],
  crcStatus: NuitkaModuleDecodeResult["crcStatus"],
  limit: NuitkaModuleDecodeLimit | null = null,
): NuitkaModuleDecodeResult => ({
  moduleListing: "unknown",
  protection,
  crcStatus,
  chunkCount: null,
  modules: [],
  constants: [],
  bytecodeChunk: null,
  chunks: [],
  constantsPartial: false,
  limitations,
  listingLimitations: [],
  decodingLimitations: [],
  limit,
  ceiling: null,
});

const crcStatusOf = (
  blob: Buffer,
  declared?: number,
): "verified" | "mismatch" | "absent" => {
  if (declared === undefined) return "absent";
  return crc32(blob) === declared ? "verified" : "mismatch";
};

const firstChunkNameReadable = (blob: Buffer): boolean => {
  if (blob.length === 0 || blob[0] === 0) return false;
  const nul = blob.indexOf(0);
  return nul > 0 && nul <= NUITKA_CONSTANTS_CHUNK_NAME_LIMIT;
};

const COMMERCIAL_INNER_HEADER_BYTES = NUITKA_U32_SIZE * 2;

const commercialInnerMarker = (blob: Buffer): boolean => {
  if (
    blob.length <
    COMMERCIAL_INNER_HEADER_BYTES + NUITKA_PROTECTION_DIGEST_BYTES
  )
    return false;
  const words = new BinaryReader(blob, true, "nuitka");
  if (words.u32(4) !== blob.length - COMMERCIAL_INNER_HEADER_BYTES)
    return false;
  return crc32(blob.subarray(COMMERCIAL_INNER_HEADER_BYTES)) !== words.u32(0);
};

const walkChunkRecords = (blob: Buffer, moduleCount: number): StreamWalk => {
  const maxChunks = moduleCount + NON_MODULE_CHUNK_COUNT;
  const chunks: ChunkRecord[] = [];
  const seen = new Set<string>();
  const words = new BinaryReader(blob, true, "nuitka");
  let cursor = 0;
  for (;;) {
    if (cursor >= blob.length) return { ok: true, chunks };
    if (chunks.length >= maxChunks)
      return {
        ok: false,
        limit: {
          parameter: "artifact_limits.nuitka.module_count",
          unit: "count",
          maximum: moduleCount,
          required: moduleCount + 1,
        },
      };
    const nul = blob.indexOf(0, cursor);
    if (nul < 0)
      return {
        ok: false,
        reason: `The chunk name at offset ${cursor} has no NUL terminator inside the blob.`,
      };
    const nameLength = nul - cursor;
    if (nameLength > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT)
      return {
        ok: false,
        reason: `The chunk name at offset ${cursor} exceeds the ${NUITKA_CONSTANTS_CHUNK_NAME_LIMIT}-byte name limit.`,
      };
    const decoded = decodeNuitkaName(blob.subarray(cursor, nul + 1), "posix");
    if (decoded.escaped)
      return {
        ok: false,
        reason: `The chunk name at offset ${cursor} is not valid UTF-8; the stream stays unparseable and no module facts are published.`,
      };
    const name = decoded.name;
    if (seen.has(decoded.hex))
      return {
        ok: false,
        reason: `Duplicate chunk name "${name}" at offset ${cursor}; the stream stays unparseable.`,
      };
    const sizeAt = nul + 1;
    if (blob.length - sizeAt < 4)
      return {
        ok: false,
        reason: `The chunk "${name}" is truncated before its u32 size field.`,
      };
    const partSize = words.u32(sizeAt);
    const partOffset = sizeAt + 4;
    if (partSize < NUITKA_CONSTANTS_MIN_PART_SIZE)
      return {
        ok: false,
        reason: `The chunk "${name}" declares ${partSize} bytes, less than a value count and an end tag; the bytes at offset ${cursor} are not a chunk record.`,
      };
    if (partSize > blob.length - partOffset)
      return {
        ok: false,
        reason: `The chunk "${name}" declares ${partSize} bytes but only ${
          blob.length - partOffset
        } remain inside the blob.`,
      };
    chunks.push({ name, partOffset, partSize });
    seen.add(decoded.hex);
    cursor = partOffset + partSize;
  }
};

interface ChunkBudget extends NuitkaConstantValueBudget {
  readonly maxConstants: number;
  readonly usedConstants: number;
  readonly maxRepresentationBytes: number;
  readonly usedRepresentationBytes: number;
  readonly published: boolean;
}

interface ChunkValues {
  readonly constants: NuitkaConstantFact[];
  readonly partial: boolean;
  readonly declaredValueCount: number | null;
  readonly limitations: string[];
  readonly limit: NuitkaModuleDecodeLimit | null;
  readonly ceiling: NuitkaModuleDecodeCeiling | null;
  readonly representationBytes: number;
}

interface ChunkContext {
  readonly moduleRef: string;
  readonly declaredCount: number;
  readonly maxValueBytes: number;
  readonly part: Buffer;
}

interface ValueStop {
  readonly note: string;
  readonly undecoded: NuitkaConstantFact | null;
  readonly limit: NuitkaModuleDecodeLimit | null;
  readonly ceiling: NuitkaModuleDecodeCeiling | null;
}

const unknownFact = (
  moduleRef: string,
  index: number,
  at: number,
  tag: number,
): NuitkaConstantFact => ({
  moduleRef,
  index,
  sourceOffset: at,
  decoded: "undecoded",
  value: { value_kind: "unknown", tag_hex: byteToHex(tag) },
  repeatsPrevious: false,
  limitations: [],
});

const valueStop = (
  failure: NuitkaConstantValueFailure,
  index: number,
  context: ChunkContext,
  start: number,
): ValueStop => {
  const { moduleRef, declaredCount, part } = context;
  const remaining = declaredCount - index;
  const unknown = (note: string): ValueStop => ({
    note,
    undecoded: unknownFact(moduleRef, index, start, part[start] ?? 0),
    limit: null,
    ceiling: null,
  });
  switch (failure.failure) {
    case "truncated":
      return {
        note: `The constants chunk "${moduleRef}" is truncated at offset ${failure.at}; the remaining ${remaining} declared values are not decoded.`,
        undecoded: null,
        limit: null,
        ceiling: null,
      };
    case "end-tag":
      return {
        note: `The constants chunk "${moduleRef}" reaches its end tag at offset ${failure.at} after ${index} of ${declaredCount} declared values; the remaining ${remaining} are not decoded.`,
        undecoded: null,
        limit: null,
        ceiling: null,
      };
    case "unknown-tag":
      return unknown(
        `The constants chunk "${moduleRef}" stopped at unknown value tag 0x${byteToHex(failure.tag)} at offset ${failure.at}; later values are not decoded.`,
      );
    case "corrupt":
      return unknown(
        `The constants chunk "${moduleRef}" stopped at offset ${failure.at}: ${failure.reason}; later values are not decoded.`,
      );
    case "oversized":
      return {
        note: "",
        undecoded: null,
        limit: {
          parameter: "artifact_limits.nuitka.constant_value_bytes",
          unit: "bytes",
          maximum: context.maxValueBytes,
          required: failure.required,
        },
        ceiling: null,
      };
    case "integer-ceiling":
      return {
        note: "",
        undecoded: null,
        limit: null,
        ceiling: {
          limit: NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
          unit: "digits",
          required: failure.required,
        },
      };
  }
};

const decodeConstantChunk = (
  part: Buffer,
  moduleRef: string,
  budget: ChunkBudget,
): ChunkValues => {
  const limitations: string[] = [];
  const constants: NuitkaConstantFact[] = [];
  let representationBytes = 0;
  const stopped = (
    declaredValueCount: number | null,
    limit: NuitkaModuleDecodeLimit | null = null,
    ceiling: NuitkaModuleDecodeCeiling | null = null,
  ): ChunkValues => ({
    constants,
    partial: true,
    declaredValueCount,
    limitations,
    limit,
    ceiling,
    representationBytes,
  });
  const charge = (
    value: NuitkaConstantValue,
  ): NuitkaModuleDecodeLimit | null => {
    if (!budget.published) return null;
    const required =
      budget.usedRepresentationBytes +
      representationBytes +
      nuitkaConstantRepresentationBytes(value);
    if (required > budget.maxRepresentationBytes)
      return {
        parameter: "artifact_limits.nuitka.representation_bytes",
        unit: "bytes",
        maximum: budget.maxRepresentationBytes,
        required,
      };
    representationBytes = required - budget.usedRepresentationBytes;
    return null;
  };
  if (part.length < NUITKA_CONSTANTS_VALUE_COUNT_BYTES) {
    limitations.push(
      `The constants chunk "${moduleRef}" is truncated before its value count.`,
    );
    return stopped(null);
  }
  const declaredCount = new BinaryReader(part, true, "nuitka").u16(0);
  if (budget.usedConstants + declaredCount > budget.maxConstants)
    return stopped(declaredCount, {
      parameter: "artifact_limits.nuitka.constant_count",
      unit: "count",
      maximum: budget.maxConstants,
      required: budget.usedConstants + declaredCount,
    });
  const context: ChunkContext = {
    moduleRef,
    declaredCount,
    maxValueBytes: budget.maxValueBytes,
    part,
  };
  let cursor = NUITKA_CONSTANTS_VALUE_COUNT_BYTES;
  let skippedPrevious: Kept | undefined;
  for (let index = 0; index < declaredCount; index += 1) {
    const read = budget.published
      ? readNuitkaConstantValue(
          part,
          cursor,
          budget,
          constants[index - 1]?.value,
        )
      : skipNuitkaConstantValue(part, cursor, budget, skippedPrevious);
    if ("failure" in read) {
      const stop = valueStop(read, index, context, cursor);
      if (stop.note !== "") limitations.push(stop.note);
      if (stop.undecoded !== null) {
        const exceeded = charge(stop.undecoded.value);
        if (exceeded !== null) return stopped(declaredCount, exceeded);
        constants.push(stop.undecoded);
      }
      return stopped(declaredCount, stop.limit, stop.ceiling);
    }
    if ("kept" in read) {
      skippedPrevious = read.kept;
      if (read.depthExceeded) {
        limitations.push(
          `The container constant at offset ${cursor} in chunk "${moduleRef}" exceeds the ${budget.maxDepth}-level nesting ceiling (artifact_limits.nuitka.constant_nesting_depth); its values are not published, and the remaining ${declaredCount - index - 1} declared values are not decoded.`,
        );
        return stopped(declaredCount);
      }
      cursor = read.next;
      continue;
    }
    const exceeded = charge(read.value);
    if (exceeded !== null) return stopped(declaredCount, exceeded);
    constants.push({
      moduleRef,
      index,
      sourceOffset: cursor,
      decoded: knownCoverage(
        !read.depthExceeded,
        "container nesting exceeded the constant depth limit",
      ),
      value: read.value,
      repeatsPrevious: read.repeatsPrevious,
      limitations: [],
    });
    if (read.depthExceeded) {
      limitations.push(
        `The container constant at offset ${cursor} in chunk "${moduleRef}" exceeds the ${budget.maxDepth}-level nesting ceiling (artifact_limits.nuitka.constant_nesting_depth); only its kind and element count are kept, and the remaining ${declaredCount - index - 1} declared values are not decoded.`,
      );
      return stopped(declaredCount);
    }
    cursor = read.next;
  }
  const complete: ChunkValues = {
    constants,
    partial: false,
    declaredValueCount: declaredCount,
    limitations,
    limit: null,
    ceiling: null,
    representationBytes,
  };
  if (cursor !== part.length - 1 || part[cursor] !== NUITKA_CONST_TAG.end) {
    limitations.push(
      `${part.length - cursor} bytes remain in the constants chunk "${moduleRef}" after the declared ${declaredCount} values; they are not interpreted.`,
    );
    return { ...complete, partial: true };
  }
  return complete;
};

const chunkKindOf = (name: string): NuitkaChunkFact["kind"] => {
  if (name === NUITKA_BYTECODE_CHUNK_NAME) return "bytecode";
  if (name === NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME) return "global-constants";
  if (name === NUITKA_FILES_CHUNK_NAME) return "files";
  return "constants";
};

const valuesWord = (count: number): string =>
  `${count} value${count === 1 ? "" : "s"}`;

export const decodeNuitkaConstantsBlob = async (
  blob: Buffer,
  options?: NuitkaModuleDecodeOptions,
): Promise<NuitkaModuleDecodeResult> => {
  const crcStatus = crcStatusOf(blob, options?.declaredCrc32);
  const declaredSizeMatches =
    options?.declaredSize === undefined || options.declaredSize === blob.length;

  if (options?.protection === "commercial-data-hiding")
    return unknownResult(
      [
        "The constants blob locator identified a commercial data-hiding marker; the content is never published or decrypted.",
      ],
      "commercial-data-hiding",
      crcStatus,
    );

  if (crcStatus === "mismatch") {
    if (
      !firstChunkNameReadable(blob) &&
      blob.length >= NUITKA_PROTECTION_DIGEST_BYTES
    )
      return unknownResult(
        [
          "A commercial data-hiding marker was identified: the declared CRC32 mismatches and an opaque digest region follows the header; the content is never published or decrypted.",
        ],
        "commercial-data-hiding",
        crcStatus,
      );
    return unknownResult(
      [
        "The declared blob CRC32 does not match the body; the protection state stays unknown and no content is published.",
      ],
      "unknown",
      crcStatus,
    );
  }

  if (options?.protection === "unknown")
    return unknownResult(
      [
        "The constants blob locator could not confirm the blob's protection state; no module or constant content is published.",
      ],
      "unknown",
      crcStatus,
    );

  if (blob.length === 0)
    return unknownResult(
      ["The constants blob is empty; no chunk stream exists."],
      "open-source",
      crcStatus,
    );

  if (commercialInnerMarker(blob))
    return unknownResult(
      [
        "A commercial data-hiding marker was identified behind the header: the inner CRC32 mismatches and an opaque digest region follows; the content is never published or decrypted.",
      ],
      "commercial-data-hiding",
      crcStatus,
    );

  const limits = options?.limits ?? DEFAULT_NUITKA_READER_LIMITS;
  const walk = walkChunkRecords(blob, limits.module_count);
  if (!walk.ok && "limit" in walk)
    return unknownResult(
      [
        "The chunk stream holds more modules than artifact_limits.nuitka.module_count admits; the walk stopped at the allowance and no module or constant facts are published.",
      ],
      "open-source",
      crcStatus,
      walk.limit,
    );
  if (!walk.ok)
    return unknownResult(
      [
        `The chunk stream behind the anchor cannot be fully parsed: ${walk.reason} The chunk count stays unknown and no module or constant facts are published.`,
        ...(declaredSizeMatches
          ? []
          : [
              `The declared constants size ${options?.declaredSize} contradicts the blob length ${blob.length}.`,
            ]),
      ],
      "open-source",
      crcStatus,
    );

  const limitations: string[] = [];
  const listingLimitations: string[] = [];
  const decodingLimitations: string[] = [];
  if (!declaredSizeMatches)
    limitations.push(
      `The declared constants size ${options?.declaredSize} contradicts the blob length ${blob.length}.`,
    );

  let constantsPartial = false;
  const constants: NuitkaConstantFact[] = [];
  let bytecodeChunk: NuitkaBytecodeChunkFact | null = null;
  const chunks: NuitkaChunkFact[] = walk.chunks.map((record) => ({
    name: record.name,
    kind: chunkKindOf(record.name),
    offset: record.partOffset,
    size: record.partSize,
    declaredValueCount: null,
  }));
  const modules = chunks
    .filter((chunk) => chunk.kind === "constants")
    .map((chunk) => chunk.name);
  const partOf = (record: ChunkRecord): Buffer =>
    blob.subarray(record.partOffset, record.partOffset + record.partSize);
  const assembled = (
    limit: NuitkaModuleDecodeLimit | null,
    ceiling: NuitkaModuleDecodeCeiling | null = null,
  ): NuitkaModuleDecodeResult => ({
    moduleListing: "decoded",
    protection: "open-source",
    crcStatus,
    chunkCount: walk.chunks.length,
    modules,
    constants,
    bytecodeChunk,
    chunks,
    constantsPartial,
    limitations,
    listingLimitations,
    decodingLimitations,
    limit,
    ceiling,
  });

  if (modules.length > limits.module_count)
    return assembled({
      parameter: "artifact_limits.nuitka.module_count",
      unit: "count",
      maximum: limits.module_count,
      required: modules.length,
    });

  let usedConstants = 0;
  let retainedRepresentation = options?.retainedRepresentationBytes ?? 0;
  for (const [index, record] of walk.chunks.entries()) {
    const part = partOf(record);
    if (record.name === NUITKA_BYTECODE_CHUNK_NAME) {
      bytecodeChunk = {
        exists: true,
        size: record.partSize,
        codeObjectCount: null,
      };
      limitations.push(
        `The ${NUITKA_BYTECODE_CHUNK_NAME} chunk part declares ${valuesWord(new BinaryReader(part, true, "nuitka").u16(0))} (u16 count); its values are never decoded or published, and the code-object count stays unknown.`,
      );
      continue;
    }
    const kind = chunks[index]!.kind;
    const values = decodeConstantChunk(part, record.name, {
      maxConstants: limits.constant_count,
      usedConstants,
      maxValueBytes: limits.constant_value_bytes,
      maxDepth: limits.constant_nesting_depth,
      maxRepresentationBytes: limits.representation_bytes,
      usedRepresentationBytes: retainedRepresentation,
      published: kind === "constants",
    });
    Object.assign(chunks[index]!, {
      declaredValueCount: values.declaredValueCount,
    });
    limitations.push(...values.limitations);
    decodingLimitations.push(...values.limitations);
    if (values.partial) constantsPartial = true;
    usedConstants += values.declaredValueCount ?? values.constants.length;
    retainedRepresentation += values.representationBytes;
    if (kind === "constants") constants.push(...values.constants);
    else if (
      values.declaredValueCount !== null &&
      values.declaredValueCount > 0
    ) {
      const label =
        kind === "global-constants"
          ? NUITKA_GLOBAL_CONSTANTS_LABEL
          : NUITKA_FILES_CHUNK_NAME;
      const note = `The ${label} chunk declares ${valuesWord(values.declaredValueCount)} that belong to no module; they are not published as constant facts.`;
      limitations.push(note);
      decodingLimitations.push(note);
    }
    if (values.limit !== null) return assembled(values.limit);
    if (values.ceiling !== null) return assembled(null, values.ceiling);
  }

  return assembled(null);
};

/** Constants blob module decoder. Walks the DataComposer chunk stream,
 * lists its modules and decodes constant values into bounded facts. The
 * `.bytecode` chunk only publishes existence and size — its
 * content is never exported (no `.pyc`), containers are reported as
 * kind/count only, and a
 * non-open-source protection never publishes any content.
 *
 * Layout provenance (Nuitka 4.3.5 source, confirmed read-only on real
 * 4.3.5 products): `DataComposer._writeConstantsBlob` writes
 * `[name NUL][u32 size][part]` records with no header and no terminator,
 * `.const` files are processed in sorted name order, and every part is
 * `[u16 value count][values][end tag]` (`_writeConstantStream`). The
 * empty name is the legal `__constants` chunk, so it never ends the
 * stream; the caller bounds the blob (the headerless locator at its last
 * record, the legacy resource at its data entry). A blob carries no module
 * table: a module is a named chunk, whatever the name. Every value is read
 * by `NuitkaConstantValueReader` from the 4.3.5 tag table.
 *
 * Limits bind where their objects come into existence: the chunk walk stops
 * at `module_count`, a chunk that would exceed `constant_count` is never
 * decoded, one value larger than `constant_value_bytes` or one integer
 * beyond its fixed digit ceiling stops its chunk, and
 * `constant_nesting_depth` is the container ceiling. A budget stop is
 * reported as `limit` or `ceiling` for the caller to surface as its
 * structured failure.
 */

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

/** One top-level constant of a module chunk. */
export interface NuitkaConstantFact {
  readonly moduleRef: string;
  readonly index: number;
  readonly sourceOffset: number;
  /** `partial` when a container past the nesting ceiling was not entered;
   * `undecoded` when the value's tag or operand could not be read. */
  readonly decoded: "complete" | "partial" | "undecoded";
  readonly value: NuitkaConstantValue;
  /** True when the blob repeated its previous constant by the `previous`
   * tag instead of storing the value again. */
  readonly repeatsPrevious: boolean;
  readonly limitations: readonly string[];
}

/** One confirmed chunk in the blob, with its blob-relative span,
 * the inventory aggregation input. Only `constants` chunks are modules:
 * the name-based chunks carry values that belong to no module. */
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
  /** `decoded` once every chunk record was walked; value decoding outcomes
   * are carried by each constant fact. */
  readonly moduleListing: "decoded" | "unknown";
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly crcStatus: "verified" | "mismatch" | "absent" | "unverified";
  /** Digit only when the chunk stream used up the bounded blob exactly;
   * never inferred from consumed bytes. */
  readonly chunkCount: number | null;
  /** One module per `constants` chunk, named by the chunk, in chunk order.
   * Nuitka emits no module table: the chunk name is the only module
   * evidence a blob carries, and a module named like any other string is
   * read like every other chunk. */
  readonly modules: readonly string[];
  readonly constants: readonly NuitkaConstantFact[];
  readonly bytecodeChunk: NuitkaBytecodeChunkFact | null;
  /** Confirmed chunk spans for inventory aggregation; empty when the
   * stream cannot be fully parsed. */
  readonly chunks: readonly NuitkaChunkFact[];
  /** True when a constants chunk stopped before all of its declared values
   * were decoded or left bytes uninterpreted, whether or not the stop
   * published a partial row. */
  readonly constantsPartial: boolean;
  /** Ordered union of every note below and the blob-level ones. */
  readonly limitations: readonly string[];
  /** Notes about the module listing, kept once here instead of in every
   * sub-object that used to repeat the whole list. */
  readonly listingLimitations: readonly string[];
  /** Notes about decoded constant values. */
  readonly decodingLimitations: readonly string[];
  /** The adjustable budget the decode stopped at; facts before the stop
   * stay. */
  readonly limit: NuitkaModuleDecodeLimit | null;
  /** The fixed integer digit ceiling the decode stopped at; facts before
   * the stop stay. */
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
  /** Smallest count or size seen beyond `maximum`; a lower bound when the
   * decode stopped without examining further records. */
  readonly required: number;
}

/** The fixed representation ceiling one integer outgrew; no setting raises
 * it. */
export interface NuitkaModuleDecodeCeiling {
  readonly limit: number;
  readonly unit: "digits";
  /** Lower bound of the integer's decimal digit count. */
  readonly required: number;
}

/** The caller's resolved `artifact_limits.nuitka` fields. */
export interface NuitkaModuleDecodeLimits {
  readonly module_count: number;
  readonly constant_count: number;
  readonly constant_value_bytes: number;
  readonly constant_nesting_depth: number;
  /** The published representation of every module constant, a repeated value
   * counted again each time it is published, on top of what the caller
   * already retained under the same allowance. */
  readonly representation_bytes: number;
}

export interface NuitkaModuleDecodeOptions {
  readonly declaredCrc32?: number;
  readonly declaredSize?: number;
  /** The locator's protection decision. A non-open-source blob publishes no
   * content: the decoder keeps the owning stage's uncertainty instead of
   * reinterpreting a header the locator refused. */
  readonly protection?: NuitkaModuleDecodeResult["protection"];
  /** The documented defaults apply when absent. */
  readonly limits?: NuitkaModuleDecodeLimits;
  /** Bytes the caller already retained under `representation_bytes`, such
   * as member paths; the constants share the allowance with them. */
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

/** Chunks that are never modules: `.bytecode`, `.files` and the
 * empty-named global chunk. Every other chunk names a module. */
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

/** A legal first chunk name can be read at the blob start; its absence
 * together with a CRC mismatch identifies the commercial marker. A leading
 * NUL means no readable name: the commercial data-hiding shape validated
 * against real artifacts starts with the opaque digest, never with a
 * chunk name, so this stays the marker's first test. */
const firstChunkNameReadable = (blob: Buffer): boolean => {
  if (blob.length === 0 || blob[0] === 0) return false;
  const nul = blob.indexOf(0);
  return nul > 0 && nul <= NUITKA_CONSTANTS_CHUNK_NAME_LIMIT;
};

const COMMERCIAL_INNER_HEADER_BYTES = NUITKA_U32_SIZE * 2;

/**
 * Inner-header commercial marker: even when the caller-supplied
 * header CRC is correct, a body that itself opens with a `[u32 crc32]
 * [u32 size]` header whose CRC mismatches and that is followed by
 * at least the digest width of opaque bytes is the commercial data-hiding
 * shape; its content is never published. The exact inner-size match and
 * the CRC mismatch together keep legacy chunk-stream bodies out of this
 * branch.
 */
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

/**
 * Chunk-chain walk over the bounded blob: names bounded and unique, the
 * empty `__constants` name included; sizes at least a value count plus an
 * end tag and inside the blob. Nuitka writes no terminator, so the walk
 * must use up the blob exactly: bytes that are not a record mean the
 * span does not end where the chunk stream ends, and the stream counts
 * as unparseable (`chunk_count=null`) with nothing published. The walk
 * stops at `module_count` modules: one record more than the modules plus
 * the non-module chunks proves the budget is exceeded without
 * materializing the rest of the records.
 */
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
    // Names are source bytes first: strict decoding keeps a malformed name
    // unknown instead of publishing U+FFFD, and uniqueness compares the
    // stored bytes so two different malformed names never collapse into one.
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

/** The constant facts one chunk may add: the `constant_count` budget with
 * what earlier chunks already used, the per-value ceilings, and the bytes
 * the published representation may take. */
interface ChunkBudget extends NuitkaConstantValueBudget {
  /** `constant_count` itself. */
  readonly maxConstants: number;
  /** Constant facts decoded from earlier chunks. */
  readonly usedConstants: number;
  /** `representation_bytes` itself. */
  readonly maxRepresentationBytes: number;
  /** Representation earlier chunks published and the caller retained. */
  readonly usedRepresentationBytes: number;
  /** Whether this chunk's constants are published as module facts. */
  readonly published: boolean;
}

interface ChunkValues {
  readonly constants: NuitkaConstantFact[];
  readonly partial: boolean;
  readonly declaredValueCount: number | null;
  readonly limitations: string[];
  readonly limit: NuitkaModuleDecodeLimit | null;
  readonly ceiling: NuitkaModuleDecodeCeiling | null;
  /** Representation bytes of the constants published from this chunk. */
  readonly representationBytes: number;
}

interface ChunkContext {
  readonly moduleRef: string;
  readonly declaredCount: number;
  readonly maxValueBytes: number;
  /** The chunk part: an undecoded fact takes its tag from the value's start. */
  readonly part: Buffer;
}

/** How a value read stopped its chunk: the note that explains the stop and
 * the undecoded fact it publishes, or the allowance that ran out. */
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
  // The fact is the value that could not be read, at its own start with
  // its own tag; the note names what inside it stopped the read.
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

/** Reads the `[u16 count][values][end tag]` part of one chunk and publishes
 * its top-level constants. Elements of a container are counted, never
 * published. A stop keeps the facts read before it. */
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
  /** The allowance a published fact would exceed, or null once it is
   * charged. A value the blob repeats through `previous` is published in
   * full again, so it spends the representation budget again. */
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
  // constant_count binds before the values are decoded, never after the
  // whole chunk became facts.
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
  // A chunk whose values belong to no module publishes no constant facts, so
  // it is walked for stream position only. The kept slot is still threaded:
  // a `previous` tag repeats the shape before it, never a payload this walk
  // would have to materialize.
  let skippedPrevious: Kept | undefined;
  for (let index = 0; index < declaredCount; index += 1) {
    // The slot before this value is what a `previous` tag repeats.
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
        // No fact is kept here, so the note names the walk, not a row.
        limitations.push(
          `The container constant at offset ${cursor} in chunk "${moduleRef}" exceeds the ${budget.maxDepth}-level nesting ceiling (artifact_limits.nuitka.constant_nesting_depth); its values are not published, and the remaining ${declaredCount - index - 1} declared values are not decoded.`,
        );
        return stopped(declaredCount);
      }
      cursor = read.next;
      continue;
    }
    // The representation is charged before the fact is kept.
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
  // The end tag closes the value list; anything else after the declared
  // values is not interpreted.
  if (cursor !== part.length - 1 || part[cursor] !== NUITKA_CONST_TAG.end) {
    limitations.push(
      `${part.length - cursor} bytes remain in the constants chunk "${moduleRef}" after the declared ${declaredCount} values; they are not interpreted.`,
    );
    return { ...complete, partial: true };
  }
  return complete;
};

/** Only `constants` chunks are modules; the name-based chunks carry
 * values that belong to no module. */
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

  // The locator owns the protection decision: a commercial marker is never
  // published even before the CRC branch runs.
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

  // The locator owns the protection decision: a header whose declared size
  // contradicts the resource body keeps protection unknown even though the
  // CRC matches, so its chunk bytes are never published as open-source.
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
      // `crcStatus` describes the caller-supplied outer CRC, which is intact
      // here; the inner mismatch stays in the note above.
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

  // Blob-level notes plus the two grouped sets; `limitations` is their
  // ordered union, so every note is published from one owner.
  const limitations: string[] = [];
  const listingLimitations: string[] = [];
  const decodingLimitations: string[] = [];
  if (!declaredSizeMatches)
    limitations.push(
      `The declared constants size ${options?.declaredSize} contradicts the blob length ${blob.length}.`,
    );

  // A chunk can stop before its declared values are all decoded (bytes
  // left after the declared values) without publishing a partial row; the
  // status must not read as complete.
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
  // A module is a named `constants` chunk, listed in chunk order.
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

  // module_count admits the modules the inventory would list, one per
  // constants chunk, and that is decided before any value is decoded.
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
      // Existence and size only. The part opens with a u16 count of
      // Nuitka blob-spec values rather than code objects, so the
      // code-object count stays unknown; the content is never published
      // and no `.pyc` is produced.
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
    // Every decoded chunk spends the constant budget, published or not, and
    // every published constant the representation budget.
    usedConstants += values.declaredValueCount ?? values.constants.length;
    retainedRepresentation += values.representationBytes;
    if (kind === "constants") constants.push(...values.constants);
    else if (
      values.declaredValueCount !== null &&
      values.declaredValueCount > 0
    ) {
      // Name-based chunks belong to no module: their values would dangle
      // in the module aggregation, so only the fact is published.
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

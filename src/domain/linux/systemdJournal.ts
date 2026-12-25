import { flagNames } from "../../kernel/flagNames.js";
import type { systemdJournalMetadataSchema } from "../formatMetadata/androidAndSystemMetadata.js";
import type { ReadonlySchemaOutput } from "../formatMetadata/primitives.js";
import { BinaryReader } from "../binaryContainer.js";
import { ok, err, type Result } from "../result.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";

const JOURNAL_SIGNATURE = "LPKSHHRH";
const JOURNAL_SIGNATURE_BYTES = 8;
const JOURNAL_HEADER_BYTES = 272;
const JOURNAL_HEADER_MIN_BYTES = 208;
const JOURNAL_HEADER_SIZE_PROBE_BYTES = 96;
const JOURNAL_OBJECT_ALIGNMENT = 8;
const JOURNAL_OBJECT_HEADER_BYTES = 16;
export const JOURNAL_INLINE_OBJECT_LIMIT = 32;

const INCOMPATIBLE_FLAGS = new Map<number, string>([
  [1 << 0, "compressed-xz"],
  [1 << 1, "compressed-lz4"],
  [1 << 2, "keyed-hash"],
  [1 << 3, "compressed-zstd"],
  [1 << 4, "compact"],
]);
const INCOMPATIBLE_FLAGS_KNOWN = [...INCOMPATIBLE_FLAGS.keys()].reduce(
  (known, bit) => known | bit,
  0,
);
const COMPATIBLE_TAIL_ENTRY_BOOT_ID = 1 << 1;
const COMPATIBLE_FLAGS = new Map<number, string>([
  [1 << 0, "sealed"],
  [COMPATIBLE_TAIL_ENTRY_BOOT_ID, "tail-entry-boot-id"],
  [1 << 2, "sealed-continuous"],
]);
const OBJECT_FLAG_NAMES = new Map<number, string>([
  [1 << 0, "compressed-xz"],
  [1 << 1, "compressed-lz4"],
  [1 << 2, "compressed-zstd"],
]);
const OBJECT_TYPE_MASK = 0xff;
const OBJECT_COMPRESSED_MASK = 0x07;

const OBJECT_TYPES = new Map<number, string>([
  [0, "unused"],
  [1, "data"],
  [2, "field"],
  [3, "entry"],
  [4, "data-hash-table"],
  [5, "field-hash-table"],
  [6, "entry-array"],
  [7, "tag"],
]);

const JOURNAL_STATES = new Map<number, string>([
  [0, "offline"],
  [1, "online"],
  [2, "archived"],
]);

const HEADER = {
  compatibleFlags: 8,
  incompatibleFlags: 12,
  state: 16,
  fileId: 24,
  machineId: 40,
  tailEntryBootId: 56,
  seqnumId: 72,
  headerSize: 88,
  arenaSize: 96,
  dataHashTableOffset: 104,
  dataHashTableSize: 112,
  fieldHashTableOffset: 120,
  fieldHashTableSize: 128,
  tailObjectOffset: 136,
  nObjects: 144,
  nEntries: 152,
  tailEntrySeqnum: 160,
  headEntrySeqnum: 168,
  entryArrayOffset: 176,
  headEntryRealtime: 184,
  tailEntryRealtime: 192,
  tailEntryMonotonic: 200,
  nData: 208,
  nFields: 216,
  nTags: 224,
  nEntryArrays: 232,
  dataHashChainDepth: 240,
  fieldHashChainDepth: 248,
  tailEntryArrayOffset: 256,
  tailEntryArrayNEntries: 260,
  tailEntryOffset: 264,
} as const;

const UNREAD_HEADER_FIELDS: readonly string[] = [
  "arena_size",
  "data_hash_table_offset",
  "data_hash_table_size",
  "field_hash_table_offset",
  "field_hash_table_size",
  "tail_object_offset",
  "n_objects",
  "n_entries",
  "tail_entry_seqnum",
  "head_entry_seqnum",
  "entry_array_offset",
  "head_entry_realtime",
  "tail_entry_realtime",
  "tail_entry_monotonic",
];

export type JournalMetadata = ReadonlySchemaOutput<
  typeof systemdJournalMetadataSchema
>;
export type JournalHeaderFacts = JournalMetadata["header"];
export type JournalObjectHeader = JournalMetadata["object_headers"][number];

export interface JournalInventory {
  readonly metadata: JournalMetadata;
  readonly limitations: readonly string[];
}

const failure = (
  message: string,
  boundary?: RegionDecodeFailure["boundary"],
): RegionDecodeFailure => ({
  kind: "malformed",
  message,
  ...(boundary === undefined ? {} : { boundary }),
});

const unsupported = (message: string): RegionDecodeFailure => ({
  kind: "unsupported",
  message,
});

const readId128 = (bytes: Uint8Array, offset: number): string =>
  Buffer.from(bytes.subarray(offset, offset + 16)).toString("hex");

const align8 = (value: number): number =>
  Math.ceil(value / JOURNAL_OBJECT_ALIGNMENT) * JOURNAL_OBJECT_ALIGNMENT;

const hasJournalSignature = (prefix: Uint8Array): boolean =>
  prefix.length >= JOURNAL_SIGNATURE_BYTES &&
  Buffer.from(prefix.subarray(0, JOURNAL_SIGNATURE_BYTES)).toString(
    "latin1",
  ) === JOURNAL_SIGNATURE;

const isUsableHeaderSize = (declared: bigint, fileBytes: number): boolean =>
  declared >= BigInt(JOURNAL_HEADER_MIN_BYTES) &&
  declared % BigInt(JOURNAL_OBJECT_ALIGNMENT) === 0n &&
  declared <= BigInt(fileBytes);

const isCutJournalSignature = (bytes: Uint8Array, fileSize: number): boolean =>
  bytes.length > 0 &&
  bytes.length === fileSize &&
  fileSize < JOURNAL_SIGNATURE_BYTES &&
  JOURNAL_SIGNATURE.startsWith(Buffer.from(bytes).toString("latin1"));

export const hasSystemdJournalHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  hasJournalSignature(prefix) || isCutJournalSignature(prefix, fileSize);

const journalFields = (bytes: Uint8Array, length = bytes.byteLength) =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, length),
    true,
    "systemd-journal",
  );

const readUint64 = (
  view: BinaryReader,
  offset: number,
  field: string,
  overflowed: string[],
): number => {
  const value = view.word(offset, 64);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    overflowed.push(field);
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(value);
};

const readState = (view: BinaryReader): string =>
  JOURNAL_STATES.get(view.bytes[HEADER.state]!) ??
  `unknown-${String(view.bytes[HEADER.state]!)}`;

const readHeaderProbeFacts = (view: BinaryReader) => {
  const { bytes } = view;
  const compatibleFlags = view.u32(HEADER.compatibleFlags);
  const incompatibleFlags = view.u32(HEADER.incompatibleFlags);
  const hasTailBootId = (compatibleFlags & COMPATIBLE_TAIL_ENTRY_BOOT_ID) !== 0;
  return {
    compatible_flags: compatibleFlags,
    compatible_flag_names: flagNames(compatibleFlags, COMPATIBLE_FLAGS),
    incompatible_flags: incompatibleFlags,
    incompatible_flag_names: flagNames(incompatibleFlags, INCOMPATIBLE_FLAGS),
    file_id: readId128(bytes, HEADER.fileId),
    machine_id: readId128(bytes, HEADER.machineId),
    tail_entry_boot_id: hasTailBootId
      ? readId128(bytes, HEADER.tailEntryBootId)
      : null,
    boot_id: hasTailBootId ? null : readId128(bytes, HEADER.tailEntryBootId),
    seqnum_id: readId128(bytes, HEADER.seqnumId),
    state: readState(view),
  };
};

const unanchoredHeader = (
  view: BinaryReader,
  declaredHeaderSize: number,
): JournalHeaderFacts => ({
  ...readHeaderProbeFacts(view),
  header_size: declaredHeaderSize,
  arena_size: 0,
  data_hash_table_offset: 0,
  data_hash_table_size: 0,
  field_hash_table_offset: 0,
  field_hash_table_size: 0,
  tail_object_offset: 0,
  n_objects: 0,
  n_entries: 0,
  tail_entry_seqnum: 0,
  head_entry_seqnum: 0,
  entry_array_offset: 0,
  head_entry_realtime: 0,
  tail_entry_realtime: 0,
  tail_entry_monotonic: 0,
  n_data: null,
  n_fields: null,
  n_tags: null,
  n_entry_arrays: null,
  data_hash_chain_depth: null,
  field_hash_chain_depth: null,
  tail_entry_array_offset: null,
  tail_entry_array_n_entries: null,
  tail_entry_offset: null,
  // Every numeric declaration above is unread, not zero: the probe stopped
  // before them, so callers must not read these as observed values.
  unread_fields: UNREAD_HEADER_FIELDS,
  overflowed_fields: [],
});

const readHeaderFacts = (
  view: BinaryReader,
  declaredHeaderSize: number,
): JournalHeaderFacts => {
  const overflowed: string[] = [];
  const u64 = (offset: number, field: string): number =>
    readUint64(view, offset, field, overflowed);
  const covers = (offset: number, size: number): boolean =>
    declaredHeaderSize >= offset + size;
  const optional = (offset: number, size: number, field: string) =>
    covers(offset, size) ? u64(offset, field) : null;
  return {
    ...readHeaderProbeFacts(view),
    header_size: declaredHeaderSize,
    arena_size: u64(HEADER.arenaSize, "arena_size"),
    data_hash_table_offset: u64(
      HEADER.dataHashTableOffset,
      "data_hash_table_offset",
    ),
    data_hash_table_size: u64(HEADER.dataHashTableSize, "data_hash_table_size"),
    field_hash_table_offset: u64(
      HEADER.fieldHashTableOffset,
      "field_hash_table_offset",
    ),
    field_hash_table_size: u64(
      HEADER.fieldHashTableSize,
      "field_hash_table_size",
    ),
    tail_object_offset: u64(HEADER.tailObjectOffset, "tail_object_offset"),
    n_objects: u64(HEADER.nObjects, "n_objects"),
    n_entries: u64(HEADER.nEntries, "n_entries"),
    tail_entry_seqnum: u64(HEADER.tailEntrySeqnum, "tail_entry_seqnum"),
    head_entry_seqnum: u64(HEADER.headEntrySeqnum, "head_entry_seqnum"),
    entry_array_offset: u64(HEADER.entryArrayOffset, "entry_array_offset"),
    head_entry_realtime: u64(HEADER.headEntryRealtime, "head_entry_realtime"),
    tail_entry_realtime: u64(HEADER.tailEntryRealtime, "tail_entry_realtime"),
    tail_entry_monotonic: u64(
      HEADER.tailEntryMonotonic,
      "tail_entry_monotonic",
    ),
    n_data: optional(HEADER.nData, 8, "n_data"),
    n_fields: optional(HEADER.nFields, 8, "n_fields"),
    n_tags: optional(HEADER.nTags, 8, "n_tags"),
    n_entry_arrays: optional(HEADER.nEntryArrays, 8, "n_entry_arrays"),
    data_hash_chain_depth: optional(
      HEADER.dataHashChainDepth,
      8,
      "data_hash_chain_depth",
    ),
    field_hash_chain_depth: optional(
      HEADER.fieldHashChainDepth,
      8,
      "field_hash_chain_depth",
    ),
    tail_entry_array_offset: covers(HEADER.tailEntryArrayOffset, 4)
      ? view.u32(HEADER.tailEntryArrayOffset)
      : null,
    tail_entry_array_n_entries: covers(HEADER.tailEntryArrayNEntries, 4)
      ? view.u32(HEADER.tailEntryArrayNEntries)
      : null,
    tail_entry_offset: optional(HEADER.tailEntryOffset, 8, "tail_entry_offset"),
    unread_fields: [],
    overflowed_fields: overflowed,
  };
};

const describeObjectType = (raw: number): string => {
  const type = raw & OBJECT_TYPE_MASK;
  return OBJECT_TYPES.get(type) ?? `unknown-${String(type)}`;
};

type ScanPhase = "header" | "objects" | "skipping" | "closed";

class JournalScanner {
  readonly #fileBytes: number;
  readonly #objectHeaderStart: number;
  readonly #headerBytes = new Uint8Array(JOURNAL_HEADER_BYTES);
  #headerTarget = JOURNAL_HEADER_SIZE_PROBE_BYTES;
  #receivedBytes = 0;
  #headerFilled = 0; // not-an-allowance: cursor over the header bytes already read.
  #phase: ScanPhase = "header";
  #resolvingProbe = true;

  #offset = 0;
  #skipRemaining = 0; // not-an-allowance: bytes still to skip, not a resource allowance.
  readonly #objectHeader = new Uint8Array(JOURNAL_OBJECT_HEADER_BYTES);
  #objectHeaderFilled = 0;
  #cutObjectHeader: { offset: number; availableBytes: number } | undefined;

  #header: JournalHeaderFacts | null = null;
  #refusal: RegionDecodeFailure | null = null;
  readonly #objectHeaders: JournalObjectHeader[] = [];
  readonly #typeCounts = new Map<string, number>();
  readonly #limitations: string[] = [];
  #objectCount = 0;
  #validCount = 0;
  #truncatedCount = 0;
  #unknownTypeCount = 0;
  #compressedCount = 0;
  #overflowedObjectCount = 0;
  #undersizedObjectCount = 0;
  #tailReached = false;
  #emptyChainDeclared = false;
  #outsideArenaCount = 0;
  #lastObjectEnd = 0;
  #arenaEnd: number | null = null;
  #tailObjectOffset: bigint | null = null;

  constructor(fileBytes: number, objectHeaderStart: number) {
    this.#fileBytes = fileBytes;
    this.#objectHeaderStart = objectHeaderStart;
    this.#lastObjectEnd = 0;
  }

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    this.#receivedBytes += chunk.length;
    let index = 0;
    while (index < chunk.length) {
      if (this.#phase === "closed") return ok(undefined);
      if (this.#phase === "header") {
        index = this.#consumeHeader(chunk, index);
      } else if (this.#phase === "skipping") {
        const take = Math.min(this.#skipRemaining, chunk.length - index);
        this.#skipRemaining -= take;
        index += take;
        if (this.#skipRemaining === 0) this.#phase = "objects";
      } else {
        const take = Math.min(
          JOURNAL_OBJECT_HEADER_BYTES - this.#objectHeaderFilled,
          chunk.length - index,
        );
        this.#objectHeader.set(
          chunk.subarray(index, index + take),
          this.#objectHeaderFilled,
        );
        this.#objectHeaderFilled += take;
        index += take;
        if (this.#objectHeaderFilled === JOURNAL_OBJECT_HEADER_BYTES) {
          this.#objectHeaderFilled = 0;
          this.#acceptObjectHeader();
        }
      }
    }
    return ok(undefined);
  }

  #consumeHeader(chunk: Uint8Array, index: number): number {
    let cursor = index;
    for (;;) {
      const take = Math.min(
        this.#headerTarget - this.#headerFilled,
        chunk.length - cursor,
      );
      this.#headerBytes.set(
        chunk.subarray(cursor, cursor + take),
        this.#headerFilled,
      );
      this.#headerFilled += take;
      cursor += take;
      if (this.#headerFilled < this.#headerTarget) return cursor;
      if (this.#resolvingProbe) {
        this.#resolvingProbe = false;
        this.#resolveHeaderTarget();
        if (this.#header !== null || this.#refusal !== null) return cursor;
        if (this.#headerTarget > this.#headerFilled) continue;
        this.#finishHeader();
        return cursor;
      }
      this.#finishHeader();
      return cursor;
    }
  }

  #resolveHeaderTarget(): void {
    const view = journalFields(
      this.#headerBytes,
      JOURNAL_HEADER_SIZE_PROBE_BYTES,
    );
    const declared = view.word(HEADER.headerSize, 64);
    if (!isUsableHeaderSize(declared, this.#fileBytes)) {
      this.#limitations.push(
        `the header declares header_size ${declared.toString()}, which is not an aligned ${String(JOURNAL_HEADER_MIN_BYTES)}-byte-or-longer offset inside the ${String(this.#fileBytes)}-byte file; object headers were not walked`,
      );
      this.#header = unanchoredHeader(
        view,
        declared > BigInt(Number.MAX_SAFE_INTEGER)
          ? Number.MAX_SAFE_INTEGER
          : Number(declared),
      );
      this.#phase = "closed";
      return;
    }
    this.#headerTarget = Math.min(Number(declared), JOURNAL_HEADER_BYTES);
  }

  #finishHeader(): void {
    const view = journalFields(this.#headerBytes, this.#headerTarget);
    const declared = readUint64(view, HEADER.headerSize, "header_size", []);
    const header = readHeaderFacts(view, declared);
    this.#header = header;
    this.#arenaEnd =
      header.unread_fields.length === 0 &&
      !header.overflowed_fields.includes("arena_size")
        ? declared + header.arena_size
        : null;
    const rawTailObjectOffset = view.word(HEADER.tailObjectOffset, 64);
    this.#offset = declared;
    this.#lastObjectEnd = declared;
    this.#emptyChainDeclared =
      header.n_objects === 0 && rawTailObjectOffset === 0n;
    this.#tailObjectOffset =
      this.#emptyChainDeclared || rawTailObjectOffset === 0n
        ? null
        : rawTailObjectOffset;
    const unmodeledHeaderBytes = declared - JOURNAL_HEADER_BYTES;
    if (unmodeledHeaderBytes > 0)
      this.#limitations.push(
        `the header declares ${String(declared)} bytes; ${String(unmodeledHeaderBytes)} byte(s) after the modeled ${String(JOURNAL_HEADER_BYTES)}-byte header were not interpreted`,
      );
    const unknownFlags = header.incompatible_flags & ~INCOMPATIBLE_FLAGS_KNOWN;
    if (unknownFlags !== 0) {
      this.#refusal = unsupported(
        `the header sets incompatible flag bit(s) 0x${unknownFlags.toString(16)} outside the known set, so its object layout is not one this reader can interpret`,
      );
      this.#phase = "closed";
      return;
    }
    if (header.overflowed_fields.length > 0)
      this.#limitations.push(
        `header field(s) ${header.overflowed_fields.join(", ")} declare a value above 2^53-1 and are reported as ${String(Number.MAX_SAFE_INTEGER)}`,
      );
    this.#skipRemaining = declared - this.#headerTarget;
    this.#phase = this.#skipRemaining > 0 ? "skipping" : "objects";
  }

  #acceptObjectHeader(): void {
    const offset = this.#offset;
    if (this.#emptyChainDeclared) {
      this.#phase = "closed";
      return;
    }
    if (
      this.#tailObjectOffset !== null &&
      BigInt(offset) > this.#tailObjectOffset
    ) {
      this.#limitations.push(
        `the object chain continues past the declared tail object at ${this.#tailObjectOffset.toString()}; later objects are not inspected`,
      );
      this.#phase = "closed";
      return;
    }
    if (offset + JOURNAL_OBJECT_HEADER_BYTES > this.#fileBytes) {
      this.#phase = "closed";
      return;
    }
    const view = journalFields(this.#objectHeader);
    const rawType = view.bytes[0]!;
    const flags = view.bytes[1]!;
    const declaredSize = view.word(8, 64);
    const type = describeObjectType(rawType);
    const sizeOverflowed = declaredSize > BigInt(Number.MAX_SAFE_INTEGER);
    const object: JournalObjectHeader = {
      offset,
      type,
      raw_type: rawType,
      flags,
      flag_names: flagNames(flags, OBJECT_FLAG_NAMES),
      size: sizeOverflowed ? Number.MAX_SAFE_INTEGER : Number(declaredSize),
      size_overflowed: sizeOverflowed,
      compressed: (flags & OBJECT_COMPRESSED_MASK) !== 0,
    };
    if (sizeOverflowed) this.#overflowedObjectCount += 1;
    const index = this.#objectCount;
    this.#objectCount += 1;
    this.#typeCounts.set(type, (this.#typeCounts.get(type) ?? 0) + 1);
    if (!OBJECT_TYPES.has(rawType & OBJECT_TYPE_MASK))
      this.#unknownTypeCount += 1;
    if (object.compressed) this.#compressedCount += 1;
    if (index >= this.#objectHeaderStart) {
      if (this.#objectHeaders.length < JOURNAL_INLINE_OBJECT_LIMIT)
        this.#objectHeaders.push(object);
    }

    if (declaredSize < BigInt(JOURNAL_OBJECT_HEADER_BYTES)) {
      this.#undersizedObjectCount += 1;
      this.#phase = "closed";
      return;
    }
    if (declaredSize > BigInt(this.#fileBytes - offset)) {
      this.#truncatedCount += 1;
      this.#phase = "closed";
      return;
    }
    if (
      this.#arenaEnd !== null &&
      offset + Number(declaredSize) > this.#arenaEnd
    ) {
      this.#outsideArenaCount += 1;
      this.#phase = "closed";
      return;
    }
    this.#validCount += 1;
    this.#lastObjectEnd = offset + Number(declaredSize);
    if (
      this.#tailObjectOffset !== null &&
      BigInt(offset) === this.#tailObjectOffset
    ) {
      this.#tailReached = true;
      this.#phase = "closed";
      return;
    }
    const nextOffset = align8(this.#lastObjectEnd);
    if (nextOffset + JOURNAL_OBJECT_HEADER_BYTES > this.#fileBytes) {
      const remaining = this.#fileBytes - nextOffset;
      this.#cutObjectHeader = {
        offset: remaining >= 0 ? nextOffset : this.#fileBytes,
        availableBytes: Math.max(0, remaining),
      };
      this.#phase = "closed";
      return;
    }
    this.#skipRemaining = nextOffset - offset - JOURNAL_OBJECT_HEADER_BYTES;
    this.#offset = nextOffset;
    this.#phase = this.#skipRemaining > 0 ? "skipping" : "objects";
  }

  finish(): Result<JournalInventory, RegionDecodeFailure> {
    const observed = this.#headerBytes.subarray(0, this.#headerFilled);
    if (isCutJournalSignature(observed, this.#fileBytes))
      return err({
        kind: "truncated",
        message: `journal ends inside its 8-byte "LPKSHHRH" signature after ${String(observed.length)} bytes`,
        extent: {
          availableBytes: observed.length,
          requiredBytes: JOURNAL_SIGNATURE_BYTES,
        },
      });
    if (!hasJournalSignature(observed))
      return err(failure('file does not begin with the "LPKSHHRH" signature'));
    if (this.#refusal !== null) return err(this.#refusal);
    const header = this.#header;
    if (this.#fileBytes < JOURNAL_HEADER_MIN_BYTES || header === null) {
      const availableBytes = Math.min(this.#fileBytes, this.#receivedBytes);
      const requiredBytes = Math.max(
        JOURNAL_HEADER_MIN_BYTES,
        this.#headerTarget,
      );
      return err({
        kind: "truncated",
        message: `journal header needs ${String(requiredBytes)} bytes, but only ${String(availableBytes)} were available`,
        extent: { availableBytes, requiredBytes },
      });
    }
    const tailUnreached =
      !this.#emptyChainDeclared &&
      this.#tailObjectOffset !== null &&
      this.#tailObjectOffset <= BigInt(Number.MAX_SAFE_INTEGER) &&
      !this.#tailReached &&
      Number(this.#tailObjectOffset) >= this.#lastObjectEnd;

    const cutObjectHeader =
      this.#cutObjectHeader ??
      (this.#objectHeaderFilled > 0
        ? {
            offset: this.#fileBytes - this.#objectHeaderFilled,
            availableBytes: this.#objectHeaderFilled,
          }
        : undefined);
    if (header.header_size > 0) {
      if (
        cutObjectHeader !== undefined &&
        (tailUnreached || header.n_objects > this.#objectCount)
      )
        this.#limitations.push(
          `the object chain ends before the next 16-byte object header at byte offset ${String(cutObjectHeader.offset)}: ${String(cutObjectHeader.availableBytes)} of 16 bytes are present`,
        );
      if (this.#objectCount !== header.n_objects)
        this.#limitations.push(
          `the header declares ${String(header.n_objects)} object(s) but the object chain yielded ${String(this.#objectCount)} readable object header(s)`,
        );
      if (this.#truncatedCount > 0)
        this.#limitations.push(
          "the object chain ends at an object whose declared size does not fit the file; its payload is not covered",
        );
      if (this.#undersizedObjectCount > 0)
        this.#limitations.push(
          `${String(this.#undersizedObjectCount)} object(s) declare a size below the 16-byte object header, which is a self-contradictory declaration rather than a file cut short; no bytes of theirs are covered`,
        );
      if (this.#overflowedObjectCount > 0)
        this.#limitations.push(
          `${String(this.#overflowedObjectCount)} object(s) declare a size above 2^53-1 and are reported with that ceiling and \`size_overflowed: true\``,
        );
      if (this.#arenaEnd !== null && this.#arenaEnd > this.#fileBytes)
        this.#limitations.push(
          `the header declares an arena ending at ${String(this.#arenaEnd)}, past the ${String(this.#fileBytes)}-byte file; ${String(this.#arenaEnd - this.#fileBytes)} declared arena byte(s) are absent`,
        );
      if (this.#outsideArenaCount > 0)
        this.#limitations.push(
          `${String(this.#outsideArenaCount)} object(s) declare an extent past the end of the arena the header declares; the object chain stops there`,
        );
      if (tailUnreached)
        this.#limitations.push(
          `the header declares a tail object at ${String(this.#tailObjectOffset)} that the walked chain never reached; the object area is not complete`,
        );
      if (this.#unknownTypeCount > 0)
        this.#limitations.push(
          `${String(this.#unknownTypeCount)} object header(s) declare a type outside the known range`,
        );
      if (this.#compressedCount > 0)
        this.#limitations.push(
          "compressed object payloads are not decompressed, so their field values are not decoded",
        );
      else if (
        header.incompatible_flag_names.some((name) =>
          name.startsWith("compressed-"),
        )
      )
        this.#limitations.push(
          "the header advertises a compression algorithm, but no walked object carries a compression flag, so no payload needed decompression",
        );
    }

    return ok({
      metadata: {
        kind: "systemd-journal",
        header,
        object_count: this.#objectCount,
        valid_object_count: this.#validCount,
        truncated_object_count: this.#truncatedCount,
        unknown_type_object_count: this.#unknownTypeCount,
        object_type_counts: [...this.#typeCounts]
          .map(([type, count]) => ({ type, count }))
          .sort((left, right) => (left.type < right.type ? -1 : 1)),
        object_headers: this.#objectHeaders,
        omitted_object_headers: Math.max(
          0,
          this.#objectCount - this.#objectHeaders.length,
        ),
        trailing_bytes: Math.max(
          0,
          this.#fileBytes - align8(this.#lastObjectEnd),
        ),
      },
      limitations: objectPayloadLimitations(this.#limitations),
    });
  }
}

const objectPayloadLimitations = (limitations: readonly string[]) => [
  ...limitations,
  "object payloads are inventoried by header only: fields, entries, entry arrays and hash tables are not decoded, entry times and boot/session filters are not available",
];

export const createJournalDecoder = (
  fileBytes: number,
  objectHeaderStart = 0,
): Result<RegionDecoder<JournalInventory>, RegionDecodeFailure> =>
  Number.isSafeInteger(fileBytes) &&
  fileBytes >= 0 &&
  Number.isSafeInteger(objectHeaderStart) &&
  objectHeaderStart >= 0
    ? ok(new JournalScanner(fileBytes, objectHeaderStart))
    : err(
        failure(
          `file size ${String(fileBytes)} and object header start ${String(objectHeaderStart)} must be non-negative safe integers`,
        ),
      );

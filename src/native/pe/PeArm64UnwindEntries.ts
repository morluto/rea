import { BinaryReader } from "../../domain/binaryContainer.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  PE_ARM64_RUNTIME_FUNCTION_BYTES as ENTRY_BYTES,
  type PeArm64Unwind,
  type PeUnwindEntry,
} from "../../domain/native/peUnwindRanges.js";
import {
  entriesByUnwindTarget,
  entryState,
  issueBit,
  KIND_CHAINED,
  KIND_PRIMARY,
  KIND_UNKNOWN,
  rangeIssues,
  yieldBetweenEntries,
  type UnwindEntries,
  type UnwindSource,
} from "./PeUnwindTable.js";

const FORM_MASK = 0x3;
const FORM_RECORD = 0;
const FORM_PACKED = 1;
const FORM_PACKED_FRAGMENT = 2;
const INSTRUCTION_BYTES = 4;
const HEADER_BYTES = 4;
const WORD_BYTES = 4;
const EXTENDED_HEADER_MASK = 0xffc00000;
const END_OF_CHAINED_SCOPE = 0xe5;

const packedFields = (word: number) => ({
  functionBytes: ((word >>> 2) & 0x7ff) * INSTRUCTION_BYTES,
  regF: (word >>> 13) & 0x7,
  regI: (word >>> 16) & 0xf,
  homesParameters: ((word >>> 20) & 1) === 1,
  cr: (word >>> 21) & 0x3,
  frameBytes: (word >>> 23) * 16,
});

const recordFields = (header: number, extension: number) => {
  const extended = (header & EXTENDED_HEADER_MASK) === 0;
  const epilogs = extended ? extension & 0xffff : (header >>> 22) & 0x1f;
  const packedEpilog = ((header >>> 21) & 1) === 1;
  const codeWords = extended ? (extension >>> 16) & 0xff : header >>> 27;
  const codesAt =
    (extended ? 2 : 1) * HEADER_BYTES +
    (packedEpilog ? 0 : epilogs * WORD_BYTES);
  return {
    functionBytes: (header & 0x3ffff) * INSTRUCTION_BYTES,
    version: (header >>> 18) & 0x3,
    hasHandler: ((header >>> 20) & 1) === 1,
    packedEpilog,
    epilogs,
    codeBytes: codeWords * WORD_BYTES,
    codesAt,
    handlerAt: codesAt + codeWords * WORD_BYTES,
  };
};

interface RecordWords {
  readonly header: number;
  readonly extension: number;
  readonly handler: number;
}

class Arm64Entries implements UnwindEntries {
  readonly kind: Uint8Array;
  readonly issues: Uint16Array;
  readonly #begin: Uint32Array;
  readonly #end: Float64Array;
  readonly #word: Uint32Array;
  readonly #hasRecord: Uint8Array;
  readonly #headerRead: Uint8Array;
  readonly #header: Uint32Array;
  readonly #extension: Uint32Array;
  readonly #handler: Uint32Array;

  constructor(
    readonly count: number,
    private readonly source: UnwindSource,
  ) {
    this.kind = new Uint8Array(count).fill(KIND_UNKNOWN);
    this.issues = new Uint16Array(count);
    this.#begin = new Uint32Array(count);
    this.#end = new Float64Array(count).fill(Number.NaN);
    this.#word = new Uint32Array(count);
    this.#hasRecord = new Uint8Array(count);
    this.#headerRead = new Uint8Array(count);
    this.#header = new Uint32Array(count);
    this.#extension = new Uint32Array(count);
    this.#handler = new Uint32Array(count);
  }

  async decode(bytes: Buffer, signal: AbortSignal | undefined): Promise<void> {
    const reader = new BinaryReader(bytes, true, "pe");
    for (let index = 0; index < this.count; index++) {
      await yieldBetweenEntries(index, signal);
      this.#begin[index] = reader.u32(index * ENTRY_BYTES);
      this.#word[index] = reader.u32(index * ENTRY_BYTES + 4);
    }
    const order = entriesByUnwindTarget(this.#word, ~FORM_MASK);
    for (let position = 0; position < this.count; position++) {
      await yieldBetweenEntries(position, signal);
      await this.#decodeEntry(order[position]!);
    }
    for (let index = 0; index < this.count; index++) {
      await yieldBetweenEntries(index, signal);
      this.issues[index]! |= rangeIssues(
        this.#range(index),
        index === 0 ? undefined : this.#range(index - 1),
      );
    }
  }

  entryAt = (index: number): PeUnwindEntry => {
    const word = this.#word[index]!;
    const end = this.#end[index]!;
    const record = this.#record(index);
    return {
      index,
      begin_rva: hex(this.#begin[index]!),
      end_rva: Number.isNaN(end) ? null : hex(end),
      unwind_rva: (word & FORM_MASK) === FORM_RECORD ? hex(word) : null,
      unwind_version:
        record === undefined
          ? null
          : recordFields(record.header, record.extension).version,
      unwind_flags: null,
      unwind_code_count: null,
      parent: null,
      primary_index: this.kind[index] === KIND_PRIMARY ? index : null,
      ...entryState(this, index),
      arm64: this.#unwind(index, word, record),
    };
  };

  #record(index: number): RecordWords | undefined {
    return this.#hasRecord[index] === 1
      ? {
          header: this.#header[index]!,
          extension: this.#extension[index]!,
          handler: this.#handler[index]!,
        }
      : undefined;
  }

  #range(index: number) {
    return { begin: this.#begin[index]!, end: this.#end[index]! };
  }

  #unwind(
    index: number,
    word: number,
    record: RecordWords | undefined,
  ): PeArm64Unwind {
    const form = word & FORM_MASK;
    if (form === FORM_PACKED || form === FORM_PACKED_FRAGMENT) {
      const fields = packedFields(word);
      return {
        form: "packed",
        unwind_word: hex(word),
        reg_f: fields.regF,
        reg_i: fields.regI,
        homes_parameters: fields.homesParameters,
        cr: fields.cr,
        frame_bytes: fields.frameBytes,
      };
    }
    if (record === undefined || this.#headerRead[index] === 0)
      return { form: "undecoded", unwind_word: hex(word) };
    const fields = recordFields(record.header, record.extension);
    const complete = this.kind[index] !== KIND_UNKNOWN;
    const handler = complete && fields.hasHandler;
    return {
      form: "xdata",
      unwind_word: hex(word),
      has_handler: fields.hasHandler,
      epilog_packed: fields.packedEpilog,
      epilog_scope_count: fields.packedEpilog ? 1 : fields.epilogs,
      packed_epilog_code_index: fields.packedEpilog ? fields.epilogs : null,
      unwind_code_bytes: fields.codeBytes,
      handler_rva: handler ? hex(record.handler) : null,
      handler_data_rva: handler
        ? hex(word + fields.handlerAt + WORD_BYTES)
        : null,
    };
  }

  async #decodeEntry(index: number): Promise<void> {
    const word = this.#word[index]!;
    const form = word & FORM_MASK;
    if (form === FORM_PACKED || form === FORM_PACKED_FRAGMENT) {
      this.#end[index] = this.#begin[index]! + packedFields(word).functionBytes;
      this.kind[index] = form === FORM_PACKED ? KIND_PRIMARY : KIND_CHAINED;
    } else if (form === FORM_RECORD) await this.#decodeRecord(index, word);
    else this.issues[index]! |= issueBit("unwind_form_unknown");
  }

  async #decodeRecord(index: number, rva: number): Promise<void> {
    const header = await this.#u32(rva);
    if (header === undefined) {
      this.issues[index]! |= issueBit("unwind_unmapped");
      return;
    }
    const extended = (header & EXTENDED_HEADER_MASK) === 0;
    const extension = extended ? await this.#u32(rva + HEADER_BYTES) : 0;
    const fields = recordFields(header, extension ?? 0);
    this.#hasRecord[index] = 1;
    this.#header[index] = header;
    this.#extension[index] = extension ?? 0;
    if (fields.version !== 0) {
      this.issues[index]! |= issueBit("unwind_version_unknown");
      return;
    }
    this.#end[index] = this.#begin[index]! + fields.functionBytes;
    if (extension === undefined) {
      this.issues[index]! |= issueBit("unwind_codes_unmapped");
      return;
    }
    this.#headerRead[index] = 1;
    const bytes = fields.handlerAt + (fields.hasHandler ? WORD_BYTES : 0);
    const offset = this.#offset(rva, bytes);
    const first =
      offset === undefined || fields.codeBytes === 0
        ? null
        : await this.source.read(offset + fields.codesAt, 1);
    const handler = fields.hasHandler
      ? await this.#u32(rva + fields.handlerAt)
      : 0;
    if (
      offset === undefined ||
      handler === undefined ||
      (first === null && fields.codeBytes > 0)
    ) {
      this.issues[index]! |= issueBit("unwind_codes_unmapped");
      return;
    }
    this.#handler[index] = handler;
    this.kind[index] =
      first?.[0] === END_OF_CHAINED_SCOPE ? KIND_CHAINED : KIND_PRIMARY;
  }

  #offset(rva: number, bytes: number): number | undefined {
    return this.source.lookup.tryOffset(this.source.base + BigInt(rva), bytes);
  }

  async #u32(rva: number): Promise<number | undefined> {
    const offset = this.#offset(rva, WORD_BYTES);
    const bytes =
      offset === undefined ? null : await this.source.read(offset, WORD_BYTES);
    return bytes === null
      ? undefined
      : new BinaryReader(bytes, true, "pe").u32(0);
  }
}

export const decodeArm64UnwindEntries = async (
  source: UnwindSource,
  bytes: Buffer,
  signal: AbortSignal | undefined,
): Promise<UnwindEntries> => {
  const entries = new Arm64Entries(
    Math.floor(bytes.length / ENTRY_BYTES),
    source,
  );
  await entries.decode(bytes, signal);
  return entries;
};

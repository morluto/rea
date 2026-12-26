import { z } from "zod";

import { bufferView } from "../binaryContainer.js";
import type { Budget } from "../budget.js";
import { decodeLimit } from "../parseFailure.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import type { AbiParameter, AbiType } from "./solidityAbi.js";

const WORD_BYTES = 32;

const rangeSchema = z.strictObject({
  offset: z.int().nonnegative(),
  length: z.int().nonnegative(),
});
const hexSchema = z.string().regex(/^0x(?:[0-9a-f]{2})*$/);

const abiFaultSchema = z.enum([
  "truncated",
  "offset_out_of_bounds",
  "length_exceeds_payload",
  "noncanonical_word",
]);
type AbiFault = z.output<typeof abiFaultSchema>;

export const abiContentSchemas = [
  z.strictObject({
    kind: z.literal("integer"),
    value: z.string().regex(/^-?(?:0|[1-9]\d*)$/),
  }),
  z.strictObject({ kind: z.literal("boolean"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("bytes"), value: hexSchema }),
  z.strictObject({ kind: z.literal("text"), value: z.string() }),
  z.strictObject({ kind: z.literal("invalid_utf8"), value: hexSchema }),
  z.strictObject({
    kind: z.literal("array"),
    length: z.int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("undecoded"), reason: abiFaultSchema }),
] as const;
const abiContentSchema = z.discriminatedUnion("kind", abiContentSchemas);
export type AbiContent = z.output<typeof abiContentSchema>;

const abiRowSchema = z.strictObject({
  path: z.string().min(1),
  type: z.string().min(1),
  range: rangeSchema,
  content: abiContentSchema,
});
export type AbiRow = z.output<typeof abiRowSchema>;

const abiNoteSchema = z.strictObject({
  code: z.enum([
    "nonzero_bytes_padding",
    "missing_bytes_padding",
    "trailing_bytes",
  ]),
  path: z.string().min(1).nullable(),
  range: rangeSchema,
});
type AbiNote = z.output<typeof abiNoteSchema>;

export const abiDecodedShape = {
  status: z.enum(["decoded", "malformed"]),
  values: z.array(abiRowSchema),
  notes: z.array(abiNoteSchema),
};

export interface AbiDecodedParameters {
  readonly status: "decoded" | "malformed";
  readonly values: AbiRow[];
  readonly notes: AbiNote[];
}

const chargeWords = (budget: Budget, words: number): void =>
  budget.charge(words, () => {
    const required = budget.used + words;
    return decodeLimit(
      "evm-abi-payload",
      `The decoded payload needs at least ${String(required)} words. ABI offsets can make many values reuse the same bytes, so a small payload can decode to a much larger result.`,
      { name: "max_decoded_words", maximum: budget.maximum, required },
    );
  });

export const chargeAbiLabel = (budget: Budget, length: number): void =>
  chargeWords(budget, 1 + Math.floor(length / WORD_BYTES));

const hex = (bytes: Buffer): string => `0x${bytes.toString("hex")}`;
const isZero = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const wordContent = (type: AbiType, word: Buffer): AbiContent | undefined => {
  const leftAligned = (size: number): AbiContent | undefined =>
    isZero(word.subarray(size))
      ? { kind: "bytes", value: hex(word.subarray(0, size)) }
      : undefined;
  switch (type.kind) {
    case "uint":
    case "int": {
      const raw = BigInt(hex(word));
      const value = type.kind === "int" ? BigInt.asIntN(256, raw) : raw;
      const narrowed =
        type.kind === "int"
          ? BigInt.asIntN(type.bits, raw)
          : BigInt.asUintN(type.bits, raw);
      return value === narrowed
        ? { kind: "integer", value: value.toString() }
        : undefined;
    }
    case "bool":
      return isZero(word.subarray(0, 31)) && word[31]! <= 1
        ? { kind: "boolean", value: word[31] === 1 }
        : undefined;
    case "address":
      return isZero(word.subarray(0, 12))
        ? { kind: "bytes", value: hex(word.subarray(12)) }
        : undefined;
    case "function":
      return leftAligned(24);
    case "fixed-bytes":
      return leftAligned(type.size);
    default:
      return undefined;
  }
};

class AbiDecoder {
  readonly values: AbiRow[] = [];
  readonly notes: AbiNote[] = [];
  malformed = false;
  #end: number;

  constructor(
    private readonly data: Buffer,
    start: number,
    private readonly budget: Budget,
  ) {
    this.#end = start;
  }

  parameters(
    parameters: readonly AbiParameter[],
    base: number,
    prefix = "",
  ): void {
    let head = base;
    for (const { key, type } of parameters) {
      this.#value(type, `${prefix}${key}`, base, head);
      head += type.headBytes;
    }
  }

  noteTrailingBytes(): void {
    if (!this.malformed && this.#end < this.data.length)
      this.#note("trailing_bytes", null, {
        offset: this.#end,
        length: this.data.length - this.#end,
      });
  }

  #value(type: AbiType, path: string, base: number, head: number): void {
    chargeAbiLabel(this.budget, path.length + type.canonical.length);
    if (!type.dynamic) {
      this.#body(type, path, head);
      return;
    }
    const offset = this.#size(head);
    if (offset === undefined) this.#fault(type, path, "truncated", head);
    else if (offset > this.data.length - base)
      this.#fault(type, path, "offset_out_of_bounds", head);
    else this.#body(type, path, base + offset);
  }

  #body(type: AbiType, path: string, start: number): void {
    switch (type.kind) {
      case "tuple":
        this.parameters(type.components, start, `${path}.`);
        return;
      case "array":
        this.#array(type, path, start);
        return;
      case "bytes":
      case "string":
        this.#bytes(type, path, start);
        return;
      default: {
        const word = this.#word(start);
        if (word === undefined) {
          this.#fault(type, path, "truncated", start);
          return;
        }
        const content = wordContent(type, word);
        if (content === undefined)
          this.#fault(type, path, "noncanonical_word", start);
        else this.#row(type, path, this.#range(start, WORD_BYTES), content);
      }
    }
  }

  #array(
    type: Extract<AbiType, { kind: "array" }>,
    path: string,
    start: number,
  ): void {
    const { element } = type;
    const counted = type.length === null;
    const count = type.length ?? this.#size(start);
    if (count === undefined) {
      this.#fault(type, path, "truncated", start);
      return;
    }
    const base = counted ? start + WORD_BYTES : start;
    const headBytes = count * element.headBytes;
    if (headBytes > this.data.length - base) {
      this.#fault(
        type,
        path,
        counted ? "length_exceeds_payload" : "truncated",
        start,
      );
      return;
    }
    const mark = this.budget.used;
    chargeWords(this.budget, count);
    this.budget.restore(mark);
    this.#row(
      type,
      path,
      { offset: base, length: headBytes },
      { kind: "array", length: count },
    );
    for (let index = 0; index < count; index++)
      this.#value(
        element,
        `${path}[${String(index)}]`,
        base,
        base + index * element.headBytes,
      );
  }

  #bytes(type: AbiType, path: string, start: number): void {
    const length = this.#size(start);
    if (length === undefined) {
      this.#fault(type, path, "truncated", start);
      return;
    }
    const offset = start + WORD_BYTES;
    if (length > this.data.length - offset) {
      this.#fault(type, path, "length_exceeds_payload", start);
      return;
    }
    chargeWords(this.budget, Math.floor(length / WORD_BYTES));
    const end = offset + length;
    this.#padding(path, end, (WORD_BYTES - (length % WORD_BYTES)) % WORD_BYTES);
    const bytes = this.data.subarray(offset, end);
    this.#row(
      type,
      path,
      { offset, length },
      type.kind === "bytes"
        ? { kind: "bytes", value: hex(bytes) }
        : textContent(bytes),
    );
  }

  #padding(path: string, start: number, expected: number): void {
    const range = this.#range(start, expected);
    const end = start + range.length;
    this.#end = Math.max(this.#end, end);
    if (!isZero(this.data.subarray(start, end)))
      this.#note("nonzero_bytes_padding", path, range);
    if (range.length < expected)
      this.#note("missing_bytes_padding", path, range);
  }

  #word(start: number): Buffer | undefined {
    const end = start + WORD_BYTES;
    if (end > this.data.length) return undefined;
    this.#end = Math.max(this.#end, end);
    return this.data.subarray(start, end);
  }

  #size(start: number): number | undefined {
    const word = this.#word(start);
    return word === undefined ? undefined : Number(BigInt(hex(word)));
  }

  #range(start: number, length: number): AbiRow["range"] {
    const offset = Math.min(start, this.data.length);
    return { offset, length: Math.min(length, this.data.length - offset) };
  }

  #note(
    code: AbiNote["code"],
    path: string | null,
    range: AbiNote["range"],
  ): void {
    this.notes.push({ code, path, range });
  }

  #row(
    type: AbiType,
    path: string,
    range: AbiRow["range"],
    content: AbiContent,
  ): void {
    this.values.push({ path, type: type.canonical, range, content });
  }

  #fault(type: AbiType, path: string, reason: AbiFault, start: number): void {
    this.malformed = true;
    this.#row(type, path, this.#range(start, WORD_BYTES), {
      kind: "undecoded",
      reason,
    });
  }
}

const textContent = (bytes: Buffer): AbiContent => {
  try {
    return { kind: "text", value: decodeStrictUtf8(bytes, "preserve") };
  } catch {
    return { kind: "invalid_utf8", value: hex(bytes) };
  }
};

export const decodeAbiParameters = (
  parameters: readonly AbiParameter[],
  data: Uint8Array,
  start: number,
  budget: Budget,
): AbiDecodedParameters => {
  const decoder = new AbiDecoder(bufferView(data), start, budget);
  decoder.parameters(parameters, start);
  decoder.noteTrailingBytes();
  return {
    status: decoder.malformed ? "malformed" : "decoded",
    values: decoder.values,
    notes: decoder.notes,
  };
};

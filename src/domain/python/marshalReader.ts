import { decodeMarshalUtf8 } from "./marshalUtf8.js";
import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { ParseFailureError } from "../parseFailure.js";

const FLAG_REF = 0x80;
const TYPE_INT = 0x69;
const TYPE_LONG = 0x6c;
const TYPE_BYTES = 0x73;
const TYPE_INTERNED = 0x74;
const TYPE_REF = 0x72;
const TYPE_TUPLE = 0x28;
const TYPE_LIST = 0x5b;
const TYPE_UNICODE = 0x75;
const TYPE_ASCII = 0x61;
const TYPE_ASCII_INTERNED = 0x41;
const TYPE_SMALL_TUPLE = 0x29;
const TYPE_SHORT_ASCII = 0x7a;
const TYPE_SHORT_ASCII_INTERNED = 0x5a;

export interface MarshalInt {
  readonly kind: "int";
  readonly value: bigint;
  readonly bits: number;
}

export interface MarshalBytes {
  readonly kind: "bytes";
  readonly value: Buffer;
}

export interface MarshalString {
  readonly kind: "str";
  readonly value: string;
  readonly bytes: number;
  readonly raw: Buffer;
  readonly previewEnd: number;
}

export interface MarshalTuple<V> {
  readonly kind: "tuple";
  readonly items: V[];
}

export interface MarshalList<V> {
  readonly kind: "list";
  readonly items: V[];
}

export type MarshalCoreValue<V> =
  | MarshalInt
  | MarshalBytes
  | MarshalString
  | MarshalTuple<V>
  | MarshalList<V>;

export type MarshalDefect =
  | "truncated"
  | "negative-string-length"
  | "negative-sequence-length"
  | "negative-field"
  | "invalid-utf8"
  | "long-digit-range"
  | "long-not-normalized"
  | "unresolved-reference"
  | "unsupported-type";

export class MarshalDefectError extends ParseFailureError<"malformed"> {
  constructor(
    readonly defect: MarshalDefect,
    format: string,
    message: string,
  ) {
    super({ kind: "malformed", format, detail: message, field: defect });
  }
}

export interface MarshalLimits {
  readonly maxObjects: number;
  readonly maxDepth: number;
  readonly maxStringBytes: number;
  readonly maxSequence?: number;
  readonly maxLongDigits?: number;
}

export type MarshalLimitExceeded =
  | { readonly limit: "objects" | "depth" }
  | {
      readonly limit: "string-bytes" | "long-bytes" | "long-digits";
      readonly amount: number;
    }
  | { readonly limit: "sequence"; readonly amount: number };

export interface MarshalReaderOptions {
  readonly format: string;
  readonly limits: MarshalLimits;
  readonly previewLimit?: number;
  readonly publishContainers: "before-items" | "after-items";
}

export abstract class MarshalReader<V extends { readonly kind: string }> {
  offset = 0;
  depthReached = 0;
  readonly #refs: (V | undefined)[] = [];
  readonly #objects: Budget;
  readonly #reader: BinaryReader;

  constructor(
    readonly bytes: Buffer,
    readonly options: MarshalReaderOptions,
  ) {
    this.#objects = new Budget(options.limits.maxObjects);
    this.#reader = new BinaryReader(bytes, true, "python-marshal");
  }

  get objects(): number {
    return this.#objects.used;
  }

  protected abstract wrap(value: MarshalCoreValue<V>): V;

  protected abstract limitExceeded(exceeded: MarshalLimitExceeded): never;

  protected readExtended(
    type: number,
    _depth: number,
    _slot: number | undefined,
  ): V {
    return this.malformed(
      "unsupported-type",
      `Unsupported marshal type 0x${type.toString(16)}.`,
    );
  }

  protected reservesReference(_type: number): boolean {
    return true;
  }

  protected isAbsent(_value: V): boolean {
    return false;
  }

  protected sequenceItem(_item: V): void {}

  protected sequenceReading(_value: V, _reading: boolean): void {}

  protected malformed(defect: MarshalDefect, message: string): never {
    throw new MarshalDefectError(defect, this.options.format, message);
  }

  readObject(depth: number): V {
    const { limits } = this.options;
    if (!this.#objects.tryCharge(1)) this.limitExceeded({ limit: "objects" });
    if (depth > limits.maxDepth) this.limitExceeded({ limit: "depth" });
    this.depthReached = Math.max(this.depthReached, depth);
    const raw = this.u8();
    const flagged = (raw & FLAG_REF) !== 0;
    const type = raw & ~FLAG_REF;
    if (type === TYPE_REF) return this.readRef();
    const slot =
      flagged && this.reservesReference(type) ? this.#refs.length : undefined;
    if (slot !== undefined) this.#refs.push(undefined);
    const value = this.readTyped(type, depth, slot);
    if (
      slot !== undefined &&
      this.#refs[slot] === undefined &&
      !this.isAbsent(value)
    )
      this.#refs[slot] = value;
    return value;
  }

  readTyped(type: number, depth: number, slot: number | undefined): V {
    switch (type) {
      case TYPE_INT: {
        const value = BigInt(this.i32());
        return this.wrap({ kind: "int", value, bits: smallBitLength(value) });
      }
      case TYPE_LONG:
        return this.wrap({ kind: "int", ...this.long() });
      case TYPE_BYTES:
        return this.wrap({
          kind: "bytes",
          value: this.blob(this.stringLength()),
        });
      case TYPE_INTERNED:
      case TYPE_UNICODE:
        return this.wrap(this.string(this.stringLength(), "utf8"));
      case TYPE_ASCII:
      case TYPE_ASCII_INTERNED:
        return this.wrap(this.string(this.stringLength(), "latin1"));
      case TYPE_SHORT_ASCII:
      case TYPE_SHORT_ASCII_INTERNED:
        return this.wrap(this.string(this.u8(), "latin1"));
      case TYPE_SMALL_TUPLE:
        return this.sequenceValue("tuple", this.u8(), depth, slot);
      case TYPE_TUPLE:
      case TYPE_LIST: {
        const tuple = type === TYPE_TUPLE;
        const count = this.nonNegativeInt32(
          tuple ? "Marshal tuple length" : "Marshal list length",
          "negative-sequence-length",
        );
        return this.sequenceValue(tuple ? "tuple" : "list", count, depth, slot);
      }
      default:
        return this.readExtended(type, depth, slot);
    }
  }

  readRef(): V {
    const index = this.u32();
    const value = this.#refs[index];
    if (value === undefined)
      return this.malformed(
        "unresolved-reference",
        `TYPE_REF index ${index} is missing or still being constructed.`,
      );
    return value;
  }

  protected publish(slot: number | undefined, value: V): void {
    if (slot !== undefined) this.#refs[slot] = value;
  }

  sequenceValue(
    kind: "tuple" | "list",
    count: number,
    depth: number,
    slot: number | undefined,
  ): V {
    const { maxSequence } = this.options.limits;
    if (maxSequence !== undefined && count > maxSequence)
      this.limitExceeded({ limit: "sequence", amount: count });
    const items: V[] = [];
    const value = this.wrap(
      kind === "tuple" ? { kind: "tuple", items } : { kind: "list", items },
    );
    if (this.options.publishContainers === "before-items")
      this.publish(slot, value);
    this.sequenceReading(value, true);
    for (let index = 0; index < count; index += 1) {
      const item = this.readObject(depth + 1);
      this.sequenceItem(item);
      items.push(item);
    }
    this.sequenceReading(value, false);
    return value;
  }

  long(): { value: bigint; bits: number } {
    const count = this.i32();
    const size = Math.abs(count);
    const { maxLongDigits, maxStringBytes } = this.options.limits;
    if (maxLongDigits !== undefined && size > maxLongDigits)
      this.limitExceeded({ limit: "long-digits", amount: size });
    if (size * 2 > maxStringBytes)
      this.limitExceeded({ limit: "long-bytes", amount: size * 2 });
    this.#requireBytes(size * 2, "Marshal long overruns the selected file.");
    const nibbles: number[] = [];
    let carry = 0;
    let carryBits = 0;
    let digit = 0;
    for (let index = 0; index < size; index += 1) {
      digit = this.u16();
      if (digit >= 0x8000)
        this.malformed(
          "long-digit-range",
          "Marshal long digit is out of range.",
        );
      carry |= digit << carryBits;
      carryBits += 15;
      while (carryBits >= 4) {
        nibbles.push(carry & 0xf);
        carry >>>= 4;
        carryBits -= 4;
      }
    }
    if (size > 0 && digit === 0)
      this.malformed("long-not-normalized", "Marshal long is not normalized.");
    if (carryBits > 0) nibbles.push(carry);
    let bits = 0;
    if (size > 0) {
      let top = digit;
      while (top > 0) {
        top >>>= 1;
        bits += 1;
      }
      bits += (size - 1) * 15;
    }
    if (nibbles.length === 0) return { value: 0n, bits: 0 };
    const magnitude = BigInt(
      `0x${nibbles
        .reverse()
        .map((nibble) => nibble.toString(16))
        .join("")}`,
    );
    return { value: count < 0 ? -magnitude : magnitude, bits };
  }

  string(length: number, encoding: "latin1" | "utf8"): MarshalString {
    const bytes = this.blob(length);
    const previewLimit = this.options.previewLimit ?? Infinity;
    if (encoding === "latin1") {
      const value = bytes.toString("latin1");
      return {
        kind: "str",
        value,
        previewEnd: Math.min(length, previewLimit),
        bytes: length,
        raw: bytes.some((byte) => byte > 0x7f)
          ? Buffer.from(value, "utf8")
          : bytes,
      };
    }
    const decoded = decodeMarshalUtf8(bytes, previewLimit);
    if (!decoded.ok)
      return this.malformed(
        "invalid-utf8",
        "Marshal string is not valid UTF-8.",
      );
    return {
      kind: "str",
      value: decoded.value.text,
      previewEnd: decoded.value.prefixEnd,
      bytes: length,
      raw: bytes,
    };
  }

  stringLength(): number {
    return this.nonNegativeInt32(
      "Marshal string length",
      "negative-string-length",
    );
  }

  blob(length: number): Buffer {
    if (length > this.options.limits.maxStringBytes)
      this.limitExceeded({ limit: "string-bytes", amount: length });
    this.#requireBytes(length, "Marshal string overruns the selected file.");
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return Buffer.from(value);
  }

  u8(): number {
    const value = this.bytes[this.offset];
    if (value === undefined)
      return this.malformed(
        "truncated",
        "Marshal stream ended inside an object.",
      );
    this.offset += 1;
    return value;
  }

  #requireBytes(width: number, message: string): void {
    if (this.offset > this.bytes.length - width)
      this.malformed("truncated", message);
  }

  u16(): number {
    this.#requireBytes(2, "Marshal stream ended inside a 16-bit field.");
    const value = this.#reader.u16(this.offset);
    this.offset += 2;
    return value;
  }

  u32(): number {
    return this.i32() >>> 0;
  }

  i32(): number {
    this.#requireBytes(4, "Marshal stream ended inside a 32-bit field.");
    const value = this.#reader.i32(this.offset);
    this.offset += 4;
    return value;
  }

  i64(): bigint {
    this.#requireBytes(8, "Marshal stream ended inside a 64-bit integer.");
    const value = this.#reader.i64(this.offset);
    this.offset += 8;
    return value;
  }

  /** CPython `TYPE_BINARY_FLOAT`: a little-endian IEEE 754 double. */
  f64(): number {
    this.#requireBytes(8, "Marshal stream ended inside a float.");
    const value = this.#reader.f64(this.offset);
    this.offset += 8;
    return value;
  }

  nonNegativeInt32(
    field: string,
    defect: MarshalDefect = "negative-field",
  ): number {
    const value = this.i32();
    if (value < 0) this.malformed(defect, `${field} is negative.`);
    return value;
  }
}

export const smallBitLength = (value: bigint): number => {
  if (value === 0n) return 0;
  const magnitude = value < 0n ? -value : value;
  return magnitude.toString(2).length;
};

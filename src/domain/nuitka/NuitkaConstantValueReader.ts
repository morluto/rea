import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import { invariantViolation } from "../internalInvariant.js";
import { readCodeObject } from "./NuitkaConstantCodeObject.js";
import {
  NUITKA_BYTES_FORMS,
  NUITKA_CODE_KINDS,
  NUITKA_CONTAINER_SHAPES,
  NUITKA_INDEXED_BUILTINS,
  NUITKA_LARGE_INTEGER_SIGNS,
  NUITKA_NAMED_BUILTINS,
  NUITKA_SINGLETON_VALUES,
  NUITKA_SMALL_INTEGER_SIGNS,
  NUITKA_SPECIAL_FLOATS,
  NUITKA_TEXT_FORMS,
  nuitkaFloatPart,
  nuitkaPayloadValue,
  type NuitkaBuiltinReference,
  type NuitkaContainerShape,
  type NuitkaFloatPart,
  type NuitkaIndexedBuiltin,
  type NuitkaIntegerSign,
  type NuitkaPayloadKind,
} from "./NuitkaConstantValueSpec.js";
import {
  ConstantBytes,
  isPublished,
  type Attempt,
  type Failure,
  type Kept,
  type NuitkaConstantValueBudget,
  type NuitkaConstantValueFailure,
  type NuitkaConstantValueRead,
  type Read,
} from "./NuitkaConstantValueRead.js";
import { NUITKA_CONST_TAG } from "./NuitkaWireFormat.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";

export const NUITKA_CONST_INT_MAX_DECIMAL_DIGITS = 1 << 20;

const TAG = NUITKA_CONST_TAG;

type FloatValue = Extract<NuitkaConstantValue, { value_kind: "float" }>;

const DIGITS_PER_BIT = Math.log10(2);

type LeadingDigits =
  | { readonly fits: false; readonly digits: number }
  | {
      readonly fits: true;
      readonly zero: boolean;
      readonly index: number;
      readonly start: number;
      readonly digits: number;
    };

const floatFields = (value: FloatValue): NuitkaFloatPart => ({
  float_value: value.float_value,
  float_bits_hex: value.float_bits_hex,
  float_special: value.float_special,
});

export const readNuitkaConstantValue = (
  part: Buffer,
  offset: number,
  budget: NuitkaConstantValueBudget,
  previous?: NuitkaConstantValue,
): NuitkaConstantValueRead | NuitkaConstantValueFailure => {
  const attempt = new ValueReader(part, budget).read(offset, 0, previous, true);
  if ("failure" in attempt)
    return attempt.failure === "corrupt"
      ? { ...attempt, tag: part[offset] ?? 0 }
      : attempt;
  if (!isPublished(attempt.kept))
    throw invariantViolation(
      "Nuitka constant value read kept no representation",
    );
  return {
    value: attempt.kept,
    next: attempt.next,
    depthExceeded: attempt.depthExceeded,
    repeatsPrevious: attempt.repeatsPrevious,
  };
};

export const skipNuitkaConstantValue = (
  part: Buffer,
  offset: number,
  budget: NuitkaConstantValueBudget,
  previous?: Kept,
): Read | NuitkaConstantValueFailure => {
  const attempt = new ValueReader(part, budget).read(
    offset,
    0,
    previous,
    false,
  );
  if ("failure" in attempt)
    return attempt.failure === "corrupt"
      ? { ...attempt, tag: part[offset] ?? 0 }
      : attempt;
  return {
    kept: attempt.kept,
    next: attempt.next,
    depthExceeded: attempt.depthExceeded,
    repeatsPrevious: attempt.repeatsPrevious,
  };
};

class ValueReader {
  readonly #part: Buffer;
  readonly #budget: NuitkaConstantValueBudget;
  readonly #bytes: ConstantBytes;

  constructor(part: Buffer, budget: NuitkaConstantValueBudget) {
    this.#part = part;
    this.#budget = budget;
    this.#bytes = new ConstantBytes(part, budget);
  }

  read(
    offset: number,
    depth: number,
    previous: Kept | undefined,
    publish: boolean,
  ): Attempt {
    if (offset >= this.#bytes.end) return { failure: "truncated", at: offset };
    const tag = this.#part[offset] ?? 0;
    const start = offset + 1;
    const singleton = NUITKA_SINGLETON_VALUES.get(tag);
    if (singleton !== undefined) return this.#keep(singleton, start);
    if (tag === TAG.previous) return this.#previous(previous, offset, start);
    const textForm = NUITKA_TEXT_FORMS.get(tag);
    if (textForm !== undefined)
      return this.#stringValue(textForm, start, publish, "text");
    const small = NUITKA_SMALL_INTEGER_SIGNS.get(tag);
    if (small !== undefined) return this.#smallInteger(small, start);
    const large = NUITKA_LARGE_INTEGER_SIGNS.get(tag);
    if (large !== undefined)
      return this.#largeInteger(large, offset, start, publish);
    const bytesForm = NUITKA_BYTES_FORMS.get(tag);
    if (bytesForm !== undefined)
      return this.#stringValue(bytesForm, start, publish, "bytes");
    const container = NUITKA_CONTAINER_SHAPES.get(tag);
    if (container !== undefined)
      return this.#container(container, offset, depth, publish);
    const indexed = NUITKA_INDEXED_BUILTINS.get(tag);
    if (indexed !== undefined)
      return this.#indexedBuiltin(indexed, start, publish);
    return this.#remaining(tag, offset, depth, publish);
  }

  #remaining(
    tag: number,
    offset: number,
    depth: number,
    publish: boolean,
  ): Attempt {
    const named = NUITKA_NAMED_BUILTINS.get(tag);
    if (named !== undefined) return this.#namedBuiltin(named, offset, publish);
    const start = offset + 1;
    if (NUITKA_CODE_KINDS.has(tag))
      return readCodeObject(tag, offset, publish, {
        end: this.#bytes.end,
        count: (at) => this.#bytes.number(at),
        field: (at) => this.read(at, depth, undefined, true),
        tag: (at) => this.#tagAt(at),
      });
    switch (tag) {
      case TAG.float:
        return this.#double(start);
      case TAG.floatSpecial:
        return this.#specialFloat(offset);
      case TAG.complex:
        return this.#complex(start);
      case TAG.complexSpecial:
        return this.#complexSpecial(offset);
      case TAG.blobData:
        return this.#lengthPrefixed(start, publish, "blob-data");
      case TAG.bytearray:
        return this.#lengthPrefixed(start, publish, "bytearray");
      case TAG.end:
        return { failure: "end-tag", at: offset };
      default:
        return { failure: "unknown-tag", at: offset, tag };
    }
  }

  #keep(kept: Kept, next: number): Read {
    return { kept, next, depthExceeded: false, repeatsPrevious: false };
  }

  #previous(
    previous: Kept | undefined,
    offset: number,
    start: number,
  ): Attempt {
    if (previous === undefined)
      return {
        failure: "corrupt",
        at: offset,
        reason: "the previous tag has no value before it",
      };
    return {
      kept: previous,
      next: start,
      depthExceeded: false,
      repeatsPrevious: true,
    };
  }

  #stringValue(
    form: "empty" | "single" | "length-prefixed" | "zero-terminated",
    start: number,
    publish: boolean,
    kind: "text" | "bytes",
  ): Attempt {
    const read = this.#bytes.string(form, start);
    if ("failure" in read) return read;
    return this.#keep(this.#payload(kind, read.bytes, publish), read.next);
  }

  #lengthPrefixed(
    start: number,
    publish: boolean,
    kind: "bytearray" | "blob-data",
  ): Attempt {
    const length = this.#bytes.number(start);
    if ("failure" in length) return length;
    const taken = this.#bytes.take(length.next, length.value);
    if ("failure" in taken) return taken;
    return this.#keep(this.#payload(kind, taken.bytes, publish), taken.next);
  }

  #payload(kind: NuitkaPayloadKind, bytes: Buffer, publish: boolean): Kept {
    return publish ? nuitkaPayloadValue(kind, bytes) : { nestedKind: kind };
  }

  #smallInteger(sign: NuitkaIntegerSign, start: number): Attempt {
    const read = this.#bytes.varint(start);
    if ("failure" in read) return read;
    return this.#keep(
      { value_kind: "int", integer_decimal: (sign * read.value).toString() },
      read.next,
    );
  }

  #largeInteger(
    sign: NuitkaIntegerSign,
    offset: number,
    start: number,
    publish: boolean,
  ): Attempt {
    const count = this.#bytes.number(start);
    if ("failure" in count) return count;
    if (!publish) {
      const skipped = this.#skipLimbs(count.value, count.next);
      if ("failure" in skipped) return skipped;
      return this.#keep({ nestedKind: "int" }, skipped.next);
    }
    const digitsAtMost = Math.floor(count.value * 31 * DIGITS_PER_BIT) + 1;
    let limbsFrom = count.next;
    let limbCount = count.value;
    let zero = false;
    if (digitsAtMost > this.#integerAllowance) {
      const leading = this.#leadingDigits(count.value, count.next);
      if ("failure" in leading) return leading;
      if (!leading.fits)
        return {
          failure: this.#integerStop(leading.digits),
          at: offset,
          required: leading.digits,
        };
      zero = leading.zero;
      limbsFrom = leading.start;
      limbCount = count.value - leading.index;
    }
    if (zero)
      return this.#keep({ value_kind: "int", integer_decimal: "0" }, limbsFrom);
    const assembled = this.#assemble(limbCount, limbsFrom);
    if ("failure" in assembled) return assembled;
    const decimal = (sign < 0n ? -assembled.value : assembled.value).toString();
    if (decimal.length > this.#integerAllowance)
      return {
        failure: this.#integerStop(decimal.length),
        at: offset,
        required: decimal.length,
      };
    return this.#keep(
      { value_kind: "int", integer_decimal: decimal },
      assembled.next,
    );
  }

  get #integerAllowance(): number {
    return Math.min(
      this.#budget.maxValueBytes,
      NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
    );
  }

  #integerStop(digits: number): "oversized" | "integer-ceiling" {
    return digits > this.#budget.maxValueBytes
      ? "oversized"
      : "integer-ceiling";
  }

  #leadingDigits(count: number, cursor: number): LeadingDigits | Failure {
    for (let index = 0; index < count; index += 1) {
      const limb = this.#bytes.varint(cursor);
      if ("failure" in limb) return limb;
      if (limb.value !== 0n) {
        const bits = 31 * (count - 1 - index) + limb.value.toString(2).length;
        const digits = Math.floor((bits - 1) * DIGITS_PER_BIT) + 1;
        return {
          fits: digits <= this.#integerAllowance,
          zero: false,
          index,
          start: cursor,
          digits,
        };
      }
      cursor = limb.next;
    }
    return { fits: true, zero: true, index: 0, start: cursor, digits: 1 };
  }

  #skipLimbs(
    count: number,
    cursor: number,
  ): { readonly next: number } | Failure {
    let next = cursor;
    for (let index = 0; index < count; index += 1) {
      const limb = this.#bytes.varint(next);
      if ("failure" in limb) return limb;
      next = limb.next;
    }
    return { next };
  }

  #assemble(
    count: number,
    cursor: number,
  ): { readonly value: bigint; readonly next: number } | Failure {
    const limbs: bigint[] = [];
    let next = cursor;
    for (let index = 0; index < count; index += 1) {
      const limb = this.#bytes.varint(next);
      if ("failure" in limb) return limb;
      limbs.push(limb.value);
      next = limb.next;
    }
    for (let width = 1; width < limbs.length; width *= 2) {
      for (let start = 0; start + width < limbs.length; start += 2 * width) {
        const partner = Math.min(width, limbs.length - start - width);
        limbs[start] =
          ((limbs[start] ?? 0n) << BigInt(31 * partner)) +
          (limbs[start + width] ?? 0n);
      }
    }
    return { value: limbs[0] ?? 0n, next };
  }

  #container(
    shape: NuitkaContainerShape,
    offset: number,
    depth: number,
    publish: boolean,
  ): Attempt {
    let cursor = offset + 1;
    let count = shape.fixedCount ?? 0;
    if (shape.counted) {
      const read = this.#bytes.number(cursor);
      if ("failure" in read) return read;
      count = read.value;
      cursor = read.next;
    }
    const kept: Kept = publish
      ? {
          value_kind: "container",
          container_kind: shape.kind,
          element_count: count,
        }
      : { nestedKind: "container", elementCount: count };
    const stopped = (): Read => ({
      kept,
      next: this.#bytes.end,
      depthExceeded: true,
      repeatsPrevious: false,
    });
    if (depth >= this.#budget.maxDepth) return stopped();
    for (const length of shape.keysThenValues ? [count, count] : [count]) {
      let previous: Kept | undefined;
      for (let index = 0; index < length; index += 1) {
        const item = this.read(cursor, depth + 1, previous, false);
        if ("failure" in item) return item;
        if (item.depthExceeded) return stopped();
        previous = item.kept;
        cursor = item.next;
      }
    }
    return this.#keep(kept, cursor);
  }

  #indexedBuiltin(
    indexed: NuitkaIndexedBuiltin,
    start: number,
    publish: boolean,
  ): Attempt {
    const index = this.#bytes.byte(start);
    if ("failure" in index) return index;
    const kept: Kept = publish
      ? {
          value_kind: "builtin",
          reference: indexed.reference,
          index: index.byte,
          name: indexed.names.get(index.byte) ?? null,
        }
      : { nestedKind: "builtin" };
    return this.#keep(kept, index.next);
  }

  #namedBuiltin(
    reference: NuitkaBuiltinReference,
    offset: number,
    publish: boolean,
  ): Attempt {
    const read = this.#bytes.zeroTerminated(offset + 1);
    if ("failure" in read) return read;
    const name = decodeUtf8PreservingBomOrNull(read.bytes);
    if (name === null)
      return {
        failure: "corrupt",
        at: offset,
        reason: "named builtin operand is not valid UTF-8",
      };
    const kept: Kept = publish
      ? {
          value_kind: "builtin",
          reference,
          index: null,
          name,
        }
      : { nestedKind: "builtin" };
    return this.#keep(kept, read.next);
  }

  #double(start: number): Attempt {
    const taken = this.#bytes.take(start, 8);
    if ("failure" in taken) return taken;
    return this.#keep(
      { value_kind: "float", ...nuitkaFloatPart(taken.bytes) },
      taken.next,
    );
  }

  #specialFloat(offset: number): Attempt {
    const index = this.#bytes.byte(offset + 1);
    if ("failure" in index) return index;
    const special = NUITKA_SPECIAL_FLOATS.get(index.byte);
    if (special === undefined)
      return {
        failure: "corrupt",
        at: index.next - 1,
        reason: `special float index ${index.byte} is outside the 4.3.5 table`,
      };
    return this.#keep({ value_kind: "float", ...special }, index.next);
  }

  #complex(start: number): Attempt {
    const taken = this.#bytes.take(start, 16);
    if ("failure" in taken) return taken;
    return this.#keep(
      {
        value_kind: "complex",
        real: nuitkaFloatPart(taken.bytes.subarray(0, 8)),
        imag: nuitkaFloatPart(taken.bytes.subarray(8, 16)),
      },
      taken.next,
    );
  }

  #complexSpecial(offset: number): Attempt {
    const real = this.#floatField(offset + 1);
    if ("failure" in real) return real;
    const imag = this.#floatField(real.next);
    if ("failure" in imag) return imag;
    return this.#keep(
      {
        value_kind: "complex",
        real: floatFields(real.part),
        imag: floatFields(imag.part),
      },
      imag.next,
    );
  }

  #tagAt(at: number): number | null {
    return at >= this.#bytes.end ? null : (this.#part[at] ?? 0);
  }

  #floatField(
    at: number,
  ): { readonly next: number; readonly part: FloatValue } | Failure {
    const tag = this.#tagAt(at);
    if (tag === null) return { failure: "truncated", at };
    if (tag !== TAG.end && tag !== TAG.float && tag !== TAG.floatSpecial)
      return {
        failure: "corrupt",
        at,
        reason: "the parts of a special complex number are not floats",
      };
    const read = this.read(at, 0, undefined, true);
    if ("failure" in read) return read;
    return isPublished(read.kept) && read.kept.value_kind === "float"
      ? { next: read.next, part: read.kept }
      : {
          failure: "corrupt",
          at,
          reason: "the parts of a special complex number are not floats",
        };
  }
}

/** The operand reads and the failure vocabulary of the Nuitka 4.3.5
 * constants value reader.
 *
 * A value is one tag byte and the operand its tag fixes. This module reads
 * the operand kinds the tags use (ULEB128 values, fixed-width runs and
 * NUL-terminated strings) inside the caller's allowance, and names every way
 * a read can stop. `NuitkaConstantValueReader` gives the tags their meaning
 * on top of it, and `NuitkaConstantCodeObject` reads one value kind that has
 * fields of its own.
 */

import { readLeb128, ULEB64 } from "../leb128.js";
import type { NuitkaTextForm } from "./NuitkaConstantValueSpec.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";

/** What one value read must stay inside. */
export interface NuitkaConstantValueBudget {
  /** Largest text or bytes representation admitted for one value
   * (`artifact_limits.nuitka.constant_value_bytes`). */
  readonly maxValueBytes: number;
  /** Container nesting ceiling
   * (`artifact_limits.nuitka.constant_nesting_depth`). */
  readonly maxDepth: number;
}

export type NuitkaConstantValueFailure =
  /** The bytes end inside the value. */
  | { readonly failure: "truncated"; readonly at: number }
  /** The chunk's end tag appears among its declared values. */
  | { readonly failure: "end-tag"; readonly at: number }
  /** The tag is outside the 4.3.5 table. */
  | {
      readonly failure: "unknown-tag";
      readonly at: number;
      readonly tag: number;
    }
  /** The representation exceeds `maxValueBytes`; `required` is a lower
   * bound of its size. */
  | {
      readonly failure: "oversized";
      readonly at: number;
      readonly required: number;
    }
  /** The integer can carry more digits than the fixed ceiling; `required`
   * is a lower bound of its digit count. */
  | {
      readonly failure: "integer-ceiling";
      readonly at: number;
      readonly required: number;
    }
  /** A known tag whose operand breaks the 4.3.5 rules. `tag` is the tag of
   * the value being read, whatever inside it broke; `at` is where the read
   * stopped. */
  | {
      readonly failure: "corrupt";
      readonly at: number;
      readonly tag: number;
      readonly reason: string;
    };

export interface NuitkaConstantValueRead {
  readonly value: NuitkaConstantValue;
  /** Offset of the first byte after the value. */
  readonly next: number;
  /** True when a container past the nesting ceiling was not entered: the
   * value keeps its kind and element count and `next` is the part end. */
  readonly depthExceeded: boolean;
  /** True when the blob stored the `previous` tag for this value. */
  readonly repeatsPrevious: boolean;
}

/** What a nested value keeps. No payload is materialized for it. */
export interface Nested {
  readonly nestedKind: NuitkaConstantValue["value_kind"];
  readonly elementCount?: number;
}

export type Kept = NuitkaConstantValue | Nested;

export interface Read {
  readonly kept: Kept;
  readonly next: number;
  readonly depthExceeded: boolean;
  readonly repeatsPrevious: boolean;
}

/** A corrupt operand as the reader meets it: where the read stopped and
 * why. The tag of the value joins it on the way out, so that a failure
 * anywhere inside a value, an element or a code object field included,
 * reports that value's tag. */
export type Corrupt = {
  readonly failure: "corrupt";
  readonly at: number;
  readonly reason: string;
};

export type Failure =
  | Exclude<NuitkaConstantValueFailure, { failure: "corrupt" }>
  | Corrupt;

export type Attempt = Read | Failure;

/** The ceiling stop of a code object field: the containers around the code
 * object were not entered. */
export type Stop = { readonly depthExceeded: true };

export type Field = { readonly next: number } | Stop | Failure;

export type TextField =
  | { readonly next: number; readonly text: string }
  | Stop
  | Failure;

export type ContainerField =
  | { readonly next: number; readonly count: number }
  | Stop
  | Failure;

export interface BytesRead {
  readonly bytes: Buffer;
  readonly next: number;
}

export interface NumberRead {
  readonly value: number;
  readonly next: number;
}

export interface BigIntRead {
  readonly value: bigint;
  readonly next: number;
}

export interface ByteRead {
  readonly byte: number;
  readonly next: number;
}

export const isPublished = (kept: Kept): kept is NuitkaConstantValue =>
  "value_kind" in kept;

/** The element count of a container, or null for any other value. */
export const elementCountOf = (kept: Kept): number | null =>
  isPublished(kept)
    ? kept.value_kind === "container"
      ? kept.element_count
      : null
    : (kept.elementCount ?? null);

/** One chunk part, read as the operands of its values. */
export class ConstantBytes {
  readonly #part: Buffer;
  readonly #budget: NuitkaConstantValueBudget;

  constructor(part: Buffer, budget: NuitkaConstantValueBudget) {
    this.#part = part;
    this.#budget = budget;
  }

  get end(): number {
    return this.#part.length;
  }

  /** The bytes run past the part, or their representation is above the
   * allowance and is never materialized. */
  admit(at: number, length: number): Failure | undefined {
    if (length > this.#budget.maxValueBytes)
      return { failure: "oversized", at, required: length };
    if (length > this.end - at) return { failure: "truncated", at };
    return undefined;
  }

  byte(at: number): ByteRead | Failure {
    if (at >= this.end) return { failure: "truncated", at };
    return { byte: this.#part[at] ?? 0, next: at + 1 };
  }

  varint(at: number): BigIntRead | Failure {
    const read = readLeb128(this.#part, at, this.end, ULEB64);
    if ("failure" in read)
      return read.failure === "truncated"
        ? { failure: "truncated", at: read.at }
        : {
            failure: "corrupt",
            at: read.at,
            reason: "a variable-length integer exceeds 64 bits",
          };
    return read;
  }

  /** A count, size, flags or line number: a ULEB128 value that must be a
   * safe integer once read. */
  number(at: number): NumberRead | Failure {
    const read = this.varint(at);
    if ("failure" in read) return read;
    if (read.value > BigInt(Number.MAX_SAFE_INTEGER))
      return {
        failure: "corrupt",
        at,
        reason: "a count or size exceeds the supported range",
      };
    return { value: Number(read.value), next: read.next };
  }

  /** A run of `length` bytes at `at`. */
  take(at: number, length: number): BytesRead | Failure {
    const failure = this.admit(at, length);
    if (failure !== undefined) return failure;
    return {
      bytes: this.#part.subarray(at, at + length),
      next: at + length,
    };
  }

  zeroTerminated(at: number): BytesRead | Failure {
    const nul = this.#part.indexOf(0, at);
    if (nul < 0) return { failure: "truncated", at };
    const length = nul - at;
    if (length > this.#budget.maxValueBytes)
      return { failure: "oversized", at, required: length };
    return { bytes: this.#part.subarray(at, nul), next: nul + 1 };
  }

  /** The bytes of a string form. */
  string(form: NuitkaTextForm, start: number): BytesRead | Failure {
    switch (form) {
      case "empty":
        return { bytes: this.#part.subarray(start, start), next: start };
      case "single":
        return this.take(start, 1);
      case "length-prefixed": {
        const length = this.number(start);
        if ("failure" in length) return length;
        return this.take(length.next, length.value);
      }
      case "zero-terminated":
        return this.zeroTerminated(start);
    }
  }
}

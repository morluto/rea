import { readLeb128, ULEB64 } from "../leb128.js";
import type { NuitkaTextForm } from "./NuitkaConstantValueSpec.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";

export interface NuitkaConstantValueBudget {
  readonly maxValueBytes: number;
  readonly maxDepth: number;
}

export type NuitkaConstantValueFailure =
  | { readonly failure: "truncated"; readonly at: number }
  | { readonly failure: "end-tag"; readonly at: number }
  | {
      readonly failure: "unknown-tag";
      readonly at: number;
      readonly tag: number;
    }
  | {
      readonly failure: "oversized";
      readonly at: number;
      readonly required: number;
    }
  | {
      readonly failure: "integer-ceiling";
      readonly at: number;
      readonly required: number;
    }
  | {
      readonly failure: "corrupt";
      readonly at: number;
      readonly tag: number;
      readonly reason: string;
    };

export interface NuitkaConstantValueRead {
  readonly value: NuitkaConstantValue;
  readonly next: number;
  readonly depthExceeded: boolean;
  readonly repeatsPrevious: boolean;
}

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

export type Corrupt = {
  readonly failure: "corrupt";
  readonly at: number;
  readonly reason: string;
};

export type Failure =
  | Exclude<NuitkaConstantValueFailure, { failure: "corrupt" }>
  | Corrupt;

export type Attempt = Read | Failure;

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

export const elementCountOf = (kept: Kept): number | null =>
  isPublished(kept)
    ? kept.value_kind === "container"
      ? kept.element_count
      : null
    : (kept.elementCount ?? null);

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

import { Budget } from "../domain/budget.js";
import {
  readLeb128,
  SLEB64,
  ULEB32,
  ULEB64,
  type Leb128Encoding,
} from "../domain/leb128.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  unsupportedInput,
} from "../domain/parseFailure.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";

export const WASM_COMPONENT_FORMAT = "wasm-component";

export type WasmComponentFormatFailure =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">;

export const malformedComponent = (
  offset: number,
  message: string,
  cause?: unknown,
): WasmComponentFormatFailure =>
  malformedInput(
    WASM_COMPONENT_FORMAT,
    `${message} at offset ${String(offset)}`,
    { offset, cause },
  );

export const CORE_MODULE_FIELD = "layer";

export const unsupportedComponent = (
  offset: number,
  message: string,
  field?: string,
): WasmComponentFormatFailure =>
  unsupportedInput(
    WASM_COMPONENT_FORMAT,
    `${message} at offset ${String(offset)}`,
    { offset, ...(field === undefined ? {} : { field }) },
  );

export const isWasmComponentFormatFailure = (
  cause: unknown,
): cause is WasmComponentFormatFailure =>
  cause instanceof ParseFailureError &&
  cause.failure.format === WASM_COMPONENT_FORMAT &&
  (cause.failure.kind === "malformed" || cause.failure.kind === "unsupported");

export const MAX_RELATIONSHIP_REPRESENTATION_BYTES = 8 * 1024 * 1024;

export const componentLimit = (
  name: "decoded-items" | "relationship-bytes",
  maximum: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    WASM_COMPONENT_FORMAT,
    name === "decoded-items"
      ? `Decoded component entries exceed the ${String(maximum)}-entry representation allowance`
      : `Derived lift and lower relationships exceed the ${String(maximum)}-byte representation allowance`,
    { name, maximum },
  );

export const MAX_DECODED_ITEMS = 524_288;

export class DecodeItemBudget {
  readonly #items = new Budget(MAX_DECODED_ITEMS);

  take(count: number): void {
    this.#items.charge(count, () =>
      componentLimit("decoded-items", MAX_DECODED_ITEMS),
    );
  }
}

export class WasmComponentReader {
  #offset: number;

  constructor(
    private readonly bytes: Uint8Array,
    start: number,
    readonly end: number,
    readonly budget: DecodeItemBudget,
  ) {
    this.#offset = start;
  }

  get offset(): number {
    return this.#offset;
  }

  get atEnd(): boolean {
    return this.#offset >= this.end;
  }

  malformed(message: string, at = this.#offset): WasmComponentFormatFailure {
    return malformedComponent(at, message);
  }

  unsupported(message: string, at = this.#offset): WasmComponentFormatFailure {
    return unsupportedComponent(at, message);
  }

  byte(context: string): number {
    if (this.#offset >= this.end)
      throw this.malformed(`Unexpected end of ${context}`);
    const value = this.bytes[this.#offset];
    if (value === undefined)
      throw this.malformed(`Unexpected end of ${context}`);
    this.#offset += 1;
    return value;
  }

  peek(): number | undefined {
    return this.#offset < this.end ? this.bytes[this.#offset] : undefined;
  }

  u32(context: string): number {
    return Number(this.#leb128("u32", ULEB32, context));
  }

  u64(context: string): number {
    const start = this.#offset;
    const value = this.#leb128("u64", ULEB64, context);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw this.unsupported(
        `${context} exceeds 2^53 and is not decoded`,
        start,
      );
    return Number(value);
  }

  s33(context: string): number {
    const start = this.#offset;
    const value = this.#leb128("s33", SLEB64, context);
    if (this.#offset - start > 5 || value < -(2n ** 32n) || value >= 2n ** 32n)
      throw this.malformed(`Invalid s33 LEB128 in ${context}`, start);
    return Number(value);
  }

  #leb128(type: string, encoding: Leb128Encoding, context: string): bigint {
    const start = this.#offset;
    const read = readLeb128(this.bytes, start, this.end, encoding);
    if ("failure" in read)
      throw read.failure === "truncated"
        ? this.malformed(`Unexpected end of ${context}`, read.at)
        : this.malformed(`Invalid ${type} LEB128 in ${context}`, start);
    this.#offset = read.next;
    return read.value;
  }

  name(context: string): string {
    const length = this.u32(`${context} length`);
    const { start, end } = this.range(length, context);
    try {
      return decodeStrictUtf8(this.bytes.subarray(start, end), "preserve");
    } catch (cause: unknown) {
      throw malformedComponent(start, `Invalid UTF-8 in ${context}`, cause);
    }
  }

  range(length: number, context: string): { start: number; end: number } {
    const start = this.#offset;
    if (length > this.end - start)
      throw this.malformed(`${context} extends past its enclosing range`);
    this.#offset += length;
    return { start, end: this.#offset };
  }

  sub(length: number, context: string): WasmComponentReader {
    const { start, end } = this.range(length, context);
    return new WasmComponentReader(this.bytes, start, end, this.budget);
  }

  count(context: string): number {
    const at = this.#offset;
    const count = this.u32(`${context} count`);
    if (count > this.end - this.#offset)
      throw this.malformed(`${context} count exceeds its remaining bytes`, at);
    this.budget.take(count);
    return count;
  }

  expectEnd(context: string): void {
    if (this.#offset !== this.end)
      throw this.malformed(`Unexpected trailing bytes in ${context}`);
  }
}

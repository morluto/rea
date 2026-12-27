import { Budget } from "../../domain/budget.js";
import {
  decodeLimit,
  type ParseFailureError,
} from "../../domain/parseFailure.js";

const AGGREGATE_DECODE_LIMIT = "aggregate-decode-bytes";

export const interfaceBuilderDecodeBudgetExceeded = (
  format: string,
  detail: string,
  maximumBytes: number,
): ParseFailureError<"limit"> =>
  decodeLimit(format, detail, {
    name: AGGREGATE_DECODE_LIMIT,
    maximum: maximumBytes,
  });

export class InterfaceBuilderDecodeBudget {
  readonly #bytes: Budget;

  constructor(maxBytes: number) {
    this.#bytes = new Budget(maxBytes);
  }

  get remainingBytes(): number {
    return this.#bytes.remaining;
  }

  get usedBytes(): number {
    return this.#bytes.used;
  }

  reserve(bytes: number, message: string): void {
    this.#bytes.charge(bytes, () =>
      interfaceBuilderDecodeBudgetExceeded(
        "interface-builder",
        message,
        this.#bytes.maximum,
      ),
    );
  }

  release(bytes: number): void {
    this.#bytes.refund(bytes);
  }

  reserveJsonStringOccurrence(value: string): void {
    this.reserve(
      value.length * 6 + 2,
      "projected JSON strings exceed the aggregate Interface Builder decode budget",
    );
  }

  reserveBase64JsonStringOccurrence(value: string): void {
    this.reserve(
      value.length + 2,
      "projected NIB base64 values exceed the aggregate Interface Builder decode budget",
    );
  }

  reserveJsonPropertyNameOccurrence(value: string): void {
    this.reserve(
      value.length * 6 + 3,
      "projected JSON property names exceed the aggregate Interface Builder decode budget",
    );
  }

  tryReserve(bytes: number): boolean {
    return this.#bytes.tryCharge(bytes);
  }
}

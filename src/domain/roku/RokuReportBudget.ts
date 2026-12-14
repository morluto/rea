import { Budget } from "../budget.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { JsonValue } from "../jsonValue.js";
import { decodeLimit } from "../parseFailure.js";
import { ROKU_PACKAGE_FORMAT } from "./rokuPackage.js";

/** Accounts once for each serialized occurrence while its owner builds it. */
export class RokuReportBudget {
  readonly #bytes: Budget;

  constructor(maximum = Number.MAX_SAFE_INTEGER) {
    this.#bytes = new Budget(maximum);
  }

  #exhausted = (): Error =>
    decodeLimit(
      ROKU_PACKAGE_FORMAT,
      "Roku package facts exceed the " +
        String(this.#bytes.maximum) +
        "-byte report budget.",
      { name: "max_report_bytes", maximum: this.#bytes.maximum },
    );

  #size(value: unknown, maximum: number): number {
    return jsonValueByteLength(value as JsonValue, maximum);
  }

  retain<T>(value: T): T {
    this.#bytes.charge(
      this.#size(value, this.#bytes.remaining + 1),
      this.#exhausted,
    );
    return value;
  }

  append<T>(values: T[], value: T): void {
    this.#bytes.charge(
      this.#size(value, this.#bytes.remaining + 1) +
        (values.length === 0 ? 0 : 1),
      this.#exhausted,
    );
    values.push(value);
  }

  /** The child's empty shell and later rows were already charged by its owner. */
  appendRetained<T>(values: T[], value: T): void {
    this.#bytes.charge(values.length === 0 ? 0 : 1, this.#exhausted);
    values.push(value);
  }

  replace<Next>(previous: unknown, next: Next): Next {
    const before = this.#size(previous, Number.MAX_SAFE_INTEGER);
    const after = this.#size(next, before + this.#bytes.remaining + 1);
    if (after > before) this.#bytes.charge(after - before, this.#exhausted);
    else this.#bytes.refund(before - after);
    return next;
  }

  verify(value: unknown): void {
    if (this.#size(value, this.#bytes.maximum + 1) > this.#bytes.maximum)
      throw this.#exhausted();
  }
}

import { constants as bufferConstants } from "node:buffer";
import { Budget } from "../../domain/budget.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { parameterBudgetLimit } from "../../domain/parameterBudget.js";
import { RAW_BYTES_WORK_BUDGET } from "../../domain/native/rawBytes.js";

/** Live buffer/text reservations. Scan scratch is refunded before contexts are retained. */
export class RawBytesBudget {
  readonly #budget: Budget;
  constructor(
    readonly maximum: number,
    readonly operation: string,
  ) {
    this.#budget = new Budget(maximum);
  }
  get used(): number {
    return this.#budget.used;
  }
  restore(mark: number): void {
    this.#budget.restore(mark);
  }
  refund(bytes: number): void {
    this.#budget.refund(bytes);
  }
  #require(bytes: bigint | number, complete: boolean): void {
    const count = typeof bytes === "bigint" ? bytes : BigInt(bytes);
    const required = BigInt(this.#budget.used) + count;
    if (required > BigInt(this.maximum)) {
      throw parseLimitConstraint(
        this.operation,
        "memory",
        decodeLimit(
          "raw-bytes",
          "Raw byte buffers and rendered text exceed max_work_bytes.",
          {
            name: "max_work_bytes",
            maximum: this.maximum,
            ...(complete && required <= BigInt(Number.MAX_SAFE_INTEGER)
              ? { required: Number(required) }
              : {}),
          },
        ),
        {
          reportedLimitContext: {
            max_work_bytes: this.maximum,
            minimum_required_bytes: required.toString(),
          },
          retryable: false,
          limit: parameterBudgetLimit(
            "max_work_bytes",
            RAW_BYTES_WORK_BUDGET,
            this.maximum,
            complete
              ? required <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(required)
                : required
              : undefined,
          ),
          remediationAction: complete
            ? `Raise max_work_bytes to ${required} bytes for this read, or select a smaller window. No restart is required.`
            : `This stage needs at least ${required} bytes; later contexts may need more. Raise max_work_bytes or select a smaller page/context. No restart is required.`,
        },
      );
    }
  }
  /** Admit a known complete operation peak before the first allocation. */
  requirePeak(bytes: bigint | number): void {
    this.#require(bytes, true);
  }
  reserve(bytes: bigint | number): number {
    const count = typeof bytes === "bigint" ? bytes : BigInt(bytes);
    this.#require(count, false);
    this.#budget.charge(
      Number(count),
      () => new Error("Raw byte reservation arithmetic changed."),
    );
    return Number(count);
  }
  buffer(bytes: number): number {
    if (bytes > bufferConstants.MAX_LENGTH)
      throw parseLimitConstraint(
        this.operation,
        "memory",
        decodeLimit(
          "raw-bytes",
          "Raw byte buffer exceeds the runtime's Buffer representation.",
          {
            name: "buffer-bytes",
            maximum: bufferConstants.MAX_LENGTH,
            required: bytes,
          },
        ),
        {
          reportedLimitContext: {
            required_bytes: bytes,
            maximum_bytes: bufferConstants.MAX_LENGTH,
          },
          ...fixedAllowanceOptions(
            "The raw byte Buffer representation limit",
            "bytes",
            {
              limit: bufferConstants.MAX_LENGTH,
              unit: "bytes",
              narrowing:
                "Select a smaller read window or pattern; max_work_bytes cannot raise this runtime limit.",
            },
          ),
        },
      );
    return this.reserve(bytes);
  }
  text(codeUnits: bigint | number): number {
    const count = typeof codeUnits === "bigint" ? codeUnits : BigInt(codeUnits);
    if (count > BigInt(bufferConstants.MAX_STRING_LENGTH))
      throw parseLimitConstraint(
        this.operation,
        "memory",
        decodeLimit(
          "raw-bytes",
          "Raw byte text exceeds the runtime's single-string representation.",
          {
            name: "string-code-units",
            maximum: bufferConstants.MAX_STRING_LENGTH,
            ...(count <= BigInt(Number.MAX_SAFE_INTEGER)
              ? { required: Number(count) }
              : {}),
          },
        ),
        {
          reportedLimitContext: {
            required_code_units: count.toString(),
            maximum_code_units: bufferConstants.MAX_STRING_LENGTH,
          },
          ...fixedAllowanceOptions(
            "The raw byte string representation limit",
            "report",
            {
              limit: bufferConstants.MAX_STRING_LENGTH,
              unit: "code_units",
              narrowing:
                "Select a smaller read window or context; max_work_bytes cannot raise this runtime limit.",
            },
          ),
        },
      );
    return this.reserve(count * 2n);
  }
}

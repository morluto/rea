import { joinCoverageStatus, type CoverageStatus } from "./coverage.js";

export class CoverageAccumulator {
  readonly #statuses: CoverageStatus[] = [];
  readonly #reasons: string[] = [];

  recordComplete(): this {
    this.#statuses.push("complete");
    return this;
  }

  recordOmission(reason: string): this {
    this.#statuses.push("partial");
    this.#reasons.push(reason);
    return this;
  }

  recordUnknown(reason: string): this {
    this.#statuses.push("unknown");
    this.#reasons.push(reason);
    return this;
  }

  merge(status: CoverageStatus, reason?: string): this {
    this.#statuses.push(status);
    if (reason !== undefined && status !== "complete") {
      this.#reasons.push(reason);
    }
    return this;
  }

  finalize(): {
    readonly status: CoverageStatus;
    readonly reasons: readonly string[];
  } {
    if (this.#statuses.length === 0) {
      return { status: "unknown", reasons: [...this.#reasons] };
    }
    return {
      status: joinCoverageStatus(
        this.#statuses as [CoverageStatus, ...CoverageStatus[]],
      ),
      reasons: [...this.#reasons],
    };
  }

  finalizeKnown(): "complete" | "partial" {
    return this.finalize().status === "complete" ? "complete" : "partial";
  }

  finalizeCompleteOrUnknown(): "complete" | "unknown" {
    return this.finalize().status === "complete" ? "complete" : "unknown";
  }
}

export const knownCoverage = (
  isComplete: boolean,
  omissionReason = "incomplete observation",
): "complete" | "partial" => {
  const acc = new CoverageAccumulator().recordComplete();
  if (!isComplete) acc.recordOmission(omissionReason);
  return acc.finalizeKnown();
};

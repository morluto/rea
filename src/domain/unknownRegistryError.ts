import type { ResidualUnknownGraphConstraint } from "./residualUnknownGraphError.js";
import { AnalysisError } from "./analysisErrorBase.js";

export interface UnknownRegistryFacts {
  readonly currentRevision?: number;
  readonly existingUnknownId?: string;
}

export class UnknownRegistryError extends AnalysisError {
  readonly _tag = "UnknownRegistryError";

  readonly constraint: ResidualUnknownGraphConstraint | undefined;
  readonly facts: UnknownRegistryFacts;
  readonly reason:
    | "not-found"
    | "already-exists"
    | "revision-conflict"
    | "invalid-transition"
    | "integrity"
    | "constraint";

  constructor(
    failure:
      | "not-found"
      | "already-exists"
      | "revision-conflict"
      | "invalid-transition"
      | "integrity"
      | ResidualUnknownGraphConstraint,
    options?: ErrorOptions & UnknownRegistryFacts,
  ) {
    const reason =
      typeof failure === "string"
        ? failure
        : failure.kind === "history_gap" || failure.kind === "revision_chain"
          ? "integrity"
          : "constraint";
    super(`Residual unknown registry mutation failed: ${reason}`, options);
    this.reason = reason;
    this.constraint = typeof failure === "string" ? undefined : failure;
    this.facts = {
      ...(options?.currentRevision === undefined
        ? {}
        : { currentRevision: options.currentRevision }),
      ...(options?.existingUnknownId === undefined
        ? {}
        : { existingUnknownId: options.existingUnknownId }),
    };
  }
}

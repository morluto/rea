import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { ArtifactReaderLimitParameter } from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import type { ArtifactReaderFailure } from "./ArtifactReader.js";
import { artifactReaderLimitFailure } from "./ArtifactReaderLimits.js";

type ExpansionParameter = Extract<
  ArtifactReaderLimitParameter,
  `${string}.expanded_bytes`
>;
type ExpansionBoundary = "capacity" | "memory";
type ExpansionRequirement = {
  readonly bytes: number | bigint;
  readonly precision: "exact" | "lower-bound";
};

const expansionRefusal = (
  maximum: number,
  boundary: ExpansionBoundary,
  { bytes, precision }: ExpansionRequirement,
  parameter: ExpansionParameter = "artifact_limits.expanded_bytes",
): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    parameter,
    maximum,
    "bytes",
    precision === "exact" ? bytes : { lowerBound: bytes },
    boundary,
  );

export class ArtifactExpansionBudget {
  readonly #bytes: Budget;

  constructor(
    maximum: number,
    private readonly boundary: ExpansionBoundary,
    private readonly parameter?: ExpansionParameter,
  ) {
    this.#bytes = new Budget(maximum);
  }

  static forArtifact(
    encodedBytes: number,
    expandedBytes: number | undefined,
    boundary: ExpansionBoundary,
  ): ArtifactExpansionBudget {
    return new ArtifactExpansionBudget(
      artifactExpansionBudgetBytes(encodedBytes, expandedBytes),
      boundary,
    );
  }

  get maximum(): number {
    return this.#bytes.maximum;
  }

  get remaining(): number {
    return this.#bytes.remaining;
  }

  charge(
    bytes: number,
    requirement:
      | ExpansionRequirement["precision"]
      | (() => ExpansionRequirement),
  ): ArtifactReaderFailure | undefined {
    if (this.#bytes.tryCharge(bytes)) return undefined;
    const required =
      typeof requirement === "function"
        ? requirement()
        : {
            bytes: BigInt(this.#bytes.used) + BigInt(bytes),
            precision: requirement,
          };
    return expansionRefusal(
      this.maximum,
      this.boundary,
      required,
      this.parameter,
    );
  }
}

export const admitArtifactExpansion = (
  declared: number | bigint,
  encodedBytes: number,
  expandedBytes: number | undefined,
  boundary: ExpansionBoundary = "capacity",
): number => {
  const budget = artifactExpansionBudgetBytes(encodedBytes, expandedBytes);
  if (declared > budget)
    throw expansionRefusal(budget, boundary, {
      bytes: declared,
      precision: "exact",
    });
  return budget;
};

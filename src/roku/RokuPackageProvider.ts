import { ROKU_PACKAGE_PROVIDER_IDENTITY } from "./RokuPackageProviderIdentity.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  completedStableArtifactObservation,
  closeArtifactScope,
  projectOwnedArtifactInputFailure,
  readStableArtifact,
  translateArtifactFailure,
  type StableArtifactSnapshot,
  selectedFileRequirement,
} from "../resources/index.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  isParseLimit,
  parseFailureAnalysisError,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { fixedCeilingConstraint } from "../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  ROKU_PACKAGE_BUDGETS,
  ROKU_PACKAGE_FORMAT,
  rokuPackageBudgetLimit,
  type ResolvedRokuPackageInput,
  type RokuPackageBudget,
} from "../domain/roku/rokuPackage.js";
import { err, ok } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { parseRokuPackage } from "./RokuPackageParser.js";

const OPERATION = "inspect_roku_package";

/**
 * The typed limit of an exhausted per-call budget, so the shared refusal
 * owner states the recovery. The parser names a requirement only when the
 * package declares it, so a present one is the `required_value`.
 */
const budgetRecovery = (
  parameter: RokuPackageBudget,
  selected: number,
  input: ResolvedRokuPackageInput,
  required?: number | bigint,
) => ({
  limit: {
    ...((parameter === "max_entries" || parameter === "max_report_bytes"
      ? input.budgetLimits?.[parameter]
      : undefined) ?? rokuPackageBudgetLimit(parameter, selected)),
    ...(typeof required === "number" ? { required_value: required } : {}),
  },
});

const rokuFileSizeFailure = (
  cause: ArtifactReaderFailure,
  details: AnalysisErrorOptions,
  input: ResolvedRokuPackageInput,
) =>
  parseLimitConstraint(
    OPERATION,
    "file-size",
    decodeLimit(
      ROKU_PACKAGE_FORMAT,
      cause.message,
      { name: "max_file_bytes", maximum: input.max_file_bytes },
      { cause },
    ),
    {
      ...details,
      retryable: false,
      limit: {
        ...rokuPackageBudgetLimit("max_file_bytes", input.max_file_bytes),
        ...selectedFileRequirement(cause),
      },
    },
  );

/** The Roku package parse ceilings, with recovery for each caller-selected budget. */
const rokuParseLimit = (
  cause: Parameters<typeof parseLimitConstraint>[2],
  input: ResolvedRokuPackageInput,
) => {
  const parameter = (
    Object.keys(ROKU_PACKAGE_BUDGETS) as RokuPackageBudget[]
  ).find((name) => name === cause.failure.limit.name);
  return parseLimitConstraint(
    OPERATION,
    cause.failure.limit.name === "max_entries" ? "capacity" : "memory",
    cause,
    {
      path: input.path,
      retryable: false,
      // parseLimitConstraint preserves the measured bound in
      // details.reported_limits; budgetRecovery decides what it establishes.
      ...(parameter === undefined
        ? {}
        : budgetRecovery(
            parameter,
            cause.failure.limit.maximum,
            input,
            cause.failure.limit.required,
          )),
    },
  );
};

/**
 * The Roku package dialect for the shared provider failure classifier: only the
 * package's own parse ceilings, format refusals and fixed reader allowances.
 * Cancellation, identity, path and selected-file failures are the shared
 * owner's.
 */
const rokuFailureDialect = (
  input: ResolvedRokuPackageInput,
): ProviderFailureDialect => ({
  providerId: ROKU_PACKAGE_PROVIDER_IDENTITY.id,
  operation: OPERATION,
  file: {
    path: input.path,
    description: "Roku developer package",
    retainCompletedIdentity: true,
    fileSize: (cause, details) => rokuFileSizeFailure(cause, details, input),
  },
  recognise: (raw, details) => {
    const facts = artifactFilePrimaryFacts(raw);
    const { cause, origin } = facts;
    if (isParseLimit(cause, ROKU_PACKAGE_FORMAT))
      return rokuParseLimit(cause, input);
    const formatFailure = parseFailureAnalysisError(
      OPERATION,
      input.path,
      cause,
    );
    if (formatFailure !== undefined) return formatFailure;
    if (
      origin !== "owned-or-classified" ||
      !(cause instanceof ArtifactReaderFailure)
    )
      return undefined;
    if (cause.reason === "limit" && cause.fixedAllowance !== undefined)
      return fixedCeilingConstraint(
        OPERATION,
        cause.boundary ?? "memory",
        cause.message,
        cause.fixedAllowance,
        { ...details, cause },
      );
    // The shared file classifier handles path refusals.
    if (cause.reason === "path") return undefined;
    return projectOwnedArtifactInputFailure(facts, OPERATION, input.path);
  },
  readCleanup: (read, primary) => {
    const cleanup = new ProviderCleanupError(
      ROKU_PACKAGE_PROVIDER_IDENTITY.id,
      read.cleanup.resources,
      { reason: read.cleanup.reason },
      { cause: read, operation: OPERATION },
    );
    const error =
      primary === undefined
        ? cleanup
        : analysisErrorWithCleanupFailure(primary, cleanup, OPERATION);
    bindArtifactFileCleanup(read, error);
    return error;
  },
  unclassified: (raw, details) => {
    const { cause, origin } = artifactFilePrimaryFacts(raw);
    return origin === "owned-or-classified" &&
      cause instanceof ArtifactReaderFailure
      ? translateArtifactFailure(OPERATION, input.path, cause)
      : new ArtifactOperationError(
          OPERATION,
          "io",
          undefined,
          errorMessage(cause),
          { ...details, cause },
        );
  },
});

/**
 * Classify through the shared owner. A parser failure after a completed read
 * carries no read identity of its own, so the held snapshot supplies it.
 */
const rokuFailure = (
  cause: unknown,
  input: ResolvedRokuPackageInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const failure = classifyProviderFailure(cause, rokuFailureDialect(input));
  const observation = completedStableArtifactObservation(
    cause,
    input.path,
    snapshot,
  );
  if (failure.partialObservation === undefined && observation !== undefined)
    failure.retainPartialObservation(observation);
  return failure;
};

/** Portable parser over one bounded, identity-checked regular file. */
export class RokuPackageProvider {
  readonly identity = ROKU_PACKAGE_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      ROKU_PACKAGE_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: ResolvedRokuPackageInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      return await this.#resources.run(async () => {
        snapshot = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        return ok(
          await parseRokuPackage(
            snapshot.bytes,
            {
              path: input.path,
              sha256: snapshot.sha256,
              bytes: snapshot.bytes.length,
            },
            input,
            options?.signal,
          ),
        );
      });
    } catch (cause) {
      return err(rokuFailure(cause, input, snapshot));
    }
  }
}

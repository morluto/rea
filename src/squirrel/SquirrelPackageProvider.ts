import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { SQUIRREL_PACKAGE_PROVIDER_IDENTITY } from "./SquirrelPackageProviderIdentity.js";
import {
  parseSquirrelPackage,
  SQUIRREL_BUNDLE_EXPANDED_BYTES,
  type SquirrelSiblingObservation,
} from "./SquirrelPackageParser.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  selectedFileRequirement,
  streamStableArtifact,
  translateArtifactFailure,
  withStableArtifactHandle,
} from "../resources/index.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { fixedCeilingConstraint } from "../domain/analysisErrorCore.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import { NUGET_NUPKG_FORMAT } from "../domain/nuget/nupkg.js";
import {
  SQUIRREL_PACKAGE_BUDGETS,
  SQUIRREL_PACKAGE_FORMAT,
  squirrelPackageBudgetLimit,
  type InspectSquirrelPackageInput,
  type SquirrelPackage,
  type SquirrelPackageBudget,
} from "../domain/squirrel/squirrelPackage.js";
import { err, ok, type Result } from "../domain/result.js";
import { Budget } from "../domain/budget.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import { xmlElementDepthConstraint } from "../domain/xmlDocument.js";

const OPERATION = "inspect_squirrel_package";
/** Retained leading bytes: enough for the PE headers the payload locator reads first. */
const PREFIX_BYTES = 4096;

const budgetParameter = (name: string): SquirrelPackageBudget | undefined =>
  (Object.keys(SQUIRREL_PACKAGE_BUDGETS) as SquirrelPackageBudget[]).find(
    (parameter) => parameter === name,
  );

const squirrelFailure = (
  cause: unknown,
  input: InspectSquirrelPackageInput,
  identity?: { readonly sha256: string; readonly bytes: number },
  completed?: SquirrelPackage,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: SQUIRREL_PACKAGE_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      path: input.path,
      description: "Squirrel.Windows artifact",
      recognise: (failure, origin) => {
        const depth = xmlElementDepthConstraint(OPERATION, input.path, failure);
        if (depth !== undefined) return depth;
        // Only this workflow's own limits name a caller budget. The PE
        // resource walk and the NuGet .nuspec read run under fixed
        // allowances that no parameter of this tool raises.
        if (
          isParseLimit(failure, NUGET_NUPKG_FORMAT) ||
          isParseLimit(failure, "pe") ||
          (isParseLimit(failure, SQUIRREL_PACKAGE_FORMAT) &&
            failure.failure.limit.name === SQUIRREL_BUNDLE_EXPANDED_BYTES)
        ) {
          const { limit } = failure.failure;
          return fixedCeilingConstraint(
            OPERATION,
            limit.name === "max_entries" ? "capacity" : "memory",
            failure.message,
            {
              kind: "parser",
              name: limit.name,
              limit: limit.maximum,
              unit: limit.name === "max_entries" ? "entries" : "bytes",
            },
            { cause: failure },
          );
        }
        if (isParseLimit(failure, SQUIRREL_PACKAGE_FORMAT)) {
          const { limit } = failure.failure;
          const parameter = budgetParameter(limit.name);
          return parseLimitConstraint(
            OPERATION,
            limit.name === "max_entries" ? "capacity" : "memory",
            failure,
            {
              path: input.path,
              retryable: false,
              ...(parameter === undefined
                ? {}
                : {
                    limit: {
                      ...squirrelPackageBudgetLimit(parameter, limit.maximum),
                      ...(typeof limit.required === "number"
                        ? { required_value: limit.required }
                        : {}),
                    },
                  }),
            },
          );
        }
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure
        ) {
          if (
            failure.reason === "limit" &&
            failure.fixedAllowance !== undefined
          )
            return fixedCeilingConstraint(
              OPERATION,
              failure.boundary ?? "memory",
              failure.message,
              failure.fixedAllowance,
              { cause: failure },
            );
          if (failure.reason === "limit" && failure.boundary === "file-size")
            return undefined;
          if (
            failure.reason !== "path" &&
            failure.reason !== "integrity" &&
            failure.reason !== "cancelled"
          )
            return translateArtifactFailure(OPERATION, input.path, failure);
        }
        return undefined;
      },
      fileSize: (failure) =>
        parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            SQUIRREL_PACKAGE_FORMAT,
            failure.message,
            { name: "max_file_bytes", maximum: input.max_file_bytes },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: {
              ...squirrelPackageBudgetLimit(
                "max_file_bytes",
                input.max_file_bytes,
              ),
              ...selectedFileRequirement(failure),
            },
          },
        ),
      unclassified: (failure) =>
        new ArtifactOperationError(
          OPERATION,
          "io",
          undefined,
          errorMessage(failure),
          { cause: failure },
        ),
    }),
  );
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    SQUIRREL_PACKAGE_PROVIDER_IDENTITY.id,
    OPERATION,
    identity,
  );
};

/** Portable parser over one bounded, identity-checked regular file. */
export class SquirrelPackageProvider {
  readonly identity = SQUIRREL_PACKAGE_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      SQUIRREL_PACKAGE_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectSquirrelPackageInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    // A report that passed the final identity check survives a failed or
    // cancelled close as a partial observation.
    let completed: SquirrelPackage | undefined;
    // max_file_bytes is one total for the selected file and every package a
    // RELEASES entry names, so a long list cannot multiply the reads.
    const readBytes = new Budget(input.max_file_bytes);
    try {
      return await this.#resources.run(async () =>
        withStableArtifactHandle<Result<SquirrelPackage, never>>(
          input.path,
          input.max_file_bytes,
          {
            retainBytes: (size) => Math.min(size, PREFIX_BYTES),
            signal: options?.signal,
            resourceScope: this.#resources,
            onIdentity: (verified) => {
              identity = verified;
              // The identity pass already bounded the file by max_file_bytes.
              readBytes.chargeOverCommitting(verified.bytes);
            },
            onVerifiedResult: (verified) => {
              if (verified.ok) completed = verified.value;
            },
          },
          async ({ prefix, size, sha256, readRange }) =>
            ok(
              await parseSquirrelPackage(
                { prefix, size, readRange },
                {
                  artifact: { path: input.path, sha256, bytes: size },
                  input,
                  ...(options?.signal === undefined
                    ? {}
                    : { signal: options.signal }),
                  observeSibling: (filename) =>
                    this.#observeSibling(
                      join(dirname(input.path), filename),
                      readBytes,
                      options?.signal,
                    ),
                },
              ),
            ),
        ),
      );
    } catch (cause) {
      return err(squirrelFailure(cause, input, identity, completed));
    }
  }

  /**
   * SHA-1 and length of one package file a RELEASES entry names, in one stable
   * pass charged to the inspection's max_file_bytes total.
   */
  async #observeSibling(
    path: string,
    allowance: Budget,
    signal: AbortSignal | undefined,
  ): Promise<SquirrelSiblingObservation> {
    let stat;
    try {
      stat = await lstat(path);
    } catch (cause: unknown) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT")
        return { status: "missing", path };
      return { status: "not-checked", path, reason: errorMessage(cause) };
    }
    if (!stat.isFile())
      return {
        status: "not-checked",
        path,
        reason: "The named package is not a regular file.",
      };
    if (!allowance.tryCharge(stat.size))
      return {
        status: "not-checked",
        path,
        reason: `The package is ${String(stat.size)} bytes, above the ${String(allowance.remaining)} bytes left of max_file_bytes (${String(allowance.maximum)}), which the selected file and all package checks share.`,
      };
    const hash = createHash("sha1");
    try {
      const streamed = await streamStableArtifact(path, stat.size, {
        retainBytes: () => 0,
        onChunk: (chunk) => {
          hash.update(chunk);
        },
        signal,
        resourceScope: this.#resources,
      });
      return {
        status: "found",
        path,
        sha1: hash.digest("hex"),
        bytes: streamed.size,
      };
    } catch (cause: unknown) {
      // A failed close keeps its descriptor owned: report it as cleanup
      // through the inspection failure, not as an unchecked line.
      if (
        signal?.aborted === true ||
        (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined)
      )
        throw cause;
      return { status: "not-checked", path, reason: errorMessage(cause) };
    }
  }
}

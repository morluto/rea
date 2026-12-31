import { OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY } from "./OciImageLayoutProviderIdentity.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  bindArtifactFileCleanup,
  DirectoryArtifactReader,
  DirectoryArtifactRootFailure,
  closeArtifactScope,
  translateArtifactFailure,
  translateArtifactOperationFailure,
  type ArtifactResourceOwner,
} from "../resources/index.js";
import {
  isParseLimit,
  parseFailureAnalysisError,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  AnalysisInputError,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import {
  OCI_IMAGE_LAYOUT_BUDGETS,
  OCI_IMAGE_LAYOUT_FORMAT,
  ociImageLayoutBudgetLimit,
  type InspectOciImageLayoutInput,
  type OciImageLayout,
  type OciImageLayoutBudget,
} from "../domain/oci/imageLayout.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { createOciImageLayoutEvidence } from "../domain/oci/imageLayoutEvidence.js";
import { err, ok } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  OciImageLayoutRefusal,
  parseOciImageLayout,
} from "./OciImageLayoutParser.js";
import type { FileSnapshotPartialObservation } from "../domain/fileSnapshotObservation.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";

const OPERATION = "inspect_oci_image_layout";

const layoutPartial = (
  cause: unknown,
): FileSnapshotPartialObservation | undefined =>
  cause instanceof OciImageLayoutRefusal ? cause.layoutObservation : undefined;

const selectionErrorCode = (cause: unknown): string | undefined => {
  const code: unknown =
    cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "ENOENT" || code === "ENOTDIR" ? code : undefined;
};

const layoutFailureDialect = (
  input: InspectOciImageLayoutInput,
): ProviderFailureDialect => ({
  providerId: OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY.id,
  operation: OPERATION,
  recognise: (cause, details) => {
    const observation = layoutPartial(cause);
    const options = {
      ...details,
      ...(observation === undefined ? {} : { partialObservation: observation }),
    };
    if (
      cause instanceof DirectoryArtifactRootFailure &&
      cause.reason === "path"
    )
      return unsupportedTarget(
        OPERATION,
        input.path,
        OCI_IMAGE_LAYOUT_FORMAT,
        `${cause.message} Select an OCI image-layout directory containing oci-layout, index.json, and blobs/.`,
        { ...options, cause },
      );
    if (
      cause instanceof DirectoryArtifactRootFailure &&
      cause.reason === "io"
    ) {
      const code = selectionErrorCode(cause.cause);
      if (code !== undefined) {
        const message = `No directory can be read at the selected path (${code}): ${input.path}.`;
        return new AnalysisInputError(
          OPERATION,
          {
            cause,
            ...options,
            conformsToInputContract: true,
            userMessage: message,
            remediationAction:
              "Select an existing OCI image-layout directory as path, then retry.",
          },
          [{ path: ["path"], reason: "invalid_value", message }],
        );
      }
    }
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "path" &&
      cause.message.includes("symlink")
    )
      return unsupportedTarget(
        OPERATION,
        input.path,
        OCI_IMAGE_LAYOUT_FORMAT,
        `${cause.message} Select the OCI image-layout directory itself. Symbolic links are not followed.`,
        { ...options, cause },
      );
    if (isParseLimit(cause, OCI_IMAGE_LAYOUT_FORMAT)) {
      const { limit } = cause.failure;
      const parameter = (
        Object.keys(OCI_IMAGE_LAYOUT_BUDGETS) as OciImageLayoutBudget[]
      ).find((name) => name === limit.name);
      const { limit: _ignoredLimit, ...restOptions } = options ?? {};
      return parseLimitConstraint(
        OPERATION,
        limit.name === "max_entries" || limit.name === "max_descriptors"
          ? "capacity"
          : "memory",
        cause,
        {
          path: input.path,
          retryable: false,
          ...restOptions,
          ...(parameter === undefined
            ? { limit: undefined }
            : {
                limit: {
                  ...ociImageLayoutBudgetLimit(parameter, limit.maximum),
                  ...(typeof limit.required === "number"
                    ? { required_value: limit.required }
                    : {}),
                },
              }),
        },
      );
    }
    const formatFailure = parseFailureAnalysisError(
      OPERATION,
      input.path,
      cause,
      options,
    );
    if (formatFailure !== undefined) return formatFailure;
    if (cause instanceof ArtifactReaderFailure && cause.reason !== "cancelled")
      return translateArtifactFailure(OPERATION, input.path, cause);
    return undefined;
  },
  readCleanup: (read, primary) => {
    if (primary === undefined) {
      return translateArtifactFailure(OPERATION, input.path, read);
    }
    const cleanup = new ProviderCleanupError(
      OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY.id,
      read.cleanup.resources,
      { reason: read.cleanup.reason },
      { operation: OPERATION, cause: read },
    );
    if (read.partialObservation !== undefined)
      primary.retainPartialObservation(read.partialObservation);
    bindArtifactFileCleanup(read, cleanup);
    return analysisErrorWithCleanupDependencies(primary, cleanup, OPERATION);
  },
  unclassified: (cause, details) => {
    const observation = layoutPartial(cause);
    return new ArtifactOperationError(
      OPERATION,
      "io",
      undefined,
      errorMessage(cause),
      {
        cause,
        ...details,
        ...(observation === undefined
          ? {}
          : { partialObservation: observation }),
      },
    );
  },
});

const layoutFailure = (cause: unknown, input: InspectOciImageLayoutInput) =>
  classifyProviderFailure(cause, layoutFailureDialect(input));

export class OciImageLayoutProvider {
  readonly identity = OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectOciImageLayoutInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    try {
      return await this.#resources.run(async () => {
        const reader = new DirectoryArtifactReader(input.path);
        const owner: ArtifactResourceOwner = {
          kind: "reader",
          resource: input.path,
          reader,
        };
        let outcome:
          | { readonly kind: "completed"; readonly value: OciImageLayout }
          | { readonly kind: "failed"; readonly cause: unknown };
        try {
          outcome = {
            kind: "completed",
            value: await parseOciImageLayout(reader, input, options?.signal),
          };
        } catch (cause: unknown) {
          outcome = { kind: "failed", cause };
        }
        const closed = await this.#resources.release(owner);
        if (closed.kind === "failed") {
          if (outcome.kind === "completed")
            throw this.#resources.cleanupFailure(
              outcome,
              [closed],
              createOciImageLayoutEvidence(
                OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY,
                input,
                outcome.value,
              ),
            );
          const cleanup = this.#resources.cleanupFailure(
            { kind: "completed" },
            [closed],
          );
          return err(
            analysisErrorWithCleanupDependencies(
              layoutFailure(outcome.cause, input),
              translateArtifactOperationFailure(OPERATION, cleanup),
              OPERATION,
            ),
          );
        }
        if (outcome.kind === "failed") throw outcome.cause;
        return ok(outcome.value);
      }, options?.signal);
    } catch (cause) {
      return err(layoutFailure(cause, input));
    }
  }
}

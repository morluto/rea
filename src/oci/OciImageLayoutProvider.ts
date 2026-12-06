import { lstat, open } from "node:fs/promises";

import { OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY } from "./OciImageLayoutProviderIdentity.js";
import { TarArtifactReader } from "../artifacts/tar/TarArtifactReader.js";
import { recognizeTarPrefix, TAR_BLOCK_BYTES } from "../domain/tarFormat.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  bindArtifactFileCleanup,
  DirectoryArtifactReader,
  DirectoryArtifactRootFailure,
  projectArtifactCloseFailure,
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

/** The host errno that says the selected path names no reachable directory. */
const selectionErrorCode = (cause: unknown): string | undefined => {
  const code: unknown =
    cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "ENOENT" || code === "ENOTDIR" ? code : undefined;
};

/** OCI layout decisions supplied to the shared provider failure owner. */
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
        `${cause.message} Select an OCI image-layout directory or tar archive containing oci-layout, index.json, and blobs/.`,
        { ...options, cause },
      );
    // A missing selection, or one under a regular-file ancestor, is a bad
    // `path` rather than an I/O failure; other root I/O stays an I/O failure.
    if (
      cause instanceof DirectoryArtifactRootFailure &&
      cause.reason === "io"
    ) {
      const code = selectionErrorCode(cause.cause);
      if (code !== undefined) {
        // The path is well formed; no directory resolves at it.
        const message = `No directory or tar archive can be read at the selected path (${code}): ${input.path}.`;
        return new AnalysisInputError(
          OPERATION,
          {
            cause,
            ...options,
            conformsToInputContract: true,
            userMessage: message,
            remediationAction:
              "Select an existing OCI image-layout directory or tar archive as path, then retry.",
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
        `${cause.message} Select the OCI image-layout directory or tar archive itself. Symbolic links are not followed.`,
        { ...options, cause },
      );
    if (isParseLimit(cause, OCI_IMAGE_LAYOUT_FORMAT)) {
      const { limit } = cause.failure;
      const parameter = (
        Object.keys(OCI_IMAGE_LAYOUT_BUDGETS) as OciImageLayoutBudget[]
      ).find((name) => name === limit.name);
      return parseLimitConstraint(
        OPERATION,
        limit.name === "max_entries" || limit.name === "max_descriptors"
          ? "capacity"
          : "memory",
        cause,
        {
          path: input.path,
          retryable: false,
          ...options,
          ...(parameter === undefined
            ? {}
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
    // A cancelled read goes to the shared cancellation path.
    if (cause instanceof ArtifactReaderFailure && cause.reason !== "cancelled")
      return translateArtifactFailure(OPERATION, input.path, cause);
    return undefined;
  },
  // A file read whose handle close failed reports its own parse outcome as
  // primary, with the unresolved close bound to that read's exact lease.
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
    // The parser attaches the completed layout hash to the read, not to the
    // classified parse failure, so carry it over before composing.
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

/** A layout is a directory of blobs or the same tree stored as one tar archive. */
const openLayoutReader = async (
  path: string,
): Promise<DirectoryArtifactReader | TarArtifactReader> => {
  let stat;
  try {
    stat = await lstat(path);
  } catch (cause: unknown) {
    throw new DirectoryArtifactRootFailure(
      "io",
      `The selected path cannot be read: ${errorMessage(cause)}`,
      { cause },
    );
  }
  if (stat.isDirectory()) return new DirectoryArtifactReader(path);
  if (stat.isFile()) {
    // Sniff one block so a regular file that is not a tar keeps the
    // unsupported-target refusal instead of a malformed-tar failure.
    let handle;
    try {
      handle = await open(path, "r");
    } catch (cause: unknown) {
      throw new DirectoryArtifactRootFailure(
        "io",
        `The selected path cannot be read: ${errorMessage(cause)}`,
        { cause },
      );
    }
    try {
      const prefix = Buffer.alloc(TAR_BLOCK_BYTES * 2);
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      if (recognizeTarPrefix(prefix.subarray(0, bytesRead)) !== undefined)
        return new TarArtifactReader(path);
    } finally {
      await handle.close();
    }
    throw new DirectoryArtifactRootFailure(
      "path",
      "Selected path is a regular file that is not a tar archive.",
    );
  }
  throw new ArtifactReaderFailure(
    "path",
    `Selected path is a ${stat.isSymbolicLink() ? "symbolic link" : "special file"}, not a directory or regular file.`,
  );
};

/** Portable parser over one bounded, identity-checked directory or tar archive. */
export class OciImageLayoutProvider {
  readonly identity = OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      throw projectArtifactCloseFailure(
        cause,
        OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY.id,
        OPERATION,
      );
    }
  }

  async inspect(
    input: InspectOciImageLayoutInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    try {
      return await this.#resources.run(async () => {
        const reader = await openLayoutReader(input.path);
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
          // A completed inventory survives as the cleanup failure's partial.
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
          // The parse's own failure, with its partial facts, stays primary.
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
      });
    } catch (cause) {
      return err(layoutFailure(cause, input));
    }
  }
}

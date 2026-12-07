import { open, stat } from "node:fs/promises";

import { OCI_IMAGE_LAYOUT_PROVIDER_IDENTITY } from "./OciImageLayoutProviderIdentity.js";
import { DEFAULT_TAR_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { TarArtifactReader } from "../artifacts/tar/TarArtifactReader.js";
import {
  gzipTarProbePrefixBytes,
  recognizeTarPrefix,
  TAR_BLOCK_BYTES,
} from "../domain/tarFormat.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  bindArtifactFileCleanup,
  DirectoryArtifactReader,
  DirectoryArtifactRootFailure,
  projectArtifactCloseFailure,
  ArtifactFileCleanupFailure,
  translateArtifactFailure,
  translateArtifactOperationFailure,
  withArtifactFileHandle,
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

/**
 * A layout is a directory of blobs or the same tree stored as one tar
 * archive. Admission follows the directory reader's symlink semantics: stat
 * follows the link, so a symlink naming a layout directory still opens as a
 * directory and a symlink to an archive is sniffed like the archive itself.
 */
const openLayoutReader = async (
  path: string,
  memberCount: number,
  resources: ArtifactResourceScope,
): Promise<DirectoryArtifactReader | TarArtifactReader> => {
  let resolved;
  try {
    resolved = await stat(path);
  } catch (cause: unknown) {
    throw new DirectoryArtifactRootFailure(
      "io",
      `The selected path cannot be read: ${errorMessage(cause)}`,
      { cause },
    );
  }
  if (resolved.isDirectory()) return new DirectoryArtifactReader(path);
  if (resolved.isFile()) {
    // Sniff so a regular file that is not a tar keeps the
    // unsupported-target refusal instead of a malformed-tar failure. The
    // probe grows through a gzip member's optional header fields until the
    // header is complete or the probe budget refuses the member. A failed
    // close keeps ownership in the resource scope, so close() retries it
    // instead of the failure being lost.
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
    const isTar = await withArtifactFileHandle(
      path,
      handle,
      resources,
      undefined,
      async (sniff) => {
        let probe = Buffer.alloc(Math.min(TAR_BLOCK_BYTES * 2, resolved.size));
        for (;;) {
          const { bytesRead } = await sniff.read(probe, 0, probe.length, 0);
          const head = probe.subarray(0, bytesRead);
          if (recognizeTarPrefix(head) !== undefined) return true;
          const need = gzipTarProbePrefixBytes(head);
          // The probe is exhausted when the header is complete but not tar,
          // or when the file holds no more bytes to grow into.
          if (need <= head.length || head.length >= resolved.size) return false;
          const grown = Buffer.alloc(Math.min(need, resolved.size));
          head.copy(grown);
          probe = grown;
        }
      },
    ).catch((cause: unknown) => {
      // A failed close is a cleanup failure with the lease retained, not a
      // claim about the target.
      if (cause instanceof ArtifactFileCleanupFailure) throw cause;
      throw new DirectoryArtifactRootFailure(
        "io",
        `The selected path cannot be read: ${errorMessage(cause)}`,
        { cause },
      );
    });
    // The expanded-bytes allowance stays the reader's own: the compressed
    // size under-admits a gzip layout, and even a stored layout reads some
    // members more than once.
    if (isTar)
      return new TarArtifactReader(path, undefined, undefined, {
        ...DEFAULT_TAR_READER_LIMITS,
        member_count: memberCount,
      });
    throw new DirectoryArtifactRootFailure(
      "path",
      "Selected path is a regular file that is not a tar archive.",
    );
  }
  throw new ArtifactReaderFailure(
    "path",
    "Selected path is a special file, not a directory or regular file.",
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
        const reader = await openLayoutReader(
          input.path,
          input.max_entries,
          this.#resources,
        );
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

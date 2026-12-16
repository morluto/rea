import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { constants } from "node:fs";
import { access, lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";

import {
  ArtifactResourceScope,
  type ArtifactCleanupAttempt,
  SafeOutputTree,
  outputDirectoryAdmissionRefusal,
  SafeOutputTreeDestinationRefusal,
  SafeOutputTreeCreationFailure,
} from "../../resources/index.js";
import { canonicalCallerPath } from "../../filesystem/canonicalCallerPath.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import type { Evidence } from "../../domain/evidence.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { errorMessage } from "../../kernel/errorMessage.js";

type FailedRelease = Extract<
  ArtifactCleanupAttempt,
  { readonly kind: "failed" }
>;

export interface DesktopOutputCompletion {
  readonly kind: "published";
  readonly release: FailedRelease | undefined;
  readonly cancellation: AnalysisCancelledError | undefined;
}

export interface DesktopOutputPlan {
  readonly requested: string;
  readonly physical: string;
}

const nearestExisting = async (physical: string): Promise<string> => {
  let current = dirname(physical);
  for (;;) {
    const found = await lstat(current).then(
      () => true,
      (cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw cause;
      },
    );
    if (found || dirname(current) === current) return current;
    current = dirname(current);
  }
};

export const planOutputTree = async (
  requested: string,
  refusal: { readonly operation: string; readonly field: string },
): Promise<DesktopOutputPlan> => {
  try {
    if (!isAbsolute(requested))
      throw new SafeOutputTreeDestinationRefusal(
        "Output root must be absolute",
      );
    if (basename(requested) === ".." || basename(requested) === ".")
      throw new SafeOutputTreeDestinationRefusal("Invalid output directory");
    const physical = await canonicalCallerPath(requested);
    const absolute = absoluteCallerPath(requested);
    const selected =
      absolute.length > 1 ? absolute.replace(/\/$/u, "") : absolute;
    const existing = await lstat(selected).then(
      (value) => value,
      (cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw cause;
      },
    );
    if (existing?.isSymbolicLink())
      throw new SafeOutputTreeDestinationRefusal(
        "Output root cannot be a symbolic link",
      );
    if (existing !== undefined && !existing.isDirectory())
      throw new SafeOutputTreeDestinationRefusal(
        "Output root must be a directory",
      );
    if (existing !== undefined && (await readdir(selected)).length > 0)
      throw new SafeOutputTreeDestinationRefusal(
        "Output directory is not empty",
      );
    const parent = dirname(physical);
    const writable =
      existing === undefined ? await nearestExisting(physical) : physical;
    await access(writable, constants.W_OK | constants.X_OK).catch(
      (cause: unknown) => {
        throw new SafeOutputTreeDestinationRefusal(
          existing === undefined
            ? "Output parent is not writable"
            : "Output directory is not writable",
          { cause },
        );
      },
    );
    if (existing !== undefined || writable === parent)
      await access(parent, constants.R_OK).catch((cause: unknown) => {
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent is not readable",
          { cause },
        );
      });
    return Object.freeze({ requested, physical });
  } catch (cause: unknown) {
    const error =
      cause instanceof SafeOutputTreeDestinationRefusal
        ? cause
        : new SafeOutputTreeDestinationRefusal(
            "Output destination cannot be resolved",
            { cause },
          );
    throw outputDirectoryAdmissionRefusal(
      refusal.operation,
      refusal.field,
      error,
    );
  }
};

const outputCancellation = (
  operation: string,
  signal: AbortSignal | undefined,
) => (signal?.aborted === true ? cancelledBy(operation, signal) : undefined);

export const writeOutputTree = async (
  plan: DesktopOutputPlan,
  write: (tree: SafeOutputTree) => Promise<void>,
  refusal: { readonly operation: string; readonly field: string },
  signal: AbortSignal | undefined,
): Promise<DesktopOutputCompletion> => {
  const cancelled = outputCancellation(refusal.operation, signal);
  if (cancelled !== undefined) throw cancelled;
  const resources = new ArtifactResourceScope();
  let tree: SafeOutputTree | undefined;
  let outcome:
    | { readonly kind: "completed" }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    try {
      tree = await SafeOutputTree.create(
        plan.physical,
        HOST_PLATFORM.platform,
        { acceptExistingEmpty: true, createParents: true },
      );
    } catch (cause: unknown) {
      if (cause instanceof SafeOutputTreeCreationFailure) tree = cause.tree;
      throw cause;
    }
    await write(tree);
    await tree.commit(signal);
    outcome = { kind: "completed" };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  if (tree !== undefined) {
    const released = await resources.release({
      kind: "output-tree",
      resource: plan.requested,
      tree,
    });
    if (tree.published)
      return {
        kind: "published",
        release: released.kind === "failed" ? released : undefined,
        cancellation: outputCancellation(refusal.operation, signal),
      };
    if (released.kind === "failed")
      throw resources.cleanupFailure(outcome, [released]);
  }
  if (outcome.kind === "failed")
    throw outputDirectoryAdmissionRefusal(
      refusal.operation,
      refusal.field,
      outcome.cause,
    );
  throw new Error("Output tree completed without publication");
};

export const desktopOutputFailure = (
  context: {
    readonly provider: string;
    readonly operation: string;
    readonly what: string;
  },
  directory: string,
  completion: DesktopOutputCompletion,
  evidence?: Evidence,
): AnalysisError | undefined => {
  const { release, cancellation } = completion;
  if (cancellation !== undefined && evidence !== undefined)
    cancellation.retainPartialObservation(evidence);
  if (release === undefined) return cancellation;
  const reason = errorMessage(release.cause);
  const error = new ProviderAdapterError(context.provider, context.operation, {
    cause: release.cause,
    userMessage: `The ${context.what} was written to ${directory} and is complete, but its output handles could not be closed: ${reason}.`,
    remediationAction: `Use the written ${context.what}; the handles are released when this process exits.`,
    cleanup: { reason, resources: [directory] },
    ...(evidence === undefined ? {} : { partialObservation: evidence }),
    diagnostics: { output_directory: directory },
  });
  release.lease.bindCleanupError(error);
  return cancellation === undefined
    ? error
    : analysisErrorWithCancellation(error, cancellation);
};

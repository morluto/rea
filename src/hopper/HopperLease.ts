import { realpath } from "node:fs/promises";

import {
  ArtifactFileCleanupFailure,
  bindArtifactFileCleanup,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { HopperStartError } from "./HopperErrors.js";
import {
  OwnedLeaseCleanupFailure,
  type LeaseAcquisition,
  type LeaseFailure,
} from "../process/OwnedLease.js";
import {
  acquireHopperLease,
  hopperLeaseMessage,
} from "../process/HopperLease.js";

export const acquireHopperTargetLease = async (input: {
  readonly targetPath: string;
  readonly targetKind: "executable" | "database";
  readonly loaderArgs: readonly string[];
  readonly runId: string;
  readonly directory?: string;
  readonly resources?: ArtifactResourceScope | undefined;
}): Promise<LeaseAcquisition> => {
  let targetPath: string;
  try {
    targetPath = await realpath(input.targetPath);
  } catch (cause: unknown) {
    throw new HopperStartError({
      cause,
      userMessage: `REA could not resolve Hopper target ${JSON.stringify(input.targetPath)} to a canonical path before reserving the document. Confirm that the target exists and its path is accessible.`,
    });
  }
  return acquireHopperLease({
    ...input,
    failure: hopperLeaseFailure,
    identity: {
      targetPath,
      targetKind: input.targetKind,
      loaderArgs: input.loaderArgs,
    },
  });
};

export const acquireLinuxHopperApplicationLease = (input: {
  readonly runId: string;
  readonly directory?: string;
  readonly resources?: ArtifactResourceScope | undefined;
}): Promise<LeaseAcquisition> =>
  acquireHopperLease({
    ...input,
    failure: hopperLeaseFailure,
    identity: { application: "linux-hopper-demo" },
  });

const hopperLeaseFailure = (
  failure: LeaseFailure,
  cause?: unknown,
): HopperStartError => {
  const primary =
    cause instanceof OwnedLeaseCleanupFailure
      ? cause.primary
      : cause instanceof ArtifactFileCleanupFailure &&
          cause.fileCleanupFailure.outcome.kind === "failed"
        ? cause.fileCleanupFailure.outcome.cause
        : undefined;
  const error = new HopperStartError({
    ...(cause === undefined ? {} : { cause }),
    ...(primary instanceof HopperStartError ? { cleanupPrimary: primary } : {}),
    ...(cause instanceof ArtifactFileCleanupFailure ||
    cause instanceof OwnedLeaseCleanupFailure
      ? { cleanup: cause.cleanup }
      : {}),
    userMessage:
      primary instanceof HopperStartError
        ? (primary.userMessage ?? hopperLeaseMessage(failure))
        : hopperLeaseMessage(failure),
  });
  bindArtifactFileCleanup(cause, error);
  return error;
};

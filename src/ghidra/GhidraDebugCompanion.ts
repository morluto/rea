import { basename, join } from "node:path";

import type { JsonValue } from "../domain/jsonValue.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
} from "../domain/analysisErrorCore.js";
import type { MachODebugCompanion } from "../domain/binaryTargetTypes.js";
import {
  ArtifactFileCleanupFailure,
  ArtifactResourceScope,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  withArtifactRegularFile,
} from "../resources/index.js";
import { writeCompanionDwarf } from "./GhidraCompanionDsym.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  NonRegularFileReadError,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";

export const stageGhidraDebugCompanion = async (
  companion: MachODebugCompanion,
  runtimeRoot: string,
  snapshotPath: string,
  options: {
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
  } = {},
): Promise<JsonValue> => {
  const snapshotName = basename(snapshotPath);
  const stagedBundle = join(runtimeRoot, `${snapshotName}.dSYM`);
  const stagedDirectory = join(stagedBundle, "Contents", "Resources", "DWARF");
  const stagedMember = join(stagedDirectory, snapshotName);
  const resources = options.resourceScope ?? new ArtifactResourceScope();
  const { signal } = options;
  try {
    return await resources.run(
      () =>
        withArtifactRegularFile(
          companion.memberPath,
          resources,
          signal,
          async ({ handle: source }) => {
            const initial = await source.stat({ bigint: true });
            assertArtifactReadActive(signal);
            const expected = BigInt(companion.memberSizeBytes);
            if (initial.size > expected)
              throw new AnalysisArtifactChangedError(
                "open_binary",
                companion.memberPath,
                `The dSYM DWARF member grew beyond its admitted size (${String(companion.memberSizeBytes)} bytes)`,
              );
            if (initial.size !== expected || expected === 0n)
              throw new AnalysisArtifactChangedError(
                "open_binary",
                companion.memberPath,
                "The dSYM DWARF member no longer has its admitted size",
              );
            return writeCompanionDwarf({
              source,
              destination: stagedMember,
              resources,
              signal,
              read: { offset: 0, size: companion.memberSizeBytes },
              stage: companion.memberSlice,
              finish: async (sha256, coverage) => {
                const after = await source.stat({ bigint: true });
                if (after.size > expected)
                  throw new AnalysisArtifactChangedError(
                    "open_binary",
                    companion.memberPath,
                    `The dSYM DWARF member grew beyond its admitted size (${String(companion.memberSizeBytes)} bytes)`,
                  );
                if (
                  coverage.kind !== "complete" ||
                  coverage.bytes !== expected ||
                  sha256 !== companion.memberSha256 ||
                  !sameRegularFileState(initial, after)
                )
                  throw new AnalysisArtifactChangedError(
                    "open_binary",
                    companion.memberPath,
                    `dSYM member digest mismatch: expected ${companion.memberSha256}, observed ${sha256}`,
                  );
                assertArtifactReadActive(signal);
                return {
                  dsym: {
                    source_path: companion.sourcePath,
                    member_sha256: companion.memberSha256,
                    uuid: companion.uuid,
                    staged_member: stagedMember,
                  },
                };
              },
            });
          },
          "follow",
        ),
      signal,
    );
  } catch (cause: unknown) {
    throw mapArtifactFileFailure(
      withCompletedStagingCancellation(cause, signal),
      classifyStagingFailure(companion),
    );
  }
};

const withCompletedStagingCancellation = (
  cause: unknown,
  signal: AbortSignal | undefined,
): unknown => {
  if (
    signal?.aborted !== true ||
    !(cause instanceof ArtifactFileCleanupFailure)
  )
    return cause;
  const physical = cause.fileCleanupFailure;
  if (physical.outcome.kind === "completed") {
    if (physical.completionCancellation !== undefined) return cause;
    return new ArtifactFileCleanupFailure(
      new RegularFileCleanupFailure({
        ...physical,
        completionCancellation: { reason: signal.reason },
      }),
      cause.cleanupLease,
    );
  }
  if (
    physical.operationFailure === undefined &&
    physical.outcome.cause instanceof ArtifactFileCleanupFailure
  ) {
    const inner = withCompletedStagingCancellation(
      physical.outcome.cause,
      signal,
    );
    if (Object.is(inner, physical.outcome.cause)) return cause;
    return new ArtifactFileCleanupFailure(
      new RegularFileCleanupFailure({
        ...physical,
        outcome: { kind: "failed", cause: inner },
      }),
      cause.cleanupLease,
    );
  }
  return cause;
};

const classifyStagingFailure =
  (companion: MachODebugCompanion) =>
  (cause: unknown): unknown => {
    if (cause instanceof NonRegularFileReadError)
      return new AnalysisArtifactChangedError(
        "open_binary",
        companion.memberPath,
        "The admitted dSYM DWARF member is no longer a regular file",
        { cause },
      );
    if (!(cause instanceof Error) || !("code" in cause)) return cause;
    const path =
      "path" in cause && typeof cause.path === "string"
        ? cause.path
        : companion.memberPath;
    if (path !== companion.memberPath) return cause;
    if (cause.code === "EACCES" || cause.code === "EPERM")
      return new AnalysisAccessDeniedError("open_binary", path, cause.code, {
        cause,
      });
    if (
      cause.code === "ENOENT" ||
      cause.code === "ENOTDIR" ||
      cause.code === "ELOOP"
    )
      return new AnalysisArtifactChangedError(
        "open_binary",
        path,
        `The admitted dSYM DWARF member is no longer readable (${cause.code})`,
        { cause },
      );
    return cause;
  };

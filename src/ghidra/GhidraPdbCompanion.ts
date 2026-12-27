import { dirname, join } from "node:path";

import type { JsonValue } from "../domain/jsonValue.js";
import {
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
} from "../domain/analysisErrorCore.js";
import type { PdbCompanion } from "../domain/binaryTargetTypes.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  withArtifactRegularFile,
} from "../resources/index.js";
import { NonRegularFileReadError } from "../filesystem/RegularFile.js";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import { writeCompanionDwarf } from "./GhidraCompanionDsym.js";

export const stageGhidraPdbCompanion = async (
  companion: PdbCompanion,
  snapshotPath: string,
  options: {
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
  } = {},
): Promise<JsonValue> => {
  const staged = join(dirname(snapshotPath), companion.stagedFileName);
  const resources = options.resourceScope ?? new ArtifactResourceScope();
  const { signal } = options;
  const changed = (message: string, cause?: unknown) =>
    new AnalysisArtifactChangedError(
      "open_binary",
      companion.sourcePath,
      message,
      cause === undefined ? undefined : { cause },
    );
  try {
    return await resources.run(() =>
      withArtifactRegularFile(
        companion.sourcePath,
        resources,
        signal,
        async ({ handle: source }) => {
          const initial = await source.stat({ bigint: true });
          assertArtifactReadActive(signal);
          if (initial.size !== BigInt(companion.sizeBytes))
            throw changed("The admitted PDB no longer has its admitted size");
          return writeCompanionDwarf({
            source,
            destination: staged,
            resources,
            signal,
            read: { offset: 0, size: companion.sizeBytes },
            finish: async (sha256, coverage) => {
              const after = await source.stat({ bigint: true });
              if (
                coverage.kind !== "complete" ||
                coverage.bytes !== BigInt(companion.sizeBytes) ||
                sha256 !== companion.sha256 ||
                !sameRegularFileState(initial, after)
              )
                throw changed(
                  `PDB digest mismatch: expected ${companion.sha256}, observed ${sha256}`,
                );
              assertArtifactReadActive(signal);
              return {
                pdb: {
                  source_path: companion.sourcePath,
                  sha256: companion.sha256,
                  guid: companion.guid,
                  age: companion.age,
                  staged_file: staged,
                },
              };
            },
          });
        },
        "follow",
      ),
    );
  } catch (cause: unknown) {
    throw mapArtifactFileFailure(cause, (failure: unknown): unknown => {
      if (failure instanceof NonRegularFileReadError)
        return changed("The admitted PDB is no longer a regular file", failure);
      if (!(failure instanceof Error) || !("code" in failure)) return failure;
      if (failure.code === "EACCES" || failure.code === "EPERM")
        return new AnalysisAccessDeniedError(
          "open_binary",
          companion.sourcePath,
          failure.code,
          { cause: failure },
        );
      if (
        failure.code === "ENOENT" ||
        failure.code === "ENOTDIR" ||
        failure.code === "ELOOP"
      )
        return changed(
          `The admitted PDB is no longer readable (${String(failure.code)})`,
          failure,
        );
      return failure;
    });
  }
};

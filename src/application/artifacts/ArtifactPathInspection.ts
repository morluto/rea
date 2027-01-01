import { stat } from "node:fs/promises";

import { absoluteCallerPath } from "../../filesystem/callerPath.js";

import { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
} from "../../domain/analysisErrorCore.js";
import {
  withEvidenceCallerInputPath,
  type Evidence,
} from "../../domain/evidence.js";
import type { ArtifactPathSource } from "./ArtifactComparisonEvidence.js";
import type {
  AnalysisExecution,
  ExecutionOptions,
  RetainedResourceScope,
} from "../../ports/AnalysisProvider.js";
import { translateArtifactFailure } from "../../resources/index.js";
import type { InspectArtifactDirectory } from "../../ports/artifacts/ArtifactDirectoryInspectionPort.js";
import type { DirectAnalysisDependencies } from "../DirectAnalysisDependencies.js";
import {
  managedAnalysisCleanupFailure,
  withSessionCleanup,
} from "../DirectAnalysisCleanup.js";

export interface ArtifactPathInspectionDependencies {
  readonly inspectArtifactDirectory: InspectArtifactDirectory;
  readonly createArtifactBinarySession: DirectAnalysisDependencies["createArtifactBinarySession"];
}

export const selectedArtifactDirectory = async (
  path: string,
  signal?: AbortSignal,
): Promise<Result<string | undefined, AnalysisError>> => {
  if (signal?.aborted) return err(cancelledBy("inspect_artifact", signal));
  const absolute = absoluteCallerPath(path);
  const directory = await stat(absolute).then(
    (metadata) => (metadata.isDirectory() ? absolute : undefined),
    () => undefined,
  );
  return signal?.aborted
    ? err(cancelledBy("inspect_artifact", signal))
    : ok(directory);
};

export const runInRetainedArtifactScope = async <T>(
  retained: RetainedResourceScope | undefined,
  path: string,
  operation: () => Promise<Result<T, AnalysisError>>,
  signal?: AbortSignal,
): Promise<Result<T, AnalysisError>> => {
  if (retained === undefined) return operation();
  try {
    return await retained.run(operation, signal, (reason) => {
      throw cancelledBy("inspect_artifact", carriedReason(reason));
    });
  } catch (cause: unknown) {
    return err(translateArtifactFailure("inspect_artifact", path, cause));
  }
};

const inspectedInventory = (
  execution: AnalysisExecution,
  path: string,
): Evidence | undefined => {
  const inventory = execution.sourceEvidence?.find(
    (evidence) => evidence.operation === "inventory_artifact",
  );
  return inventory === undefined
    ? undefined
    : withEvidenceCallerInputPath(inventory, path);
};

export const executeArtifactPathInspection = async (
  dependencies: ArtifactPathInspectionDependencies,
  path: string,
  parameters: Readonly<Record<string, JsonValue>>,
  options: ExecutionOptions = {},
  retained?: RetainedResourceScope,
): Promise<Result<AnalysisExecution, AnalysisError>> =>
  runInRetainedArtifactScope(
    retained,
    path,
    async () => {
      const directory = await selectedArtifactDirectory(path, options.signal);
      if (!directory.ok) return directory;
      if (directory.value !== undefined)
        return dependencies.inspectArtifactDirectory(
          directory.value,
          parameters,
          options,
          retained,
        );
      const session = await dependencies.createArtifactBinarySession();
      let completedInspection: AnalysisExecution | undefined;
      const finalized = await withSessionCleanup(
        session,
        async () => {
          const opened = await session.open(
            path,
            options.signal === undefined ? {} : { signal: options.signal },
          );
          if (!opened.ok) return opened;
          const execution = await session.execute(
            "inspect_artifact",
            parameters,
            options,
          );
          if (execution.ok) completedInspection = execution.value;
          return execution;
        },
        managedAnalysisCleanupFailure,
        retained === undefined
          ? undefined
          : {
              scope: retained,
              resource: `artifact inspection session for ${path}`,
              translateFailure: (cause) =>
                translateArtifactFailure("inspect_artifact", path, cause),
            },
      );
      if (!finalized.ok && completedInspection !== undefined) {
        const inventory = inspectedInventory(completedInspection, path);
        if (inventory !== undefined)
          finalized.error.retainPartialObservation(inventory);
      }
      return finalized;
    },
    options.signal,
  );

export const inventoryArtifactPath = async (
  dependencies: ArtifactPathInspectionDependencies,
  source: ArtifactPathSource,
  signal: AbortSignal | undefined,
  retained?: RetainedResourceScope,
): Promise<Result<Evidence, AnalysisError>> => {
  const execution = await executeArtifactPathInspection(
    dependencies,
    source.path,
    { integrity_policy: source.integrity_policy },
    signal === undefined ? {} : { signal },
    retained,
  );
  if (!execution.ok) return execution;
  const inventory = inspectedInventory(execution.value, source.path);
  return inventory === undefined
    ? err(
        new AnalysisOutputError(
          "compare_artifacts",
          "Artifact inspection returned no inventory Evidence.",
        ),
      )
    : ok(inventory);
};

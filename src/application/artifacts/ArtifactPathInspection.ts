import { stat } from "node:fs/promises";

import { absoluteCallerPath } from "../../filesystem/callerPath.js";

import { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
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
import {
  type ArtifactResourceScope,
  translateArtifactFailure,
} from "../../resources/index.js";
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
): Promise<string | undefined> => {
  const absolute = absoluteCallerPath(path);
  return stat(absolute).then(
    (metadata) => (metadata.isDirectory() ? absolute : undefined),
    () => undefined,
  );
};

export const runInRetainedArtifactScope = async <T>(
  retained: RetainedResourceScope | undefined,
  path: string,
  operation: () => Promise<Result<T, AnalysisError>>,
): Promise<Result<T, AnalysisError>> => {
  if (retained === undefined) return operation();
  try {
    return await retained.run(operation);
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
  runInRetainedArtifactScope(retained, path, async () => {
    const directory = await selectedArtifactDirectory(path);
    if (directory !== undefined)
      return dependencies.inspectArtifactDirectory(
        directory,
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
      (value, error) => {
        retained?.retain(
          {
            close: async () => {
              const closed = await session.close();
              if (!closed.ok) throw closed.error;
            },
            cleanupResources: error.cleanupResources,
          },
          `artifact inspection session for ${path}`,
        );
        return managedAnalysisCleanupFailure(value, error);
      },
    );
    if (!finalized.ok && completedInspection !== undefined) {
      const inventory = inspectedInventory(completedInspection, path);
      if (inventory !== undefined)
        finalized.error.retainPartialObservation(inventory);
    }
    return finalized;
  });

export const retainedInArtifactScope = (
  scope: ArtifactResourceScope,
): RetainedResourceScope => ({
  retain: (owner, resource) =>
    scope.retain({
      kind: "lease",
      resource,
      lease: { release: () => owner.close() },
    }),
  run: (operation) => scope.run(operation),
});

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

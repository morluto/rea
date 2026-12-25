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
  readonly inspectArtifactDirectory: (
    ...args: [...Parameters<InspectArtifactDirectory>, inventoryOnly?: boolean]
  ) => ReturnType<InspectArtifactDirectory>;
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

export const executeArtifactPathInspection = async (
  dependencies: ArtifactPathInspectionDependencies,
  path: string,
  parameters: Readonly<Record<string, JsonValue>>,
  options: ExecutionOptions = {},
  retained?: RetainedResourceScope,
  inventoryOnly = false,
): Promise<Result<AnalysisExecution, AnalysisError>> =>
  runInRetainedArtifactScope(retained, path, async () => {
    const directory = await selectedArtifactDirectory(path);
    if (directory !== undefined)
      return dependencies.inspectArtifactDirectory(
        directory,
        parameters,
        options,
        retained,
        inventoryOnly,
      );
    const session = await dependencies.createArtifactBinarySession();
    return withSessionCleanup(
      session,
      async () => {
        const opened = await session.open(
          path,
          options.signal === undefined ? {} : { signal: options.signal },
        );
        if (!opened.ok) return opened;
        return session.execute("inspect_artifact", parameters, options);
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
    true,
  );
  if (!execution.ok) return execution;
  const inventory = execution.value.sourceEvidence?.find(
    (evidence) => evidence.operation === "inventory_artifact",
  );
  return inventory === undefined
    ? err(
        new AnalysisOutputError(
          "compare_artifacts",
          "Artifact inspection returned no inventory Evidence.",
        ),
      )
    : ok(withEvidenceCallerInputPath(inventory, source.path));
};

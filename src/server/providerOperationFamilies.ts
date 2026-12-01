import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { ManagedBinarySessionPort } from "../application/binary/BinarySessionPort.js";
import { runManagedProviderExecution } from "../application/DirectAnalysis.js";
import { isManagedToolName } from "../contracts/managed/managedToolContracts.js";
import { artifactExtractionInputSchema } from "../contracts/artifactToolContracts.js";
import { createArtifactExtractionDestination } from "../application/artifacts/ArtifactExtractionDestination.js";
import {
  executeArtifactPathInspection,
  runInRetainedArtifactScope,
  type ArtifactPathInspectionDependencies,
} from "../application/artifacts/ArtifactPathInspection.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err } from "../domain/result.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { ProviderOperation } from "./providerOperationToolHandler.js";

/**
 * Route managed PE/CLI operations to the execution-free managed reader. A
 * call without `path` reads the active target when it is a managed PE; the
 * router keeps no selection of its own, so close, reset and target switches
 * cannot leave an earlier path in effect.
 */
export const managedAnalysisForAdmission =
  (
    activeTarget: (() => BinaryTarget | undefined) | undefined,
    createManagedBinarySession: () =>
      | ManagedBinarySessionPort
      | Promise<ManagedBinarySessionPort>,
  ): ((analysis: AnalysisOperationPort) => AnalysisOperationPort) =>
  (analysis) => ({
    execute: async (operation, parameters, executionOptions) => {
      if (!isManagedToolName(operation))
        return analysis.execute(operation, parameters, executionOptions);
      const requestedPath = parameters.path;
      const target = activeTarget?.();
      const path =
        typeof requestedPath === "string"
          ? requestedPath
          : target?.format === "pe" && target.managed
            ? target.path
            : undefined;
      if (path === undefined)
        return err(missingManagedTarget(operation, target !== undefined));
      return runManagedProviderExecution(
        { createManagedBinarySession },
        path,
        operation,
        executionOptions?.signal,
        parameters,
      );
    },
  });

/** Omitting `path` conforms to the schema; the session supplies no managed target. */
const missingManagedTarget = (
  operation: string,
  targetOpen: boolean,
): AnalysisInputError => {
  const message = targetOpen
    ? "The open target is not a managed PE/CLI image, and no path was given."
    : "No managed PE/CLI target is open, and no path was given.";
  const remediationAction =
    "Pass path with an absolute managed PE/CLI path, or open one with open_binary.";
  return new AnalysisInputError(
    operation,
    {
      userMessage: `${message} ${remediationAction}`,
      remediationAction,
      conformsToInputContract: true,
    },
    [{ path: ["path"], reason: "missing_argument", message }],
  );
};

/**
 * Route an `inspect_artifact` call that names a path to the path's own
 * inspection, independently of the open target; a call without one keeps
 * inspecting the open target. The path is a selection, not an inventory
 * parameter, so the provider receives the remaining fields.
 */
export const artifactAnalysisForAdmission =
  (
    createPathInspection: () => Promise<ArtifactPathInspectionDependencies>,
  ): ((analysis: AnalysisOperationPort) => AnalysisOperationPort) =>
  (analysis) => ({
    execute: async (operation, parameters, executionOptions) => {
      const { path, ...inventoryParameters } = parameters;
      if (
        operation === "inspect_apple_localizations" &&
        typeof path === "string"
      ) {
        const inspect = (await createPathInspection()).inspectLocalizationPath;
        if (inspect !== undefined)
          return runInRetainedArtifactScope(
            analysis.resourceScope,
            path,
            () =>
              inspect(
                absoluteCallerPath(path),
                inventoryParameters,
                executionOptions,
                analysis.resourceScope,
              ),
            operation,
          );
      }
      if (operation !== "inspect_artifact" || typeof path !== "string")
        return analysis.execute(operation, parameters, executionOptions);
      return executeArtifactPathInspection(
        await createPathInspection(),
        path,
        inventoryParameters,
        executionOptions,
        analysis.resourceScope,
      );
    },
  });

/** The explicit localization path selects its own subject, even with an open target. */
export const artifactCallerInputPath = (
  operation: ProviderOperation,
  parameters: Readonly<Record<string, JsonValue>>,
): string | undefined =>
  operation === "inspect_apple_localizations" &&
  typeof parameters.path === "string"
    ? parameters.path
    : undefined;

/** Extraction writes under a destination REA creates for the caller's root. */
export const artifactExecutionParameters = (
  operation: ProviderOperation,
  parameters: Readonly<Record<string, JsonValue>>,
): Readonly<Record<string, JsonValue>> => {
  if (operation !== "extract_artifact") return parameters;
  const execution = artifactExtractionInputSchema
    .omit({ detail: true })
    .parse(parameters);
  return {
    ...execution,
    output_root: createArtifactExtractionDestination(execution.output_root),
  };
};

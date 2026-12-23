import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { ManagedBinarySessionPort } from "../application/binary/BinarySessionPort.js";
import { runManagedProviderExecution } from "../application/DirectAnalysis.js";
import { isManagedToolName } from "../contracts/managed/managedToolContracts.js";
import { artifactExtractionInputSchema } from "../contracts/artifactToolContracts.js";
import { createArtifactExtractionDestination } from "../application/artifacts/ArtifactExtractionDestination.js";
import {
  executeArtifactPathInspection,
  type ArtifactPathInspectionDependencies,
} from "../application/artifacts/ArtifactPathInspection.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err } from "../domain/result.js";
import type { ProviderOperation } from "./providerOperationToolHandler.js";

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

export const artifactAnalysisForAdmission =
  (
    createPathInspection: () => Promise<ArtifactPathInspectionDependencies>,
  ): ((analysis: AnalysisOperationPort) => AnalysisOperationPort) =>
  (analysis) => ({
    execute: async (operation, parameters, executionOptions) => {
      const { path, ...inventoryParameters } = parameters;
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

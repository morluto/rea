import { absoluteCallerPath } from "../../filesystem/callerPath.js";

import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../domain/artifactGraph.js";
import type { AnalysisPartialObservation } from "../../domain/analysisErrorBase.js";
import {
  scanCanonicalArtifactInventoryInScope,
  scanCanonicalArtifactInventoryForExtractionInScope,
  scanCanonicalWithMemberAccessInScope,
} from "./scanCanonical.js";
import type {
  ArtifactInventoryMemberAccess,
  ArtifactInventoryOptions,
} from "./types.js";
import type { ArtifactInventorySnapshot } from "../../domain/artifactInventorySnapshot.js";
import type { ArtifactEmbeddedFormatProbeFacts } from "../ArtifactEmbeddedFormatProbes.js";
import { isRecord } from "../../kernel/isRecord.js";
import {
  abortIfNeeded,
  resolveArtifactSourcePath,
} from "../../resources/index.js";

const inventoryResultInput = (
  snapshot: Readonly<Record<string, unknown>>,
  readerLimits: ArtifactInventoryOptions["readerLimits"],
) => ({
  ...snapshot,
  ...(readerLimits === undefined ? {} : { effective_limits: readerLimits }),
});

export const capturedArtifactInventory = (
  observation: AnalysisPartialObservation | undefined,
  readerLimits: ArtifactInventoryOptions["readerLimits"],
): ArtifactInventoryResult | undefined => {
  if (
    observation?.kind !== "artifact-inventory" ||
    !isRecord(observation.inventory)
  )
    return undefined;
  const parsed = artifactInventoryResultSchema.safeParse(
    inventoryResultInput(observation.inventory, readerLimits),
  );
  return parsed.success ? parsed.data : undefined;
};

export const inventoryArtifact = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
): Promise<ArtifactInventoryResult> => {
  const snapshot = await options.resourceScope.run(() =>
    scanArtifactInventoryInScope(inputPath, options),
  );
  return artifactInventoryResultSchema.parse(
    inventoryResultInput(snapshot, options.readerLimits),
  );
};

export const inventoryArtifactInScope = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
): Promise<ArtifactInventoryResult> =>
  artifactInventoryResultSchema.parse(
    await scanArtifactInventoryInScope(inputPath, options),
  );

export const withArtifactInventoryMembersInScope = async <T>(
  inputPath: string,
  options: ArtifactInventoryOptions,
  consume: (
    inventory: ArtifactInventoryResult,
    members: ArtifactInventoryMemberAccess,
  ) => Promise<T>,
): Promise<T> => {
  abortIfNeeded(options.signal);
  const path = await resolveArtifactSourcePath(inputPath);
  return scanCanonicalWithMemberAccessInScope(
    path,
    options,
    (snapshot, members) =>
      consume(artifactInventoryResultSchema.parse(snapshot), members),
    undefined,
    absoluteCallerPath(options.selectedPath ?? inputPath),
  );
};

export const scanArtifactInventoryInScope = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
): Promise<ArtifactInventorySnapshot> => {
  abortIfNeeded(options.signal);
  const path = await resolveArtifactSourcePath(inputPath);
  return scanCanonicalArtifactInventoryInScope(
    path,
    options,
    undefined,
    absoluteCallerPath(options.selectedPath ?? inputPath),
  );
};

export const scanArtifactInventoryForExtractionInScope = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
  probeFacts?: ArtifactEmbeddedFormatProbeFacts,
) => {
  abortIfNeeded(options.signal);
  const path = await resolveArtifactSourcePath(inputPath);
  return scanCanonicalArtifactInventoryForExtractionInScope(
    path,
    options,
    probeFacts,
    absoluteCallerPath(options.selectedPath ?? inputPath),
  );
};

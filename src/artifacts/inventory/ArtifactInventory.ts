import { absoluteCallerPath } from "../../filesystem/callerPath.js";

import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../domain/artifactGraph.js";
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
import {
  abortIfNeeded,
  resolveArtifactSourcePath,
} from "../../resources/index.js";

/** Inventory one local artifact and return every graph collection inline. */
export const inventoryArtifact = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
): Promise<ArtifactInventoryResult> => {
  const snapshot = await options.resourceScope.run(() =>
    scanArtifactInventoryInScope(inputPath, options),
  );
  return artifactInventoryResultSchema.parse({
    ...snapshot,
    ...(options.readerLimits === undefined
      ? {}
      : { effective_limits: options.readerLimits }),
  });
};

/** Inventory under an admission the caller already holds on its scope. */
export const inventoryArtifactInScope = async (
  inputPath: string,
  options: ArtifactInventoryOptions,
): Promise<ArtifactInventoryResult> =>
  artifactInventoryResultSchema.parse(
    await scanArtifactInventoryInScope(inputPath, options),
  );

/** Inventory and pass live member readers to a scoped consumer before closing them. */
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

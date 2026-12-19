import type { ArtifactOccurrence } from "../domain/artifactGraph.js";
import type { ArtifactReader } from "../resources/index.js";
import {
  ARTIFACT_FORMATS,
  type ArtifactReaderConstruction,
} from "./artifactFormats.js";

export type ArtifactReaderFormat = {
  [Id in keyof typeof ARTIFACT_FORMATS]: (typeof ARTIFACT_FORMATS)[Id] extends {
    readonly createReader: (
      path: string,
      options: ArtifactReaderConstruction,
    ) => ArtifactReader;
  }
    ? Id
    : never;
}[keyof typeof ARTIFACT_FORMATS];

export function createArtifactReader(
  path: string,
  format: ArtifactReaderFormat,
  options: ArtifactReaderConstruction,
): ArtifactReader;
export function createArtifactReader(
  path: string,
  format: ArtifactOccurrence["artifact_format"],
  options: ArtifactReaderConstruction,
): ArtifactReader | undefined;
export function createArtifactReader(
  path: string,
  format: ArtifactOccurrence["artifact_format"],
  options: ArtifactReaderConstruction,
): ArtifactReader | undefined {
  const descriptor = ARTIFACT_FORMATS[format];
  return "createReader" in descriptor
    ? descriptor.createReader(path, options)
    : undefined;
}

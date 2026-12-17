import {
  ArtifactReaderFailure,
  normalizeArtifactPath,
} from "../../resources/index.js";

export const logicalResourcePath = (name: string): string | null => {
  try {
    return normalizeArtifactPath(name);
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

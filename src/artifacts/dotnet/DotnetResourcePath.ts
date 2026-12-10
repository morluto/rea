import {
  ArtifactReaderFailure,
  normalizeArtifactPath,
} from "../../resources/index.js";

/** A resource name as a logical path, or null when it is not a safe path. */
export const logicalResourcePath = (name: string): string | null => {
  try {
    return normalizeArtifactPath(name);
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

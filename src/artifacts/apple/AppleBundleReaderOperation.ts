import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import {
  DirectoryArtifactReader,
  translateArtifactOperationFailure,
  type ArtifactResourceScope,
} from "../../resources/index.js";

/** Release a resource after its operation, preserving a typed primary failure. */
export const withBundleReader = async <T>(
  name: string,
  resources: ArtifactResourceScope,
  bundlePath: string,
  read: (reader: DirectoryArtifactReader) => Promise<T>,
): Promise<T> => {
  const reader = new DirectoryArtifactReader(bundlePath);
  let outcome:
    | { kind: "completed"; value: T }
    | { kind: "failed"; cause: unknown };
  try {
    outcome = { kind: "completed", value: await read(reader) };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  const released = await resources.release({
    kind: "reader",
    reader,
    resource: bundlePath,
  });
  if (released.kind === "failed") {
    if (outcome.kind === "failed" && outcome.cause instanceof AnalysisError) {
      const cleanup = translateArtifactOperationFailure(
        name,
        resources.cleanupFailure({ kind: "completed" }, [released]),
      );
      throw analysisErrorWithCleanupDependencies(outcome.cause, cleanup, name);
    }
    throw resources.cleanupFailure(outcome, [released]);
  }
  if (outcome.kind === "failed") throw outcome.cause;
  return outcome.value;
};

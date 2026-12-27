import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import {
  DirectoryArtifactReader,
  translateArtifactOperationFailure,
  type ArtifactReader,
  type ArtifactResourceScope,
} from "../../resources/index.js";

export const withBundleReader = <T>(
  name: string,
  resources: ArtifactResourceScope,
  bundlePath: string,
  read: (reader: DirectoryArtifactReader) => Promise<T>,
): Promise<T> =>
  withOwnedArtifactReader(
    name,
    resources,
    { path: bundlePath, reader: new DirectoryArtifactReader(bundlePath) },
    read,
  );

export const withOwnedArtifactReader = async <T, Reader extends ArtifactReader>(
  name: string,
  resources: ArtifactResourceScope,
  { path, reader }: { readonly path: string; readonly reader: Reader },
  read: (reader: Reader) => Promise<T>,
): Promise<T> => {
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
    resource: path,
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

import { onTestFinished } from "vitest";
import { ArtifactReaderFailure } from "../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";

export const createTestArtifactResourceScope = (
  registerCleanup: typeof onTestFinished = onTestFinished,
): ArtifactResourceScope => {
  const resources = new ArtifactResourceScope();
  registerCleanup(() => resources.close());
  return resources;
};

export const withArtifactResourceScope = async <T>(
  operation: (resourceScope: ArtifactResourceScope) => Promise<T>,
  registerCleanup: typeof onTestFinished = onTestFinished,
): Promise<T> => {
  const resourceScope = createTestArtifactResourceScope(registerCleanup);
  let outcome:
    | { readonly kind: "completed"; readonly value: T }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    outcome = {
      kind: "completed",
      value: await operation(resourceScope),
    };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  try {
    await resourceScope.close();
  } catch (cleanupCause: unknown) {
    if (outcome.kind === "failed")
      throw ArtifactReaderFailure.withCleanup(
        outcome.cause,
        ArtifactReaderFailure.cleanupObservation(
          cleanupCause,
          "artifact resources",
        ),
      );
    throw cleanupCause;
  }
  if (outcome.kind === "failed") throw outcome.cause;
  return outcome.value;
};

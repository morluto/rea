import { ok } from "../domain/result.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { registerCliScopeCleanup } from "./cliResources.js";

const retainBatch = registerCliScopeCleanup(
  "batch",
  "Batch cleanup remains incomplete",
);
export type OwnBatchResource = (
  label: string,
  close: () => Promise<void>,
) => void;

export const withBatchResources = async (
  signal: AbortSignal,
  run: (own: OwnBatchResource) => Promise<boolean>,
) => {
  const scope = new ArtifactResourceScope();
  const resources = scope.forCloseOwners();
  const own: OwnBatchResource = (label, close) => {
    let pending: readonly string[] = [label];
    resources.retain(
      {
        get cleanupResources() {
          return pending;
        },
        async close() {
          try {
            await close();
          } catch (cause: unknown) {
            pending = ArtifactReaderFailure.cleanupObservation(
              cause,
              label,
            ).resources;
            throw cause;
          }
        },
      },
      label,
    );
  };
  return finalizedResult(
    await runOwned(async () => ok(await run(own)), {
      providerId: "rea-batch",
      operation: "batch",
      signal,
      diagnostics: (failed) => ({ batch_failed: failed }),
      close: async () => {
        try {
          await scope.close();
        } catch (cause: unknown) {
          retainBatch(scope);
          throw cause;
        }
      },
    }),
  );
};

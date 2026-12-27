import { openBinaryTargetSelection } from "../../contracts/sessionLifecycleInputs.js";
import type {
  ArtifactBatchConcurrency,
  ArtifactBatchManifest,
} from "../../domain/artifactBatchManifest.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../../domain/analysisErrorProjection.js";
import type { Evidence } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";
import { translateArtifactFailure } from "../../resources/index.js";

type Item = ArtifactBatchManifest["items"][number];
type Inspection = (
  path: string,
  parameters: Pick<Item, "integrity_policy" | "artifact_limits">,
  signal: AbortSignal,
  selection: ReturnType<typeof openBinaryTargetSelection>,
) => Promise<Result<Evidence, AnalysisErrorProjection>>;
type ArtifactBatchRecord = Pick<Item, "id" | "path"> &
  (
    | { status: "ok"; result: Evidence }
    | { status: "error"; error: AnalysisErrorProjection }
  );

const inspectItem = async (
  item: Item,
  signal: AbortSignal,
  inspect: Inspection,
): Promise<ArtifactBatchRecord> => {
  const {
    id,
    path,
    format,
    flash_offset,
    partition_table_offset,
    ...parameters
  } = item;
  try {
    if (signal.aborted) throw cancelledBy("inspect_artifact", signal);
    const selection = openBinaryTargetSelection({
      format,
      flash_offset,
      partition_table_offset,
    });
    const outcome = await inspect(path, parameters, signal, selection);
    return outcome.ok
      ? { id, path, status: "ok", result: outcome.value }
      : { id, path, status: "error", error: outcome.error };
  } catch (cause: unknown) {
    const failure = translateArtifactFailure("inspect_artifact", path, cause);
    return {
      id,
      path,
      status: "error",
      error: projectAnalysisError(failure, "invocation"),
    };
  }
};

export const runArtifactBatch = async (
  manifest: ArtifactBatchManifest,
  concurrency: ArtifactBatchConcurrency,
  signal: AbortSignal,
  inspect: Inspection,
) => {
  const total = manifest.items.length;
  const items: ArtifactBatchRecord[] = [];
  const pending = manifest.items.entries();
  let succeeded = 0;
  const worker = async () => {
    for (const [index, item] of pending) {
      const record = await inspectItem(item, signal, inspect);
      items[index] = record;
      if (record.status === "ok") succeeded++;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, total) }, worker),
  );
  return { summary: { total, succeeded, failed: total - succeeded }, items };
};

import { z } from "zod";

import type {
  AnalysisError,
  AnalysisPartialObservation,
} from "./analysisErrorBase.js";
import { err, type Result } from "./result.js";
import type { SavedAnalysisSnapshot } from "./savedAnalysisSnapshot.js";

export const discardedCheckpointEditsSchema = z
  .strictObject({
    status: z.literal("discarded"),
    reason: z
      .literal("superseded")
      .describe(
        "Another session published this target's checkpoint first, so the save was refused.",
      ),
    directory: z
      .string()
      .min(1)
      .describe("Checkpoint directory whose current generation is unchanged."),
  })
  .describe(
    "This session's Program edits were released unsaved; reopen the target and reapply them to the current checkpoint.",
  );

export type DiscardedCheckpointEdits = z.infer<
  typeof discardedCheckpointEditsSchema
>;

export const retainedDatabaseReceiptSchema = z.strictObject({
  workspace: z.string().min(1),
  idb_path: z.string().min(1).exactOptional(),
  save: z.enum(["saved", "not_requested", "unknown"]),
  reason: z.string().min(1),
});

export type RetainedDatabaseReceipt = z.infer<
  typeof retainedDatabaseReceiptSchema
>;

export type CheckpointCloseReport = {
  readonly checkpoint: DiscardedCheckpointEdits;
};

export type EngineCloseReport =
  | (CheckpointCloseReport & {
      readonly retained_database?: RetainedDatabaseReceipt;
    })
  | {
      readonly checkpoint?: DiscardedCheckpointEdits;
      readonly retained_database: RetainedDatabaseReceipt;
    };

export type ClosedWithSnapshot = SavedAnalysisSnapshot &
  Partial<EngineCloseReport>;

export type CloseValue = EngineCloseReport | ClosedWithSnapshot | null;

export type CloseOutcomePartialObservation = {
  readonly saved_snapshot?: SavedAnalysisSnapshot;
  readonly checkpoint?: DiscardedCheckpointEdits;
  readonly retained_database?: RetainedDatabaseReceipt;
  readonly cleanup_observation?: AnalysisPartialObservation;
};

type CloseFacts = Pick<
  CloseOutcomePartialObservation,
  "saved_snapshot" | "checkpoint" | "retained_database"
>;

const isCloseOutcome = (
  observation: AnalysisPartialObservation | undefined,
): observation is CloseOutcomePartialObservation =>
  typeof observation === "object" &&
  observation !== null &&
  !("kind" in observation) &&
  ("saved_snapshot" in observation ||
    "checkpoint" in observation ||
    "retained_database" in observation);

const factsOfValue = (value: CloseValue): CloseFacts => {
  if (value === null) return {};
  const { checkpoint, retained_database, ...rest } = value;
  return {
    ...("path" in rest ? { saved_snapshot: rest } : {}),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(retained_database === undefined ? {} : { retained_database }),
  };
};

const observationOf = (
  outcome: Result<CloseValue, AnalysisError>,
): CloseOutcomePartialObservation => {
  if (outcome.ok) return factsOfValue(outcome.value);
  const observation = outcome.error.partialObservation;
  if (observation === undefined) return {};
  return isCloseOutcome(observation)
    ? observation
    : { cleanup_observation: observation };
};

export const retainCloseOutcome = <Failure extends AnalysisError>(
  error: Failure,
  ...sources: readonly (CloseFacts | null | Result<CloseValue, AnalysisError>)[]
): Failure => {
  let { saved_snapshot, checkpoint, retained_database, cleanup_observation } =
    observationOf(err(error));
  for (const source of sources) {
    if (source === null) continue;
    const facts: CloseOutcomePartialObservation =
      "ok" in source ? observationOf(source) : source;
    saved_snapshot ??= facts.saved_snapshot;
    checkpoint ??= facts.checkpoint;
    retained_database ??= facts.retained_database;
    cleanup_observation ??= facts.cleanup_observation;
  }
  if (
    saved_snapshot === undefined &&
    checkpoint === undefined &&
    retained_database === undefined
  )
    return error;
  error.partialObservation = Object.freeze({
    ...(saved_snapshot === undefined
      ? {}
      : { saved_snapshot: Object.freeze({ ...saved_snapshot }) }),
    ...(checkpoint === undefined
      ? {}
      : { checkpoint: Object.freeze({ ...checkpoint }) }),
    ...(retained_database === undefined
      ? {}
      : { retained_database: Object.freeze({ ...retained_database }) }),
    ...(cleanup_observation === undefined ? {} : { cleanup_observation }),
  });
  return error;
};

export const engineCloseReportOf = (
  ...outcomes: readonly Result<CloseValue, AnalysisError>[]
): EngineCloseReport | null => {
  let checkpoint: DiscardedCheckpointEdits | undefined;
  let retainedDatabase: RetainedDatabaseReceipt | undefined;
  for (const outcome of outcomes) {
    const facts = observationOf(outcome);
    checkpoint ??= facts.checkpoint;
    retainedDatabase ??= facts.retained_database;
  }
  if (retainedDatabase === undefined)
    return checkpoint === undefined ? null : { checkpoint };
  return {
    ...(checkpoint === undefined ? {} : { checkpoint }),
    retained_database: retainedDatabase,
  };
};

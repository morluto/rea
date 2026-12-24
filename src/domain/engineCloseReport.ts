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

export const discardedSessionEditsSchema = z
  .strictObject({
    status: z.literal("discarded"),
    scope: z.literal("session-analysis-database"),
    edits: z
      .array(z.string().min(1))
      .min(1)
      .describe("Kinds of edit released, such as annotation, flag or type."),
  })
  .describe(
    "Edits held in the engine's in-memory analysis database were released unsaved; they were never written to the artifact. Reopen the target and reapply them.",
  );

export type DiscardedSessionEdits = z.infer<typeof discardedSessionEditsSchema>;

export type EngineCloseReport =
  | { readonly checkpoint: DiscardedCheckpointEdits }
  | { readonly session_edits: DiscardedSessionEdits };

export type ClosedWithSnapshot = SavedAnalysisSnapshot & {
  readonly checkpoint?: DiscardedCheckpointEdits;
  readonly session_edits?: DiscardedSessionEdits;
};

export type CloseValue = EngineCloseReport | ClosedWithSnapshot | null;

export type CloseOutcomePartialObservation = {
  readonly saved_snapshot?: SavedAnalysisSnapshot;
  readonly checkpoint?: DiscardedCheckpointEdits;
  readonly session_edits?: DiscardedSessionEdits;
  readonly cleanup_observation?: AnalysisPartialObservation;
};

type CloseFacts = Pick<
  CloseOutcomePartialObservation,
  "saved_snapshot" | "checkpoint" | "session_edits"
>;

const isCloseOutcome = (
  observation: AnalysisPartialObservation | undefined,
): observation is CloseOutcomePartialObservation =>
  typeof observation === "object" &&
  observation !== null &&
  !("kind" in observation) &&
  ("saved_snapshot" in observation ||
    "checkpoint" in observation ||
    "session_edits" in observation);

const factsOfValue = (value: CloseValue): CloseFacts => {
  if (value === null) return {};
  const checkpoint = "checkpoint" in value ? value.checkpoint : undefined;
  const session_edits =
    "session_edits" in value ? value.session_edits : undefined;
  return {
    ...("path" in value
      ? {
          saved_snapshot: Object.fromEntries(
            Object.entries(value).filter(
              ([key]) => key !== "checkpoint" && key !== "session_edits",
            ),
          ) as SavedAnalysisSnapshot,
        }
      : {}),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(session_edits === undefined ? {} : { session_edits }),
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
  let { saved_snapshot, checkpoint, session_edits, cleanup_observation } =
    observationOf(err(error));
  for (const source of sources) {
    if (source === null) continue;
    const facts: CloseOutcomePartialObservation =
      "ok" in source ? observationOf(source) : source;
    saved_snapshot ??= facts.saved_snapshot;
    checkpoint ??= facts.checkpoint;
    session_edits ??= facts.session_edits;
    cleanup_observation ??= facts.cleanup_observation;
  }
  if (
    saved_snapshot === undefined &&
    checkpoint === undefined &&
    session_edits === undefined
  )
    return error;
  error.partialObservation = Object.freeze({
    ...(saved_snapshot === undefined
      ? {}
      : { saved_snapshot: Object.freeze({ ...saved_snapshot }) }),
    ...(checkpoint === undefined
      ? {}
      : { checkpoint: Object.freeze({ ...checkpoint }) }),
    ...(session_edits === undefined
      ? {}
      : { session_edits: Object.freeze({ ...session_edits }) }),
    ...(cleanup_observation === undefined ? {} : { cleanup_observation }),
  });
  return error;
};

export const engineCloseReportOf = (
  ...outcomes: readonly Result<CloseValue, AnalysisError>[]
): EngineCloseReport | null => {
  for (const outcome of outcomes) {
    const { checkpoint, session_edits } = observationOf(outcome);
    if (checkpoint !== undefined) return { checkpoint };
    if (session_edits !== undefined) return { session_edits };
  }
  return null;
};

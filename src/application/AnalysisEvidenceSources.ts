import { readArtifactInspectionSources } from "../domain/artifactInspection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { indexEvidenceById, type Evidence } from "../domain/evidence.js";
import { recognizeEvidence } from "../domain/evidenceValidation.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { err, ok, type Result } from "../domain/result.js";

/** Resolve the embedded publication closure without reinterpreting it in delivery adapters. */
export const analysisEvidenceSources = (
  complete: Evidence,
): Result<Evidence[], AnalysisError> => {
  const embedded =
    complete.operation === "inspect_artifact"
      ? readArtifactInspectionSources(complete.normalized_result)
      : ok([]);
  if (!embedded.ok)
    return err(embedded.error.retainPartialObservation(complete));
  return ok([...embedded.value, complete]);
};

/** Matches the diagnostics allowance retained for other finalized one-shot work. */
const SOURCE_CLOSURE_INLINE_BYTES = 64 * 1024;
/** Identities beyond this stay counted; direct links remain on the observation. */
const SOURCE_CLOSURE_LISTED_OMISSIONS = 64;
const SOURCE_CLOSURE_RECOVERY =
  "No bundle was written and this invocation retains nothing after exit. Keep any records shown here, or run the operation again after following remediation; that is a new observation and may differ.";
/**
 * A successful delivery is not a failed publication: the record reached the
 * caller and only the sources it cites are absent. Name the option that keeps
 * them beside the record, and keep the rerun caveat.
 */
const DELIVERED_SOURCE_CLOSURE_RECOVERY =
  "No bundle was written, and this invocation retains nothing after exit. Rerun the same command with --evidence_output <new-bundle-path> to save the next result and its available linked records. This is a new observation and may differ.";

/** What a failed one-shot delivery holds for one record its observation cites. */
export type SourceClosureOmission = {
  readonly evidence_id: string;
  /**
   * `not_captured`: this invocation holds no such record, so none can be shown.
   * `not_inlined`: captured, but not part of this bounded failure response.
   */
  readonly reason: "not_captured" | "not_inlined";
};

/** Bounded failure handoff for a completed observation whose bundle never committed. */
export type UndeliveredSourceClosure = {
  readonly publication: "not_published";
  /** The embedded source list was read and every cited record is in `records` or the observation. */
  readonly complete: boolean;
  /** The embedded producer source list could not be read, so closure remains unknown. */
  readonly collection_failure?: string;
  readonly records: Evidence[];
  readonly omitted_count: number;
  readonly omitted: SourceClosureOmission[];
  readonly recovery: string;
};

/** The closure state is unknown because examining it failed. */
export type UnavailableSourceClosure = {
  readonly publication: "not_published";
  readonly complete: false;
  readonly collection_failure: string;
  readonly recovery: string;
};

const collectSourceClosure = (
  observation: Evidence,
  captured: readonly Evidence[],
  options: {
    readonly inlineRecords: boolean;
    /** The recovery sentence for this delivery: a failure or a success. */
    readonly recovery?: string;
    /**
     * Whether every captured record is reported, reachable from the
     * observation or not. A failed publication reports all of them; a
     * delivered record reports only the sources it cites, transitively.
     */
    readonly includeCaptured?: boolean;
  },
): UndeliveredSourceClosure | undefined => {
  const recovery = options.recovery ?? SOURCE_CLOSURE_RECOVERY;
  const inspection = analysisEvidenceSources(observation);
  const embedded = indexEvidenceById(inspection.ok ? inspection.value : []);
  const held = indexEvidenceById(captured);
  // Set iteration reaches entries added while it runs, which makes this a
  // deduplicating breadth-first queue: directly cited records spend the
  // allowance first, and each link costs one lookup however often it repeats.
  const closure = new Set([observation.evidence_id]);
  for (const evidenceId of observation.evidence_links) closure.add(evidenceId);
  if (options.includeCaptured !== false)
    for (const evidenceId of held.keys()) closure.add(evidenceId);
  const records: Evidence[] = [];
  const omitted: SourceClosureOmission[] = [];
  let omittedCount = 0;
  let inlineBytes = options.inlineRecords ? SOURCE_CLOSURE_INLINE_BYTES : 0;
  for (const evidenceId of closure) {
    if (evidenceId === observation.evidence_id) continue;
    const inObservation = embedded.get(evidenceId);
    const record = inObservation ?? held.get(evidenceId);
    if (record !== undefined) {
      for (const link of record.evidence_links) closure.add(link);
      if (inObservation !== undefined) continue;
      const bytes = jsonValueByteLength(record, inlineBytes);
      if (bytes <= inlineBytes) {
        records.push(record);
        inlineBytes -= bytes;
        continue;
      }
    }
    omittedCount += 1;
    if (omitted.length < SOURCE_CLOSURE_LISTED_OMISSIONS)
      omitted.push({
        evidence_id: evidenceId,
        reason: record === undefined ? "not_captured" : "not_inlined",
      });
  }
  if (closure.size === 1 && inspection.ok) return undefined;
  return {
    publication: "not_published",
    complete: inspection.ok && omittedCount === 0,
    ...(inspection.ok ? {} : { collection_failure: inspection.error.name }),
    records,
    omitted_count: omittedCount,
    omitted,
    recovery,
  };
};

/**
 * Describe the source closure of a completed observation after delivery failed
 * before commit. Only already captured records are reported, so an unresolved
 * link stays an explicit omission and its own ancestors remain unknown.
 *
 * This annotates a failure that must reach the caller, so it never throws. If
 * examining the closure fails, the state is reported as unknown, naming only
 * the bounded error type rather than a message that could quote analyzed data.
 */
export const undeliveredSourceClosure = (
  partialObservation: unknown,
  captured: readonly Evidence[],
  options: { readonly inlineRecords: boolean },
): UndeliveredSourceClosure | UnavailableSourceClosure | undefined => {
  try {
    const observation = recognizeEvidence(partialObservation);
    // A record that fails authentication cannot select which sources it
    // cites; the failure carrying it is reported unchanged.
    return !observation.ok || observation.value === undefined
      ? undefined
      : collectSourceClosure(observation.value, captured, options);
  } catch (cause: unknown) {
    return {
      publication: "not_published",
      complete: false,
      collection_failure: cause instanceof Error ? cause.name : "unknown",
      recovery: SOURCE_CLOSURE_RECOVERY,
    };
  }
};

/**
 * What one successful complete one-shot delivery holds of the sources its
 * observation cites when the caller requested no bundle. The records stay out
 * of the delivered document, so the record beside this note is byte-identical
 * to the one the analysis produced and nothing is written; every cited
 * identity is named with why it is absent, and the recovery names the option
 * that saves the whole closure beside the record.
 *
 * Undefined when the observation cites nothing this invocation would have
 * held. An examination that fails reports its closure as unknown, as a failed
 * publication does, so a delivered record never implies absent sources.
 */
export const deliveredSourceClosure = (
  observation: unknown,
  captured: readonly Evidence[],
): UndeliveredSourceClosure | UnavailableSourceClosure | undefined => {
  try {
    const record = recognizeEvidence(observation);
    if (!record.ok || record.value === undefined) return undefined;
    const closure = collectSourceClosure(record.value, captured, {
      inlineRecords: false,
      includeCaptured: false,
      recovery: DELIVERED_SOURCE_CLOSURE_RECOVERY,
    });
    // Every cited source is already part of the delivered record: the call
    // would be telling the caller to rerun for what it already has.
    return closure?.complete === true ? undefined : closure;
  } catch (cause: unknown) {
    return {
      publication: "not_published",
      complete: false,
      collection_failure: cause instanceof Error ? cause.name : "unknown",
      recovery: DELIVERED_SOURCE_CLOSURE_RECOVERY,
    };
  }
};

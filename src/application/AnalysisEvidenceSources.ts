import { readArtifactInspectionSources } from "../domain/artifactInspection.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { indexEvidenceById, type Evidence } from "../domain/evidence.js";
import { recognizeEvidence } from "../domain/evidenceValidation.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { err, ok, type Result } from "../domain/result.js";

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

const SOURCE_CLOSURE_INLINE_BYTES = 64 * 1024;
const SOURCE_CLOSURE_LISTED_OMISSIONS = 64;
const SOURCE_CLOSURE_RECOVERY =
  "No bundle was written and this invocation retains nothing after exit. Keep any records shown here, or run the operation again after following remediation; that is a new observation and may differ.";
const DELIVERED_SOURCE_CLOSURE_RECOVERY =
  "No bundle was written, and this invocation retains nothing after exit. Rerun the same command with --evidence_output <new-bundle-path> to save the next result and its available linked records. This is a new observation and may differ.";

export type SourceClosureOmission = {
  readonly evidence_id: string;
  readonly reason: "not_captured" | "not_inlined";
};

export type UndeliveredSourceClosure = {
  readonly publication: "not_published";
  readonly complete: boolean;
  readonly collection_failure?: string;
  readonly records: Evidence[];
  readonly omitted_count: number;
  readonly omitted: SourceClosureOmission[];
  readonly recovery: string;
};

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
    readonly recovery?: string;
    readonly includeCaptured?: boolean;
  },
): UndeliveredSourceClosure | undefined => {
  const recovery = options.recovery ?? SOURCE_CLOSURE_RECOVERY;
  const inspection = analysisEvidenceSources(observation);
  const embedded = indexEvidenceById(inspection.ok ? inspection.value : []);
  const held = indexEvidenceById(captured);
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

export const undeliveredSourceClosure = (
  partialObservation: unknown,
  captured: readonly Evidence[],
  options: { readonly inlineRecords: boolean },
): UndeliveredSourceClosure | UnavailableSourceClosure | undefined => {
  try {
    const observation = recognizeEvidence(partialObservation);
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

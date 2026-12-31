import {
  resolveEvidenceInput,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { EvidenceInput } from "../../domain/evidenceReference.js";
import { artifactInventorySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { readArtifactInspectionSources } from "../../domain/artifactInspection.js";
import {
  EvidenceIntegrityError,
  EvidenceReferenceError,
} from "../../domain/evidenceErrors.js";
import {
  evidenceSubjectTarget,
  evidenceTargetIdentity,
  indexEvidenceById,
  rebindEvidenceToTargetPath,
  type Evidence,
} from "../../domain/evidence.js";
import { readEvidence } from "../../domain/evidenceValidation.js";
import { RECREATE_EVIDENCE_GUIDANCE } from "../../domain/evidenceFormat.js";
import { err, ok, type Result } from "../../domain/result.js";
import { sameTargetIdentity } from "../../domain/targetIdentity.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";

export interface ArtifactInventorySourceContext {
  readonly operation: string;
  readonly path: readonly (string | number)[];
}

const authenticateInventorySource = (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
): Result<Evidence, AnalysisError> => {
  const selected = resolveEvidenceInput(input, lookup);
  return selected.ok ? readEvidence(selected.value) : selected;
};

export const resolveArtifactInventoryEvidence = async (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
  context: ArtifactInventorySourceContext,
): Promise<Result<Evidence, AnalysisError>> => {
  const source = authenticateInventorySource(input, lookup);
  const resolved = source.ok
    ? await resolveCompleteArtifactInventory(source.value, lookup, context)
    : source;
  return resolved.ok
    ? resolved
    : err(resolved.error.retainDiagnostics({ input_path: [...context.path] }));
};

interface ArtifactSourceFrame {
  readonly record: Evidence;
  readonly links: IterableIterator<string>;
  embeddedById: ReadonlyMap<string, Evidence> | null | undefined;
}

const embeddedArtifactSource = (
  frame: ArtifactSourceFrame,
  id: string,
): Evidence | undefined => {
  if (frame.record.operation !== "inspect_artifact") return undefined;
  if (frame.embeddedById === undefined) {
    const embedded = readArtifactInspectionSources(frame.record);
    frame.embeddedById = embedded.ok ? indexEvidenceById(embedded.value) : null;
  }
  return frame.embeddedById?.get(id);
};

const ARTIFACT_SOURCE_BATCH_SIZE = 256;

function* artifactInventorySourceEvidenceSteps(
  roots: readonly Evidence[],
  lookup: EvidenceLookup | undefined,
  cooperative: boolean,
): Generator<void, Evidence[]> {
  const known = indexEvidenceById(roots);
  const visited = new Set<string>();
  const collected: Evidence[] = [];
  let steps = 0;
  const frameFor = (record: Evidence): ArtifactSourceFrame => {
    visited.add(record.evidence_id);
    return {
      record,
      links: record.evidence_links.values(),
      embeddedById: undefined,
    };
  };
  for (const root of roots) {
    if (visited.has(root.evidence_id)) continue;
    const stack = [frameFor(root)];
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      if (cooperative && ++steps % ARTIFACT_SOURCE_BATCH_SIZE === 0) yield;
      const link = frame.links.next();
      if (link.done) {
        collected.push(frame.record);
        stack.pop();
        continue;
      }
      const linkId = link.value;
      if (visited.has(linkId)) continue;
      const linked =
        lookup?.(linkId) ??
        known.get(linkId) ??
        embeddedArtifactSource(frame, linkId);
      if (linked !== undefined && linked.evidence_id === linkId)
        stack.push(frameFor(linked));
    }
  }
  return collected;
}

export const collectArtifactInventorySourceEvidence = (
  roots: readonly Evidence[],
  lookup: EvidenceLookup | undefined,
): Evidence[] => {
  const steps = artifactInventorySourceEvidenceSteps(roots, lookup, false);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const collectArtifactInventorySourceEvidenceForRequest = async (
  roots: readonly Evidence[],
  lookup: EvidenceLookup | undefined,
  operation: string,
  signal?: AbortSignal,
): Promise<Result<Evidence[], AnalysisError>> => {
  if (signal === undefined)
    return ok(collectArtifactInventorySourceEvidence(roots, lookup));
  const steps = artifactInventorySourceEvidenceSteps(roots, lookup, true);
  while (!signal.aborted) {
    const step = steps.next();
    await dispatchQueuedInterrupts();
    if (signal.aborted) break;
    if (step.done) return ok(step.value);
  }
  return err(cancelledBy(operation, signal));
};

const resolveCompleteArtifactInventory = async (
  evidence: Evidence,
  evidenceById: EvidenceLookup | undefined,
  { operation, path }: ArtifactInventorySourceContext,
): Promise<Result<Evidence, AnalysisError>> => {
  if (evidence.operation !== "inspect_analysis_view") return ok(evidence);

  const summary = artifactInventorySummaryViewResultSchema.safeParse(
    evidence.normalized_result,
  );
  if (!summary.success)
    return err(
      new AnalysisInputError(operation, undefined, [
        {
          path: [...path],
          reason: "invalid_value",
          message:
            "Supply artifact inventory Evidence or its inspect_analysis_view summary.",
        },
      ]),
    );

  const parentId = summary.data.parent_evidence_id;
  const parent = evidenceById?.(parentId);
  if (parent === undefined)
    return err(
      new EvidenceReferenceError(parentId, "missing", {
        expected: "retained complete artifact inventory Evidence",
        actual: null,
      }),
    );
  const authenticated = authenticateInventorySource(
    { kind: "retained-evidence", evidence_id: parentId },
    () => parent,
  );
  if (!authenticated.ok) return authenticated;
  const owner = authenticated.value;
  const presentation = summaryPresentation(evidence, owner, summary.data);
  if (presentation === undefined) return mismatch();
  const { inspectAnalysisViewValidated } =
    await import("../analysisView/AnalysisViewService.js");
  const reprojected = inspectAnalysisViewValidated(
    {
      source: { kind: "retained-evidence", evidence_id: parentId },
      view: { kind: "summary" },
    },
    (evidenceId) => (evidenceId === parentId ? presentation : undefined),
  );
  if (!reprojected.ok) return reprojected;
  if (reprojected.value.evidence_id !== evidence.evidence_id) return mismatch();
  return ok(owner);
};

const summaryPresentation = (
  summary: Evidence,
  owner: Evidence,
  view: { readonly artifact: { readonly path: string } },
): Evidence | undefined => {
  const ownerIdentity = evidenceTargetIdentity(owner);
  if (ownerIdentity?.kind === "unknown") return owner;
  const identity = evidenceTargetIdentity(summary);
  const target = evidenceSubjectTarget(summary.subject);
  if (
    identity === null ||
    ownerIdentity === null ||
    target === undefined ||
    !sameTargetIdentity(identity, ownerIdentity)
  )
    return undefined;
  const { name: _name, ...aliasTarget } = target;
  return rebindEvidenceToTargetPath(owner, {
    ...aliasTarget,
    path: view.artifact.path,
  });
};

const mismatch = (): Result<never, EvidenceIntegrityError> =>
  err(
    new EvidenceIntegrityError(
      `Artifact summary does not match its retained parent inventory. A summary from an earlier Evidence format no longer matches. ${RECREATE_EVIDENCE_GUIDANCE}`,
    ),
  );

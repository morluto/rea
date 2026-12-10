import {
  resolveEvidenceInput,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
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

export interface ArtifactInventorySourceContext {
  readonly operation: string;
  readonly path: readonly (string | number)[];
}

/** Authenticate one selected source and resolve its exact complete inventory owner. */
export const resolveArtifactInventoryEvidence = async (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
  context: ArtifactInventorySourceContext,
): Promise<Result<Evidence, AnalysisError>> => {
  const selected = resolveEvidenceInput(input, lookup);
  if (!selected.ok)
    return err(
      selected.error.retainDiagnostics({ input_path: [...context.path] }),
    );
  const authenticated = readEvidence(selected.value);
  if (!authenticated.ok)
    return err(
      authenticated.error.retainDiagnostics({ input_path: [...context.path] }),
    );
  const resolved = await resolveCompleteArtifactInventory(
    authenticated.value,
    lookup,
    context,
  );
  return resolved.ok
    ? resolved
    : err(resolved.error.retainDiagnostics({ input_path: [...context.path] }));
};

/**
 * Collect every authenticated record reachable from `root` via `evidence_links`,
 * preferring exact records from `lookup` (input bundle or ledger) and falling
 * back to nested `inspect_artifact` substep inventories. Dependencies precede
 * the records that cite them.
 */
export const collectArtifactInventorySourceEvidence = (
  roots: readonly Evidence[],
  lookup: EvidenceLookup | undefined,
): Evidence[] => {
  const known = indexEvidenceById(roots);
  const visited = new Set<string>();
  const collected: Evidence[] = [];
  const frameFor = (record: Evidence) => {
    visited.add(record.evidence_id);
    const embedded =
      record.operation === "inspect_artifact"
        ? readArtifactInspectionSources(record.normalized_result)
        : undefined;
    return {
      record,
      links: record.evidence_links.values(),
      embeddedById:
        embedded !== undefined && embedded.ok
          ? indexEvidenceById(embedded.value)
          : undefined,
    };
  };
  for (const root of roots) {
    if (visited.has(root.evidence_id)) continue;
    const stack = [frameFor(root)];
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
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
        frame.embeddedById?.get(linkId);
      if (linked !== undefined && linked.evidence_id === linkId)
        stack.push(frameFor(linked));
    }
  }
  return collected;
};

/**
 * Resolve an already-authenticated artifact summary's exact retained owner.
 * The caller must authenticate the supplied Evidence before invoking this helper.
 */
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
  const selected = resolveEvidenceInput(
    { kind: "retained-evidence", evidence_id: parentId },
    () => parent,
  );
  if (!selected.ok) return selected;
  const authenticated = readEvidence(selected.value);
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
  // Only the current format's projection identifies the summary; the format
  // owner refuses earlier projections instead of rebuilding them.
  if (reprojected.value.evidence_id !== evidence.evidence_id) return mismatch();
  return ok(owner);
};

/**
 * The owner as the summary presented it. A local owner may be presented at a
 * later caller-selected alias of the same identity. An owner whose identity
 * is unknown, such as a partial directory walk, has no alias to rebind: the
 * exact reprojection alone binds the summary to it.
 */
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
  // The ledger preserves its original display path; summary delivery may use a
  // later caller-selected alias for this same authenticated owner identity.
  // The alias names the whole target, selection included.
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

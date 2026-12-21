import type { MatchNativeFunctionsInput } from "../../contracts/native/functionMatchingContracts.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  ANALYSIS_EVIDENCE_PREDICATE,
  isImmutableEvidence,
  type Evidence,
  evidenceFileTarget,
} from "../../domain/evidence.js";
import { readEvidence } from "../../domain/evidenceValidation.js";
import { retainedEvidenceReferenceSchema } from "../../domain/evidenceReference.js";
import { sameTargetIdentity } from "../../domain/targetIdentity.js";
import {
  resolveEvidenceInput,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { NativeMatchingAdmission } from "./NativeMatchingAdmission.js";

import { nativeMatchingInputError } from "./NativeMatchingInputError.js";

interface MatchingSourceRole {
  readonly operations: readonly string[];
  readonly borrowable: boolean;
  readonly remediationAction?: string;
}

const INVENTORY_ROLE: MatchingSourceRole = {
  operations: ["list_procedures"],
  borrowable: true,
  remediationAction:
    "Select complete list_procedures Evidence: MCP list_procedures, or CLI rea list-procedures <path> --json (or --detail summary --evidence_output <bundle> with --source_bundle). search_procedures results are filtered by their pattern and are not inventories.",
};
const OBSERVATION_ROLE: MatchingSourceRole = {
  operations: [
    "list_names",
    "procedure_info",
    "read_bytes",
    "analyze_function",
  ],
  borrowable: false,
};

export const resolveNativeMatchingSources = async (
  input: MatchNativeFunctionsInput,
  admission: NativeMatchingAdmission,
  lookup: EvidenceLookup | undefined,
): Promise<{
  readonly left: Evidence;
  readonly right: Evidence;
  readonly leftObservations: readonly Evidence[];
  readonly rightObservations: readonly Evidence[];
  readonly directLinks: readonly string[];
  readonly sources: readonly Evidence[];
}> => {
  const sources = new Map<string, Evidence>();
  const resolve = async (
    input: unknown,
    path?: readonly (string | number)[],
    borrowable = false,
  ): Promise<Evidence> => {
    const reference = retainedEvidenceReferenceSchema.safeParse(input);
    let raw = input,
      borrowed: Evidence | undefined;
    if (reference.success) {
      const found = resolveEvidenceInput(reference.data, lookup);
      if (!found.ok) throw found.error;
      raw = found.value;
      if (borrowable && isImmutableEvidence(found.value))
        borrowed = found.value;
    }
    if (borrowed !== undefined) await admission.admitBorrowed(borrowed);
    else await admission.admit(raw);
    const checked = readEvidence(raw);
    if (!checked.ok)
      throw path !== undefined && !reference.success
        ? nativeMatchingInputError(
            input,
            path,
            admission.operation,
            checked.error,
          )
        : checked.error;
    const evidence = checked.value;
    const cached = sources.get(evidence.evidence_id);
    if (cached !== undefined) return cached;
    sources.set(evidence.evidence_id, evidence);
    return evidence;
  };
  const select = async (
    raw: unknown,
    path: readonly (string | number)[],
    { operations, borrowable, remediationAction }: MatchingSourceRole,
  ): Promise<Evidence> => {
    const evidence = await resolve(raw, path, borrowable);
    if (
      evidence.predicate_type !== ANALYSIS_EVIDENCE_PREDICATE ||
      !operations.includes(evidence.operation) ||
      evidenceFileTarget(evidence) === undefined
    ) {
      const message = `Expected artifact-bound rea.analysis ${operations.join(" or ")} Evidence, received ${evidence.predicate_type} ${evidence.operation}`;
      throw new AnalysisInputError(
        admission.operation,
        {
          userMessage: message,
          ...(remediationAction === undefined ? {} : { remediationAction }),
        },
        [{ path, reason: "invalid_value", message }],
      );
    }
    return evidence;
  };
  const left = await select(input.left, ["left"], INVENTORY_ROLE);
  const right = await select(input.right, ["right"], INVENTORY_ROLE);
  const observations = async (
    inputs: readonly unknown[],
    field: "left_observations" | "right_observations",
    inventory: Evidence,
  ): Promise<Evidence[]> => {
    const result: Evidence[] = [];
    const seen = new Set<string>();
    for (const [index, input] of inputs.entries()) {
      const record = await select(input, [field, index], OBSERVATION_ROLE);
      if (
        !sameTargetIdentity(
          record.subject.identity,
          inventory.subject.identity,
        ) ||
        digestCanonicalValue(record.provider) !==
          digestCanonicalValue(inventory.provider) ||
        digestCanonicalValue(record.analysis_profile) !==
          digestCanonicalValue(inventory.analysis_profile) ||
        (record.parameters.document ?? null) !==
          (inventory.parameters.document ?? null)
      ) {
        const message =
          "Select an observation from the inventory's exact target, provider, analysis profile and document context.";
        throw new AnalysisInputError(
          admission.operation,
          { userMessage: message },
          [{ path: [field, index], reason: "invalid_value", message }],
        );
      }
      if (!seen.has(record.evidence_id)) {
        seen.add(record.evidence_id);
        result.push(record);
      }
    }
    return result;
  };
  const leftObservations = await observations(
    input.left_observations,
    "left_observations",
    left,
  );
  const rightObservations = await observations(
    input.right_observations,
    "right_observations",
    right,
  );
  const directLinks = [...sources.keys()].sort();
  for (const source of sources.values())
    for (const id of source.evidence_links)
      if (!sources.has(id))
        await resolve(
          { kind: "retained-evidence", evidence_id: id },
          undefined,
          true,
        );
  return {
    left,
    right,
    leftObservations,
    rightObservations,
    directLinks,
    sources: [...sources.values()],
  };
};

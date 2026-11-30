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
import {
  resolveEvidenceInput,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import {
  admitFormatSymbolObservation,
  INDEPENDENT_SYMBOL_OBSERVATION_OPERATIONS,
  isIndependentSymbolObservationOperation,
  type AdmittedFormatSymbolObservation,
} from "../../domain/native/formatSymbolEvidence.js";
import type { NativeMatchingAdmission } from "./NativeMatchingAdmission.js";

import { nativeMatchingInputError } from "./NativeMatchingInputError.js";

/** The operations one selected role admits, and how to produce them. */
interface MatchingSourceRole {
  readonly operations: readonly string[];
  /** Matching borrows the record when it never copies the result. */
  readonly borrowable: boolean;
  readonly remediationAction?: string;
}

/** A filtered search cannot replace the inventory, so its refusal names the producers. */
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
    ...INDEPENDENT_SYMBOL_OBSERVATION_OPERATIONS,
  ],
  borrowable: false,
};

/** Authenticate selected roles and their closure without interpreting dependencies as observations. */
export const resolveNativeMatchingSources = async (
  input: MatchNativeFunctionsInput,
  admission: NativeMatchingAdmission,
  lookup: EvidenceLookup | undefined,
): Promise<{
  readonly left: Evidence;
  readonly right: Evidence;
  readonly leftObservations: readonly Evidence[];
  readonly rightObservations: readonly Evidence[];
  readonly leftFormatObservations: readonly AdmittedFormatSymbolObservation[];
  readonly rightFormatObservations: readonly AdmittedFormatSymbolObservation[];
  readonly directLinks: readonly string[];
  readonly sources: readonly Evidence[];
}> => {
  const sources = new Map<string, Evidence>();
  /**
   * Charge only what matching copies. A retained immutable record is borrowed
   * without cloning. When matching never parses its result, or charges the
   * representation it derives from it (inventory rows), only its envelope is
   * charged; walking the result would charge resident memory as if matching
   * had allocated it.
   */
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
  // readFunctionInventory charges each inventory row before parsing it.
  const left = await select(input.left, ["left"], INVENTORY_ROLE);
  const right = await select(input.right, ["right"], INVENTORY_ROLE);
  const observations = async (
    inputs: readonly unknown[],
    field: "left_observations" | "right_observations",
    inventory: Evidence,
  ): Promise<{
    readonly records: Evidence[];
    readonly formatObservations: AdmittedFormatSymbolObservation[];
  }> => {
    const records: Evidence[] = [];
    const formatObservations: AdmittedFormatSymbolObservation[] = [];
    const seen = new Set<string>();
    for (const [index, input] of inputs.entries()) {
      const record = await select(input, [field, index], OBSERVATION_ROLE);
      if (seen.has(record.evidence_id)) continue;
      if (isIndependentSymbolObservationOperation(record.operation)) {
        const admitted = admitFormatSymbolObservation(record, inventory);
        if (!admitted.ok) {
          if (admitted.error.kind === "integrity") throw admitted.error.error;
          throw new AnalysisInputError(
            admission.operation,
            { userMessage: admitted.error.message },
            [
              {
                path: [field, index],
                reason: "invalid_value",
                message: admitted.error.message,
              },
            ],
          );
        }
        seen.add(record.evidence_id);
        records.push(record);
        formatObservations.push(admitted.value);
        continue;
      }
      if (
        digestCanonicalValue(record.subject) !==
          digestCanonicalValue(inventory.subject) ||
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
      seen.add(record.evidence_id);
      records.push(record);
    }
    return { records, formatObservations };
  };
  const leftResolved = await observations(
    input.left_observations,
    "left_observations",
    left,
  );
  const rightResolved = await observations(
    input.right_observations,
    "right_observations",
    right,
  );
  const directLinks = [...sources.keys()].sort();
  for (const source of sources.values())
    for (const id of source.evidence_links)
      if (!sources.has(id))
        // Closure records are only returned for retention, never parsed.
        await resolve(
          { kind: "retained-evidence", evidence_id: id },
          undefined,
          true,
        );
  return {
    left,
    right,
    leftObservations: leftResolved.records,
    rightObservations: rightResolved.records,
    leftFormatObservations: leftResolved.formatObservations,
    rightFormatObservations: rightResolved.formatObservations,
    directLinks,
    sources: [...sources.values()],
  };
};

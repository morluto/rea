import type {
  EvidenceInput,
  EvidenceSourceInput,
} from "../domain/evidenceReference.js";
import type { Evidence } from "../domain/evidence.js";
import type { z } from "zod";
import {
  getEvidenceInputContract,
  type EvidenceInputPath,
  type EvidenceRequestFrameInput,
  type ResolvedEvidenceRequestInput,
} from "../domain/evidenceInputContract.js";
import { retainedEvidenceReferenceSchema } from "../domain/evidenceReference.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { EvidenceReferenceError } from "../domain/evidenceErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord } from "../kernel/isRecord.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { parseAnalysisInput } from "./AnalysisInput.js";
import { withoutDeliveryNote } from "../domain/sourceClosure.js";
import {
  readEvidenceFileSource,
  type EvidenceFileReadOptions,
} from "./analysisView/evidenceFileSource.js";

export type EvidenceLookup = (evidenceId: string) => Evidence | undefined;

export interface EvidenceRequestResolutionOptions {
  readonly signal?: AbortSignal;
  readonly referenceScope?: "retained-closure";
  readonly completeProducers?:
    | readonly string[]
    | ((path: EvidenceInputPath) => readonly string[] | undefined);
  readonly readEvidence?: (
    input: unknown,
    path: EvidenceInputPath,
  ) => Result<Evidence, AnalysisError>;
}

interface EvidenceRequestResolution<Input> {
  readonly input: Input;
  readonly sources: readonly unknown[];
}

export function resolveEvidenceRequest<Schema extends z.ZodType>(
  operation: string,
  rawInput: unknown,
  schema: Schema,
  lookup: EvidenceLookup | undefined,
  options: EvidenceRequestResolutionOptions & {
    readonly readEvidence: NonNullable<
      EvidenceRequestResolutionOptions["readEvidence"]
    >;
  },
): Result<
  EvidenceRequestResolution<ResolvedEvidenceRequestInput<z.output<Schema>>>,
  AnalysisError
>;
export function resolveEvidenceRequest<Schema extends z.ZodType>(
  operation: string,
  rawInput: unknown,
  schema: Schema,
  lookup?: EvidenceLookup,
  options?: EvidenceRequestResolutionOptions,
): Result<
  EvidenceRequestResolution<EvidenceRequestFrameInput<z.output<Schema>>>,
  AnalysisError
>;
export function resolveEvidenceRequest(
  operation: string,
  rawInput: unknown,
  schema: z.ZodType,
  lookup?: EvidenceLookup,
  options: EvidenceRequestResolutionOptions = {},
): Result<EvidenceRequestResolution<unknown>, AnalysisError> {
  const contract = getEvidenceInputContract(schema);
  const parsed = parseAnalysisInput(
    operation,
    rawInput,
    contract.frameSchema,
    options.signal,
  );
  if (!parsed.ok) return parsed;
  const records = new Map<string, Evidence | undefined>();
  const read: EvidenceLookup = (id) => {
    if (!records.has(id)) records.set(id, lookup?.(id));
    return records.get(id);
  };
  const sources = new Set<unknown>();
  const result = contract.resolve<AnalysisError>(
    parsed.value,
    (input, path) => {
      if (options.signal?.aborted)
        return err(cancelledBy(operation, options.signal));
      let selected = withoutDeliveryNote(input);
      if (typeof input === "object" && input !== null && "kind" in input) {
        const reference = retainedEvidenceReferenceSchema.safeParse(input);
        if (!reference.success)
          return err(
            analysisInputErrorFromIssues(
              operation,
              reference.error.issues.map((issue) => ({
                ...issue,
                path: [...path, ...issue.path],
              })),
              rawInput,
              { cause: reference.error },
            ),
          );
        const found = resolveEvidenceInput(
          reference.data,
          read,
          options.referenceScope,
        );
        if (!found.ok)
          return err(
            new EvidenceReferenceError(
              found.error.evidenceId,
              found.error.reason,
              {
                cause: found.error,
                expected: found.error.expected,
                actual: found.error.actual,
                referenceScope: found.error.referenceScope,
                diagnostics: { input_path: [...path] },
              },
            ),
          );
        selected = found.value;
      }
      const completeProducers =
        typeof options.completeProducers === "function"
          ? options.completeProducers(path)
          : options.completeProducers;
      if (completeProducers !== undefined) {
        const parent = resolveSummaryParent(
          selected,
          (operation) => completeProducers.includes(operation),
          read,
          options.referenceScope,
        );
        if (!parent.ok) {
          parent.error.retainDiagnostics({ input_path: [...path] });
          return parent;
        }
        selected = parent.value;
      }
      if (options.readEvidence !== undefined) {
        const admitted = options.readEvidence(selected, path);
        if (!admitted.ok) {
          if (admitted.error.diagnostics?.input_path === undefined)
            admitted.error.retainDiagnostics({ input_path: [...path] });
          return admitted;
        }
        selected = admitted.value;
      }
      if (options.signal?.aborted)
        return err(cancelledBy(operation, options.signal));
      sources.add(selected);
      return ok(selected);
    },
  );
  return result.ok
    ? ok({
        input: result.value,
        sources: [...sources],
      })
    : result;
}

export const summaryParentReference = (selected: unknown) => {
  if (!isRecord(selected) || selected.operation !== "inspect_analysis_view")
    return undefined;
  const summary = selected.normalized_result;
  if (
    !isRecord(summary) ||
    summary.kind !== "summary" ||
    typeof summary.parent_operation !== "string" ||
    typeof summary.parent_evidence_id !== "string"
  )
    return undefined;
  return {
    operation: summary.parent_operation,
    source: {
      kind: "retained-evidence",
      evidence_id: summary.parent_evidence_id,
    },
  } as const;
};

export const resolveSummaryParent = <Selected>(
  selected: Selected,
  acceptsProducer: (operation: string) => boolean,
  lookup: EvidenceLookup | undefined,
  referenceScope?: EvidenceReferenceError["referenceScope"],
): Result<Selected | Evidence, EvidenceReferenceError> => {
  const reference = summaryParentReference(selected);
  if (reference === undefined || !acceptsProducer(reference.operation))
    return ok(selected);
  const parent = resolveEvidenceInput(reference.source, lookup, referenceScope);
  if (!parent.ok) return parent;
  return parent.value.operation === reference.operation
    ? parent
    : err(
        new EvidenceReferenceError(
          reference.source.evidence_id,
          "wrong_operation",
          {
            expected: reference.operation,
            actual: parent.value.operation,
          },
        ),
      );
};

export interface EvidenceSourceResolutionOptions extends EvidenceFileReadOptions {
  readonly operation: string;
  readonly readFileSource?: typeof readEvidenceFileSource;
  readonly resolveEvidence?: (
    evidence: Evidence,
    lookup: EvidenceLookup | undefined,
    side: "left" | "right",
  ) =>
    | Result<Evidence, AnalysisError>
    | Promise<Result<Evidence, AnalysisError>>;
}

export const resolveEvidenceInput = (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
  referenceScope?: EvidenceReferenceError["referenceScope"],
): Result<Evidence, EvidenceReferenceError> => {
  if (!("kind" in input)) return ok(input);
  const record = lookup?.(input.evidence_id);
  if (record === undefined)
    return err(
      new EvidenceReferenceError(input.evidence_id, "missing", {
        expected: "Evidence available to the selected source",
        actual: null,
        referenceScope,
      }),
    );
  if (record.evidence_id !== input.evidence_id)
    return err(
      new EvidenceReferenceError(input.evidence_id, "identity_mismatch", {
        expected: input.evidence_id,
        actual: record.evidence_id,
      }),
    );
  return ok(record);
};

export const resolveEvidenceSource = async (
  input: EvidenceSourceInput,
  side: "left" | "right",
  lookup: EvidenceLookup | undefined,
  options: EvidenceSourceResolutionOptions,
): Promise<Result<Evidence, AnalysisError>> => {
  if ("kind" in input && input.kind === "evidence-file")
    return (options.readFileSource ?? readEvidenceFileSource)(
      input.path,
      options,
      input.evidence_id,
      {
        operation: options.operation,
        path: [side],
        resolveSelected: (selected, fileLookup) =>
          options.resolveEvidence?.(
            selected,
            (id) => fileLookup(id) ?? lookup?.(id),
            side,
          ) ?? ok(selected),
      },
    );
  const selected = resolveEvidenceInput(input, lookup);
  if (!selected.ok) return selected;
  const resolved = await (options.resolveEvidence?.(
    selected.value,
    lookup,
    side,
  ) ?? selected);
  if (!resolved.ok) return resolved;
  if (options.signal?.aborted)
    return err(cancelledBy(options.operation, options.signal));
  return resolved;
};

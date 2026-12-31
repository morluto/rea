import type { z } from "zod";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { requireAuthenticationHeadroom } from "../JsonAuthenticationHeadroom.js";
import { authenticateOwnedEvidenceBundleValue } from "../EvidenceBundleFiles.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  type AnalysisInputIssue,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../../domain/analysisView/analysisViewErrors.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { Evidence } from "../../domain/evidence.js";
import { jsonStringByteLength } from "../../domain/jsonStringByteLength.js";
import {
  safeParseOwnedImmutableEvidenceSteps,
  unsupportedEvidenceFormatError,
} from "../../domain/evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "../../domain/evidenceFormat.js";
import { withoutDeliveryNote } from "../../domain/sourceClosure.js";
import { EvidenceFileError } from "../../domain/evidenceErrors.js";
import {
  invalidAnalysisInputValue,
  projectInputIssuesBounded,
} from "../../domain/inputIssueProjection.js";
import { readJsonFile } from "../JsonFiles.js";
import {
  evidenceFileEnvelopeKind,
  snapshotWrongEvidenceKind,
} from "../EvidenceFileEnvelope.js";

export interface EvidenceFileReadOptions {
  readonly signal?: AbortSignal;
  readonly resources?: ArtifactResourceScope;
}

export interface EvidenceFileSourceContext {
  readonly operation: string;
  readonly path: readonly (string | number)[];
  readonly resolveSelected?: EvidenceFileRecordResolver;
}

export type EvidenceFileRecordResolver = (
  selected: Evidence,
  lookup: (evidenceId: string) => Evidence | undefined,
) => Result<Evidence, AnalysisError> | Promise<Result<Evidence, AnalysisError>>;

const ANALYSIS_VIEW_SOURCE: EvidenceFileSourceContext = {
  operation: INSPECT_ANALYSIS_VIEW_OPERATION,
  path: ["source"],
};

const evidenceIdField = (site: EvidenceFileSourceContext): string =>
  [...site.path, "evidence_id"].join(".");

const selectionError = (
  site: EvidenceFileSourceContext,
  message: string,
  remediationAction: string,
) =>
  invalidAnalysisInputValue(
    site.operation,
    [...site.path, "evidence_id"],
    message,
    { conformsToInputContract: true, remediationAction },
  );

const RECORD_REFERENCE_PREVIEW_BYTES = 2048;

const selectBundleRecord = (
  records: readonly Evidence[],
  path: string,
  evidenceId: string | undefined,
  site: EvidenceFileSourceContext,
): Result<Evidence, AnalysisError> => {
  const only = records[0];
  if (only === undefined)
    return err(
      selectionError(
        site,
        `Evidence bundle ${path} holds no records.`,
        "Select an Evidence file or bundle that holds a record.",
      ),
    );
  if (evidenceId !== undefined) {
    const selected = records.find(
      (record) => record.evidence_id === evidenceId,
    );
    return selected === undefined
      ? err(
          selectionError(
            site,
            `Evidence bundle ${path} holds no record ${evidenceId}. It holds ${listRecordIds(records)}.`,
            `Retry with ${evidenceIdField(site)} set to one of the listed records.`,
          ),
        )
      : ok(selected);
  }
  if (records.length > 1)
    return err(
      selectionError(
        site,
        `Evidence bundle ${path} holds ${String(records.length)} records; select one with ${evidenceIdField(site)}. It holds ${listRecordIds(records)}.`,
        `Retry with ${evidenceIdField(site)} set to one of the listed records.`,
      ),
    );
  return ok(only);
};

const listRecordIds = (records: readonly Evidence[]): string => {
  const labels: string[] = [];
  let remaining = RECORD_REFERENCE_PREVIEW_BYTES;
  const append = (label: string): boolean => {
    const separator = labels.length === 0 ? "" : ", ";
    const size = jsonStringByteLength(separator + label, remaining);
    if (size > remaining) return false;
    labels.push(label);
    remaining -= size;
    return true;
  };
  for (const record of records) {
    if (
      record.operation.length <= remaining &&
      append(`${record.evidence_id} (${record.operation})`)
    )
      continue;
    if (!append(`${record.evidence_id} (operation omitted)`)) break;
  }
  const omitted = records.length - labels.length;
  const listed = labels.join(", ");
  return omitted > 0 ? `${listed} and ${String(omitted)} more` : listed;
};

const EVIDENCE_CONTENT_ISSUE_BUDGET_BYTES = 65_536;

const boundedContentIssues = (
  issues: readonly z.core.$ZodIssue[],
  input: unknown,
): readonly AnalysisInputIssue[] => {
  const bounded = projectInputIssuesBounded(
    issues,
    input,
    EVIDENCE_CONTENT_ISSUE_BUDGET_BYTES,
  );
  if (bounded.omittedIssueCount === 0) return bounded.issues;
  return [
    ...bounded.issues,
    {
      path: [],
      reason: "invalid_value",
      message: `${String(bounded.omittedIssueCount)} of ${String(issues.length)} validator issues were omitted because they do not fit the response budget; repair the reported fields and retry.`,
    },
  ];
};
type EvidenceFileContents =
  | { readonly kind: "record"; readonly record: Evidence }
  | { readonly kind: "bundle"; readonly records: readonly Evidence[] };

const readEvidenceFileContents = async (
  path: string,
  { signal, resources }: EvidenceFileReadOptions,
  operation: string,
): Promise<Result<EvidenceFileContents, AnalysisError>> => {
  const loaded = await readJsonFile(path, signal, resources, operation);
  if (!loaded.ok) return loaded;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const value = loaded.value;
  const kind = evidenceFileEnvelopeKind(value);
  if (kind === "analysis-snapshot")
    return err(snapshotWrongEvidenceKind(path, operation, "record-or-bundle"));
  if (kind === "evidence-bundle") {
    const bundle = await authenticateOwnedEvidenceBundleValue(value, path, {
      operation,
      immutable: true,
      signal,
    });
    return bundle.ok
      ? ok({ kind: "bundle", records: bundle.value.records })
      : bundle;
  }
  const headroom = requireAuthenticationHeadroom(value, {
    operation,
    path,
    description: "Insufficient heap headroom to authenticate the Evidence file",
  });
  if (!headroom.ok) return headroom;
  const steps = safeParseOwnedImmutableEvidenceSteps(
    withoutDeliveryNote(value),
  );
  try {
    let step = steps.next();
    while (!step.done) {
      if (signal !== undefined) await dispatchQueuedInterrupts();
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      step = steps.next();
    }
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    const parsed = step.value;
    if (!parsed.ok)
      return err(
        isUnsupportedEvidenceFormat(parsed.error)
          ? unsupportedEvidenceFormatError(parsed.error)
          : new EvidenceFileError("read", "wrong-kind", {
              path,
              cause: parsed.error,
              contentIssues: boundedContentIssues(parsed.error.issues, value),
              userMessage:
                "The selected file does not contain valid Evidence. Repair or recreate the file and try again.",
            }),
      );
    return ok({ kind: "record", record: parsed.value });
  } finally {
    steps.return(undefined as never);
  }
};

const selectEvidenceFileSource = async (
  readContents: typeof readEvidenceFileContents,
  path: string,
  options: EvidenceFileReadOptions = {},
  evidenceId?: string,
  site: EvidenceFileSourceContext = ANALYSIS_VIEW_SOURCE,
): Promise<Result<Evidence, AnalysisError>> => {
  const { signal } = options;
  const { operation } = site;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const loaded = await readContents(path, options, operation);
  if (!loaded.ok) return loaded;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  const contents = loaded.value;
  let selected: Result<Evidence, AnalysisError>;
  if (contents.kind === "bundle") {
    selected = selectBundleRecord(contents.records, path, evidenceId, site);
  } else {
    const record = contents.record;
    if (evidenceId !== undefined && record.evidence_id !== evidenceId)
      return err(
        selectionError(
          site,
          `Evidence file ${path} holds ${record.evidence_id}, not selected record ${evidenceId}.`,
          `Retry with ${evidenceIdField(site)} set to ${record.evidence_id}, or omit it.`,
        ),
      );
    selected = ok(record);
  }
  if (!selected.ok) return selected;
  const resolved = await (site.resolveSelected?.(selected.value, (id) =>
    contents.kind === "bundle"
      ? contents.records.find((record) => record.evidence_id === id)
      : contents.record.evidence_id === id
        ? contents.record
        : undefined,
  ) ?? selected);
  if (!resolved.ok) return resolved;
  if (signal?.aborted) return err(cancelledBy(operation, signal));
  return resolved;
};

export const readEvidenceFileSource = (
  path: string,
  options?: EvidenceFileReadOptions,
  evidenceId?: string,
  site?: EvidenceFileSourceContext,
): Promise<Result<Evidence, AnalysisError>> =>
  selectEvidenceFileSource(
    readEvidenceFileContents,
    path,
    options,
    evidenceId,
    site,
  );

export const shareEvidenceFileSource = (
  sharedPath: string,
): typeof readEvidenceFileSource => {
  let snapshot: EvidenceFileContents | undefined;
  const readShared: typeof readEvidenceFileContents = async (
    path,
    options,
    operation,
  ) => {
    if (path !== sharedPath)
      return readEvidenceFileContents(path, options, operation);
    if (snapshot !== undefined) return ok(snapshot);
    const loaded = await readEvidenceFileContents(path, options, operation);
    if (loaded.ok) snapshot = loaded.value;
    return loaded;
  };
  return (path, options, evidenceId, site) =>
    selectEvidenceFileSource(readShared, path, options, evidenceId, site);
};

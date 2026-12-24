import type { z } from "zod";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import type { AnalysisInputError } from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { evidenceLocalTarget, type Evidence } from "../evidence.js";
import { analysisInputErrorFromIssues } from "../inputIssueProjection.js";
import { err, ok, type Result } from "../result.js";
import { ownedJsonValueSchema } from "../jsonValue.js";
import { EvidenceIntegrityError } from "../evidenceErrors.js";
import type {
  ntfsMftMetadataSchema,
  systemdJournalObjectHeaderSchema,
} from "../formatMetadata/androidAndSystemMetadata.js";

export const validateAnalysisViewSubject = (
  subject: Evidence["subject"] | undefined,
  artifactSha256: string | null | undefined,
): Result<void, EvidenceIntegrityError> => {
  const file = evidenceLocalTarget({ subject });
  return file === undefined || file.sha256 === artifactSha256
    ? ok(undefined)
    : err(
        new EvidenceIntegrityError(
          `Parent subject SHA-256 ${file.sha256} differs from analysis artifact SHA-256 ${artifactSha256 ?? "unknown"}.`,
        ),
      );
};

export type FormatRecordHeader =
  | z.output<typeof systemdJournalObjectHeaderSchema>
  | z.output<typeof ntfsMftMetadataSchema>["record_headers"][number];

export interface AnalysisViewParent {
  readonly evidenceId: string;
  readonly operation: string;
  readonly predicateType: string;
  readonly normalizedResult: unknown;
  readonly rawResult?: unknown;
  readonly provider?: Evidence["provider"];
  readonly analysisProfile?: Evidence["analysis_profile"];
  readonly authority?: Evidence["authority"];
  readonly environment?: Evidence["environment"];
  readonly sealedResult?: boolean;
  readonly subject?: Evidence["subject"];
  readonly limitations: readonly string[];
  readonly artifact?: { readonly path: string; readonly sha256: string } | null;
  readonly parameters?: unknown;
  readonly evidence?: Evidence;
  readonly formatRecordPage?: {
    readonly items: readonly FormatRecordHeader[];
    readonly total: number;
  };
}
import {
  canBorrowParsedJsonSnapshot,
  freezeOwnedJsonTreeSnapshot,
  isImmutableJsonSnapshot,
} from "../immutableJson.js";

export const createAnalysisViewResultReader = <Value>(parser: {
  readonly safeParse: (input: unknown) => z.ZodSafeParseResult<Value>;
}): ((parent: AnalysisViewParent) => Result<Value, AnalysisError>) => {
  const checked = new WeakMap<object, Value>();
  return (parent) => {
    const source = parent.normalizedResult;
    const reusable =
      parent.sealedResult === true &&
      typeof source === "object" &&
      source !== null &&
      isImmutableJsonSnapshot(source);
    const known = reusable ? checked.get(source) : undefined;
    if (known !== undefined) return ok(known);
    const parsed = parseAnalysisViewResult(parser, parent);
    if (!parsed.ok || !reusable) return parsed;
    if (canBorrowParsedJsonSnapshot(source, parsed.value)) {
      checked.set(source, source);
      return ok(source);
    }
    const normalized = ownedJsonValueSchema.safeParse(parsed.value);
    if (!normalized.success) return parsed;
    const frozen = freezeOwnedJsonTreeSnapshot(normalized.data) as Value;
    checked.set(source, frozen);
    return ok(frozen);
  };
};

export const createReportProjector = <
  Report,
  View extends AdmittedView,
  Output extends Result<unknown, AnalysisError>,
>(
  parser: Parameters<typeof createAnalysisViewResultReader<Report>>[0],
  kinds: readonly View["kind"][],
  unsupportedMessage: string,
  project: (parent: AnalysisViewParent, view: View, report: Report) => Output,
  ...unsupportedFields: readonly string[]
) => {
  const read = createAnalysisViewResultReader(parser);
  return (parent: AnalysisViewParent, admitted: AdmittedView) => {
    const view = ownedView<View>(admitted, ...kinds);
    if (view === undefined)
      return invalidAnalysisView(unsupportedMessage, ...unsupportedFields);
    const parsed = read(parent);
    return parsed.ok ? project(parent, view, parsed.value) : parsed;
  };
};

export const createSummaryReportProjector = <
  Report,
  Output extends Result<unknown, AnalysisError>,
>(
  parser: Parameters<typeof createAnalysisViewResultReader<Report>>[0],
  unsupportedMessage: string,
  project: (
    parent: AnalysisViewParent,
    view: SummaryAnalysisView,
    report: Report,
  ) => Output,
) => createReportProjector(parser, ["summary"], unsupportedMessage, project);

export const parseAnalysisViewResult = <Value>(
  parser: {
    readonly safeParse: (input: unknown) => z.ZodSafeParseResult<Value>;
  },
  parent: AnalysisViewParent,
): Result<Value, AnalysisError> => {
  const parsed = parser.safeParse(parent.normalizedResult);
  if (parsed.success) return ok(parsed.data);
  return err(
    analysisViewResultInputError(parent.normalizedResult, parsed.error),
  );
};

export const analysisViewResultInputError = (
  input: unknown,
  cause: z.ZodError,
): AnalysisInputError =>
  analysisInputErrorFromIssues(
    "inspect_analysis_view",
    cause.issues.map((issue) => ({
      ...issue,
      path: ["source", "normalized_result", ...issue.path],
    })),
    { source: { normalized_result: input } },
    { cause },
  );

export const parentArtifactPath = (parent: AnalysisViewParent): string => {
  if (
    typeof parent.normalizedResult === "object" &&
    parent.normalizedResult !== null &&
    "artifact" in parent.normalizedResult &&
    typeof parent.normalizedResult.artifact === "object" &&
    parent.normalizedResult.artifact !== null &&
    "path" in parent.normalizedResult.artifact &&
    typeof parent.normalizedResult.artifact.path === "string"
  )
    return parent.normalizedResult.artifact.path;
  if (
    typeof parent.normalizedResult === "object" &&
    parent.normalizedResult !== null &&
    "input_path" in parent.normalizedResult &&
    typeof parent.normalizedResult.input_path === "string"
  )
    return parent.normalizedResult.input_path;
  return parent.evidenceId;
};

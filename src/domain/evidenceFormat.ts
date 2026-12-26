import { z } from "zod";

import { isRecord } from "../kernel/isRecord.js";
import { ParseFailureError, unsupportedInput } from "./parseFailure.js";

export const EVIDENCE_FORMAT_REVISION = 2;

export const RECREATE_EVIDENCE_GUIDANCE =
  "Recreate observations with the current REA release. Re-exporting an earlier bundle does not update its format or identities.";

const evidenceFormatGuidance = (found: unknown): string => {
  if (found === undefined) return RECREATE_EVIDENCE_GUIDANCE;
  if (typeof found !== "number" || !Number.isSafeInteger(found) || found < 1)
    return "Request an unmodified copy of the original export.";
  return found > EVIDENCE_FORMAT_REVISION
    ? "Keep the original export and open it with a REA reader that supports this revision."
    : RECREATE_EVIDENCE_GUIDANCE;
};

export const evidenceFormatSchema = z.literal(EVIDENCE_FORMAT_REVISION, {
  error: ({ input }) =>
    `evidence_format must be ${String(EVIDENCE_FORMAT_REVISION)}. ${evidenceFormatGuidance(input)}`,
});

const EVIDENCE_BUNDLE_FORMAT = "evidence-bundle";
const EVIDENCE_RECORD_FORMAT = "evidence-record";

export type UnsupportedEvidenceFormat = ParseFailureError<"unsupported">;

export const isUnsupportedEvidenceFormat = (
  cause: unknown,
): cause is UnsupportedEvidenceFormat =>
  cause instanceof ParseFailureError &&
  cause.kind === "unsupported" &&
  (cause.failure.format === EVIDENCE_BUNDLE_FORMAT ||
    cause.failure.format === EVIDENCE_RECORD_FORMAT);

const admitFormat = (
  input: object,
  format: typeof EVIDENCE_BUNDLE_FORMAT | typeof EVIDENCE_RECORD_FORMAT,
  noun: string,
): void => {
  const found: unknown = Reflect.get(input, "evidence_format");
  if (found === EVIDENCE_FORMAT_REVISION) return;
  throw unsupportedInput(
    format,
    `${
      found === undefined
        ? `This ${noun} predates format revision ${String(EVIDENCE_FORMAT_REVISION)}`
        : `${noun} format ${JSON.stringify(found)} is not format ${String(EVIDENCE_FORMAT_REVISION)}`
    }, which this REA release reads. ${evidenceFormatGuidance(found)}`,
    { field: "evidence_format", undecodedContent: true },
  );
};

const RECORD_MEMBERS = [
  "evidence_id",
  "provider",
  "predicate_type",
  "operation",
  "normalized_result",
] as const;

export const admitEvidenceRecordFormat = (input: unknown): void => {
  if (!isRecord(input) || !Object.hasOwn(input, "evidence_id")) return;
  if (
    Object.hasOwn(input, "evidence_format") ||
    RECORD_MEMBERS.every((member) => Object.hasOwn(input, member))
  )
    admitFormat(input, EVIDENCE_RECORD_FORMAT, "Evidence record");
};

export const admitEvidenceBundleFormat = (input: unknown): void => {
  if (!isRecord(input) || !Object.hasOwn(input, "records")) return;
  admitFormat(input, EVIDENCE_BUNDLE_FORMAT, "Evidence bundle");
  if (Array.isArray(input.records))
    for (const record of input.records) admitEvidenceRecordFormat(record);
};

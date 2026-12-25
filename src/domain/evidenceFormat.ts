import { z } from "zod";

import { isRecord } from "../kernel/isRecord.js";
import { ParseFailureError } from "./parseFailure.js";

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

type EvidenceSourceFormat = "evidence-bundle" | "evidence-record";

class UnsupportedEvidenceFormat extends ParseFailureError<"unsupported"> {
  constructor(
    format: EvidenceSourceFormat,
    readonly diagnosis: string,
    readonly remediationAction: string,
  ) {
    super({
      kind: "unsupported",
      format,
      detail: `${diagnosis} ${remediationAction}`,
      field: "evidence_format",
      undecodedContent: true,
    });
  }
}

export type { UnsupportedEvidenceFormat };

export const isUnsupportedEvidenceFormat = (
  cause: unknown,
): cause is UnsupportedEvidenceFormat =>
  cause instanceof UnsupportedEvidenceFormat;

const admitFormat = (input: object, format: EvidenceSourceFormat): void => {
  const found: unknown = Reflect.get(input, "evidence_format");
  if (found === EVIDENCE_FORMAT_REVISION) return;
  const noun =
    format === "evidence-record" ? "Evidence record" : "Evidence bundle";
  const revision = String(EVIDENCE_FORMAT_REVISION);
  const mismatch =
    found === undefined
      ? `This ${noun} predates format revision ${revision}`
      : `${noun} format ${JSON.stringify(found)} is not format ${revision}`;
  throw new UnsupportedEvidenceFormat(
    format,
    `${mismatch}, which this REA release reads.`,
    evidenceFormatGuidance(found),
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
    admitFormat(input, "evidence-record");
};

export const admitEvidenceBundleFormat = (input: unknown): void => {
  if (!isRecord(input) || !Object.hasOwn(input, "records")) return;
  admitFormat(input, "evidence-bundle");
  if (Array.isArray(input.records))
    for (const record of input.records) admitEvidenceRecordFormat(record);
};

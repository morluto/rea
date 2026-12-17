import { z } from "zod";

import { parseEvidence, immutableEvidence, type Evidence } from "./evidence.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import {
  isUnsupportedEvidenceFormat,
  type UnsupportedEvidenceFormat,
} from "./evidenceFormat.js";
import {
  describeValidationFailure,
  firstValidationIssue,
} from "./validationFailure.js";
import { err, ok, type Result } from "./result.js";
import { withoutDeliveryNote } from "./sourceClosure.js";

export type EvidenceReadFailure = z.ZodError | UnsupportedEvidenceFormat;

/**
 * Authenticate Evidence a caller supplied: an inline request source, a paired
 * or clustered input, or the record of a document this repository's one-shot
 * CLI delivered. A delivered document carries the source-availability note
 * beside its record, so the note is separated here, at the boundary that
 * authenticates every accepted delivery, before the record meets the strict
 * Evidence contract. `AnalysisViewService` and `EvidenceInputResolver` also
 * separate it earlier, where they report an issue under the caller's path.
 *
 * Separation is not acceptance: what remains must satisfy `evidenceSchema`
 * byte for byte, and any other extra key still fails. Canonical stored
 * Evidence — bundle records, ledger records, retained records — is
 * authenticated by `immutableEvidence`, which never separates the note.
 */
export const safeParseEvidence = (
  input: unknown,
): Result<Evidence, EvidenceReadFailure> =>
  authenticateEvidence(withoutDeliveryNote(input), parseEvidence);

export const safeParseImmutableEvidence = (
  input: unknown,
): Result<Evidence, EvidenceReadFailure> =>
  authenticateEvidence(input, immutableEvidence);

/**
 * Recognize Evidence in a union of partial observations. Input that names no
 * `evidence_id` is not an Evidence record. A record that names one but fails
 * authentication, or was written in another format revision, is a refusal,
 * never absent: callers must not read it as "no Evidence".
 */
export const recognizeEvidence = (
  input: unknown,
): Result<Evidence | undefined, EvidenceIntegrityError> =>
  typeof input === "object" && input !== null && "evidence_id" in input
    ? readEvidence(input)
    : ok(undefined);

export const unsupportedEvidenceFormatError = (
  cause: UnsupportedEvidenceFormat,
  side?: "left" | "right",
): EvidenceIntegrityError =>
  new EvidenceIntegrityError(cause.message, {
    cause,
    userMessage: cause.message,
    ...(side === undefined ? {} : { side }),
  });

export interface EvidenceSourceLocation {
  readonly side?: "left" | "right";
  readonly within?: readonly (string | number)[];
}

export const readEvidence = (
  input: unknown,
  location?: Pick<EvidenceSourceLocation, "side">,
): Result<Evidence, EvidenceIntegrityError> => {
  const parsed = safeParseEvidence(input);
  return parsed.ok
    ? parsed
    : err(integrityFailure(parsed.error, { ...location, within: [] }));
};

/**
 * Authenticate and seal a caller's Evidence inline, as `safeParseEvidence`
 * does for a mutable read. A delivery note is separated by the same input
 * boundary, so a sealed record of a delivered document is still its record.
 */
export const readImmutableEvidence = (
  input: unknown,
): Result<Evidence, EvidenceIntegrityError> => {
  const parsed = safeParseImmutableEvidence(withoutDeliveryNote(input));
  return parsed.ok
    ? parsed
    : err(integrityFailure(parsed.error, { within: [] }));
};

const authenticateEvidence = (
  input: unknown,
  parse: (input: unknown) => Evidence,
): Result<Evidence, EvidenceReadFailure> => {
  try {
    return ok(parse(input));
  } catch (cause: unknown) {
    if (cause instanceof z.ZodError || isUnsupportedEvidenceFormat(cause))
      return err(cause);
    throw cause;
  }
};

export const readEvidencePayload = <Output>(
  schema: z.ZodType<Output>,
  input: unknown,
  location?: EvidenceSourceLocation,
): Result<Output, EvidenceIntegrityError> => {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? ok(parsed.data)
    : err(integrityFailure(parsed.error, location));
};

export const readEvidenceResult = <Output>(
  schema: z.ZodType<Output>,
  evidence: Evidence,
): Result<Output, EvidenceIntegrityError> =>
  readEvidencePayload(schema, evidence.normalized_result, {
    within: ["normalized_result"],
  });

export const validationIssueOptions = (
  cause: unknown,
  within?: readonly (string | number)[],
): {
  readonly issuePath?: readonly (string | number)[];
  readonly constraint?: string;
  readonly remainingIssueCount?: number;
} => {
  const issue = firstValidationIssue(cause);
  if (issue === undefined) return {};
  return {
    ...(within === undefined ? {} : { issuePath: [...within, ...issue.path] }),
    ...(issue.constraint === undefined ? {} : { constraint: issue.constraint }),
    remainingIssueCount: issue.remainingIssueCount,
  };
};

const integrityFailure = (
  cause: EvidenceReadFailure,
  location: EvidenceSourceLocation | undefined,
): EvidenceIntegrityError => {
  if (isUnsupportedEvidenceFormat(cause))
    return unsupportedEvidenceFormatError(cause, location?.side);
  const message = `Evidence validation failed ${describeValidationFailure(cause)}`;
  return new EvidenceIntegrityError(message, {
    cause,
    userMessage: message,
    ...(location?.side === undefined ? {} : { side: location.side }),
    ...validationIssueOptions(cause, location?.within),
  });
};

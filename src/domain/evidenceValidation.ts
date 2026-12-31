import { z } from "zod";

import {
  parseEvidence,
  immutableEvidence,
  parseOwnedImmutableEvidenceSteps,
  type Evidence,
} from "./evidence.js";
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

export const safeParseEvidence = (
  input: unknown,
): Result<Evidence, EvidenceReadFailure> =>
  authenticateEvidence(withoutDeliveryNote(input), parseEvidence);

export const safeParseImmutableEvidence = (
  input: unknown,
): Result<Evidence, EvidenceReadFailure> =>
  authenticateEvidence(input, immutableEvidence);

export function* safeParseOwnedImmutableEvidenceSteps(
  input: unknown,
): Generator<void, Result<Evidence, EvidenceReadFailure>> {
  try {
    return ok(yield* parseOwnedImmutableEvidenceSteps(input));
  } catch (cause: unknown) {
    return evidenceReadFailure(cause);
  }
}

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
    return evidenceReadFailure(cause);
  }
};

const evidenceReadFailure = (
  cause: unknown,
): Result<never, EvidenceReadFailure> => {
  if (cause instanceof z.ZodError || isUnsupportedEvidenceFormat(cause))
    return err(cause);
  throw cause;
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

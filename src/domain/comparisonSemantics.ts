import { serializeCanonicalValue } from "./canonicalDigest.js";

export const absenceClaimable = (coverage: {
  readonly status: string;
  readonly truncated?: boolean;
  readonly omitted_count?: number | null;
}): boolean =>
  coverage.status === "complete" &&
  coverage.truncated !== true &&
  (coverage.omitted_count === undefined || coverage.omitted_count === 0);

export const canonicalJson = (
  value: unknown,
  context = "Comparison",
): string => {
  const encoded = serializeCanonicalValue(value);
  if (encoded === undefined)
    throw new TypeError(`${context} could not canonicalize data`);
  return encoded;
};

export const sameJsonValue = (left: unknown, right: unknown): boolean => {
  const encoded = serializeCanonicalValue(left);
  return encoded !== undefined && encoded === serializeCanonicalValue(right);
};

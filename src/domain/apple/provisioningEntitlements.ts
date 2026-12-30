import { equalJsonValues, type JsonValue } from "../jsonValue.js";

export type Entitlements = Readonly<Record<string, JsonValue>>;

export const ENTITLEMENT_CLAIM_RESULTS = [
  "exact",
  "wildcard",
  "unrestricted",
  "not-in-allowlist",
  "value-not-allowed",
] as const;

export interface EntitlementClaim {
  readonly key: string;
  readonly result: (typeof ENTITLEMENT_CLAIM_RESULTS)[number];
  readonly patterns?: string[];
  readonly values_not_allowed?: JsonValue[];
}

const MACOS_UNRESTRICTED_NAMESPACE = "com.apple.security.";

const matchingPattern = (
  claimed: JsonValue,
  allowed: readonly JsonValue[],
): string | undefined =>
  typeof claimed !== "string"
    ? undefined
    : allowed.find(
        (pattern): pattern is string =>
          typeof pattern === "string" &&
          pattern.endsWith("*") &&
          claimed.startsWith(pattern.slice(0, -1)),
      );

const listed = (value: JsonValue): readonly JsonValue[] =>
  Array.isArray(value) ? value : [value];

const compareClaim = (
  key: string,
  claimed: JsonValue,
  allowed: JsonValue,
): EntitlementClaim => {
  if (equalJsonValues(claimed, allowed)) return { key, result: "exact" };
  const allowlist = listed(allowed);
  const patterns = new Set<string>();
  const refused: JsonValue[] = [];
  for (const value of listed(claimed)) {
    if (allowlist.some((entry) => equalJsonValues(entry, value))) continue;
    const pattern = matchingPattern(value, allowlist);
    if (pattern === undefined) refused.push(value);
    else patterns.add(pattern);
  }
  const matched = patterns.size === 0 ? {} : { patterns: [...patterns] };
  if (refused.length > 0)
    return {
      key,
      result: "value-not-allowed",
      ...matched,
      values_not_allowed: refused,
    };
  return {
    key,
    result: patterns.size === 0 ? "exact" : "wildcard",
    ...matched,
  };
};

export const compareEntitlements = (
  claimed: Entitlements,
  allowlist: Entitlements,
  platform: "macos" | "other",
): { readonly claims: EntitlementClaim[]; readonly unused: string[] } => {
  const allowed = new Map(Object.entries(allowlist));
  const claims = Object.entries(claimed).map(([key, value]) => {
    const entry = allowed.get(key);
    const claim: EntitlementClaim =
      entry === undefined
        ? { key, result: "not-in-allowlist" }
        : compareClaim(key, value, entry);
    return platform === "macos" &&
      (claim.result === "not-in-allowlist" ||
        claim.result === "value-not-allowed") &&
      key.startsWith(MACOS_UNRESTRICTED_NAMESPACE)
      ? { key, result: "unrestricted" as const }
      : claim;
  });
  return {
    claims,
    unused: [...allowed.keys()].filter((key) => !Object.hasOwn(claimed, key)),
  };
};

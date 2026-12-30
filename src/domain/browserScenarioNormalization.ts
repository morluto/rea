import { digestCanonicalValue } from "./canonicalDigest.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

import {
  BROWSER_SCENARIO_BUILT_IN_NORMALIZATION_RULES,
  type BrowserScenarioArtifactKind,
  type BrowserScenarioDiff,
  type BrowserScenarioNormalization,
  type BrowserScenarioNormalizationRule,
} from "./browserScenarioDiffValues.js";
import { isRecord } from "../kernel/isRecord.js";

export const commitBrowserScenarioNormalization = (
  input: BrowserScenarioNormalization,
): BrowserScenarioDiff["normalization"] => {
  const rules = [...input.rules]
    .map((rule) => ({
      ...rule,
      artifacts: [...rule.artifacts].sort(),
    }))
    .sort((left, right) =>
      left.rule_id < right.rule_id ? -1 : left.rule_id > right.rule_id ? 1 : 0,
    );
  const commitment = {
    built_in_rules: [...BROWSER_SCENARIO_BUILT_IN_NORMALIZATION_RULES],
    rules,
  };
  return {
    ...commitment,
    sha256: digestCanonicalValue(commitment, "Browser scenario"),
  };
};

export const digestNormalizedScenarioValue = (
  value: unknown,
  artifact: BrowserScenarioArtifactKind,
  rules: readonly BrowserScenarioNormalizationRule[],
): string =>
  digestCanonicalValue(
    normalizeScenarioValue(value, artifact, rules),
    "Browser scenario",
  );

export const normalizeScenarioValue = (
  value: unknown,
  artifact: BrowserScenarioArtifactKind,
  rules: readonly BrowserScenarioNormalizationRule[],
): unknown => {
  if (artifact === "screenshot") return value;
  const applicable = rules.filter(({ artifacts }) =>
    artifacts.includes(artifact),
  );
  const normalize = (value: unknown): unknown => {
    if (typeof value === "string")
      return applicable.reduce(
        (normalized, rule) =>
          normalized.split(rule.match).join(rule.replacement),
        value,
      );
    if (Array.isArray(value)) {
      const normalized = value.map(normalize);
      return artifact === "storage"
        ? normalized.sort(compareStorageEntries)
        : normalized;
    }
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalize(item)]),
    );
  };
  return normalize(value);
};

const compareStorageEntries = (left: unknown, right: unknown): number => {
  if (!isRecord(left) || !isRecord(right))
    return compareUnicodeCodePoints(
      digestCanonicalValue(left, "Browser scenario"),
      digestCanonicalValue(right, "Browser scenario"),
    );
  const fields =
    Object.hasOwn(left, "domain") || Object.hasOwn(right, "domain")
      ? [
          "domain",
          "http_only",
          "name",
          "path",
          "same_site",
          "secure",
          "value_sha256",
          "value_state",
        ]
      : ["name", "value_sha256", "value_state"];
  for (const field of fields) {
    const compared = compareStorageField(left[field], right[field]);
    if (compared !== 0) return compared;
  }
  return 0;
};

const compareStorageField = (left: unknown, right: unknown): number => {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  if (typeof left === "string" && typeof right === "string")
    return compareUnicodeCodePoints(left, right);
  if (typeof left === "boolean" && typeof right === "boolean")
    return left ? 1 : -1;
  return compareUnicodeCodePoints(String(left), String(right));
};

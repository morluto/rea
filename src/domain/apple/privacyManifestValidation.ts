import { isRecord } from "../../kernel/isRecord.js";
import type { JsonValue } from "../jsonValue.js";
import {
  COLLECTED_DATA_PURPOSES,
  COLLECTED_DATA_TYPES,
  isRequiredReasonCategory,
  REQUIRED_REASONS,
  type RequiredReasonCategory,
} from "./privacyValueSets.js";

export const PRIVACY_RULE_SOURCES = [
  "TN3181",
  "TN3183",
  "TN3184",
  "NSPrivacyTracking",
  "NSPrivacyTrackingDomains",
  "Adding a privacy manifest",
] as const;
type RuleSource = (typeof PRIVACY_RULE_SOURCES)[number];

export interface PrivacyFinding {
  readonly key_path: string;
  readonly value: JsonValue | null;
  readonly rule: string;
  readonly source: RuleSource;
}

export interface PrivacyDeclaration {
  readonly key_path: string;
  readonly category: RequiredReasonCategory;
  readonly reasons: string[];
}

export interface PrivacyManifestFacts {
  readonly tracking: boolean | null;
  readonly tracking_domains: string[];
  readonly collected_data_types: string[];
  readonly accessed_apis: PrivacyDeclaration[];
  readonly findings: PrivacyFinding[];
}

type Dictionary = Readonly<Record<string, JsonValue>>;
type Report = (
  path: string,
  value: JsonValue | undefined,
  rule: string,
  source: RuleSource,
) => void;

const TOP_LEVEL_KEYS = [
  "NSPrivacyTracking",
  "NSPrivacyTrackingDomains",
  "NSPrivacyCollectedDataTypes",
  "NSPrivacyAccessedAPITypes",
];
const ACCESSED_KEYS = [
  "NSPrivacyAccessedAPIType",
  "NSPrivacyAccessedAPITypeReasons",
];
const COLLECTED_KEYS = [
  "NSPrivacyCollectedDataType",
  "NSPrivacyCollectedDataTypeLinked",
  "NSPrivacyCollectedDataTypeTracking",
  "NSPrivacyCollectedDataTypePurposes",
];

const isDictionary = (value: JsonValue | undefined): value is Dictionary =>
  isRecord(value);

const strings = (value: JsonValue | undefined): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

const dictionaries = (
  root: Dictionary,
  key: string,
  source: RuleSource,
  report: Report,
): (readonly [string, Dictionary])[] => {
  const value = root[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    report(key, value, "Must be an array of dictionaries.", source);
    return [];
  }
  return value.flatMap((entry, index) => {
    const path = `${key}[${String(index)}]`;
    if (isDictionary(entry)) return [[path, entry] as const];
    report(path, entry, "Must be a dictionary.", source);
    return [];
  });
};

const checkKeys = (
  path: string,
  dictionary: Dictionary,
  expected: readonly string[],
  source: RuleSource,
  report: Report,
): void => {
  const rule = `The dictionary must have exactly these keys: ${expected.join(", ")}.`;
  for (const [key, value] of Object.entries(dictionary))
    if (!expected.includes(key)) report(`${path}.${key}`, value, rule, source);
  for (const key of expected)
    if (!Object.hasOwn(dictionary, key))
      report(`${path}.${key}`, undefined, rule, source);
};

const checkStrings = (
  path: string,
  value: JsonValue | undefined,
  source: RuleSource,
  report: Report,
  invalid: (entry: string) => string | null,
): void => {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    report(path, value, "Must be an array of strings.", source);
    return;
  }
  for (const [index, entry] of value.entries()) {
    const rule =
      typeof entry === "string" ? invalid(entry) : "Must be a string.";
    if (rule !== null) report(`${path}[${String(index)}]`, entry, rule, source);
  }
};

const domainRule = (domain: string): string | null => {
  if (/[/?#]/u.test(domain))
    return "A tracking domain has no scheme, path, query or trailing slash.";
  return /^[^\s.:]+(?:\.[^\s.:]+)+$/u.test(domain)
    ? null
    : "A tracking domain is a domain or subdomain name, such as example.com.";
};

const checkTracking = (root: Dictionary, report: Report): void => {
  const tracking = root.NSPrivacyTracking;
  const domains = root.NSPrivacyTrackingDomains;
  if (tracking !== undefined && typeof tracking !== "boolean")
    report("NSPrivacyTracking", tracking, "Must be a Boolean.", "TN3181");
  checkStrings(
    "NSPrivacyTrackingDomains",
    domains,
    "TN3181",
    report,
    domainRule,
  );
  if (tracking === true && domains === undefined)
    report(
      "NSPrivacyTrackingDomains",
      undefined,
      "Must list the tracking domains when NSPrivacyTracking is true.",
      "NSPrivacyTracking",
    );
  if (!Array.isArray(domains)) return;
  if (tracking === true && domains.length === 0)
    report(
      "NSPrivacyTrackingDomains",
      domains,
      "Must not be empty when NSPrivacyTracking is true.",
      "TN3181",
    );
  if (tracking === false && domains.length > 0)
    report(
      "NSPrivacyTrackingDomains",
      domains,
      "Must be removed when NSPrivacyTracking is false.",
      "TN3181",
    );
  if (tracking === undefined && domains.length > 0)
    report(
      "NSPrivacyTrackingDomains",
      domains,
      "Needs NSPrivacyTracking set to true.",
      "NSPrivacyTrackingDomains",
    );
};

const accessedApis = (
  root: Dictionary,
  report: Report,
): PrivacyDeclaration[] => {
  const key = "NSPrivacyAccessedAPITypes";
  const value = root[key];
  if (Array.isArray(value) && value.length === 0)
    report(key, value, "Must not be empty when the key is present.", "TN3181");
  return dictionaries(root, key, "TN3181", report).flatMap(([path, entry]) => {
    checkKeys(path, entry, ACCESSED_KEYS, "TN3183", report);
    const category = entry.NSPrivacyAccessedAPIType;
    const reasons = entry.NSPrivacyAccessedAPITypeReasons;
    const known = isRequiredReasonCategory(category);
    if (category !== undefined && !known)
      report(
        `${path}.NSPrivacyAccessedAPIType`,
        category,
        "Not in Apple's documented set of required reason API categories.",
        "TN3181",
      );
    if (Array.isArray(reasons) && reasons.length === 0)
      report(
        `${path}.NSPrivacyAccessedAPITypeReasons`,
        reasons,
        "Must have at least one reason.",
        "TN3181",
      );
    checkStrings(
      `${path}.NSPrivacyAccessedAPITypeReasons`,
      reasons,
      "TN3181",
      report,
      (reason) =>
        !known || REQUIRED_REASONS[category].includes(reason)
          ? null
          : `Not in Apple's documented reasons for ${category}.`,
    );
    return known
      ? [{ key_path: path, category, reasons: strings(reasons) }]
      : [];
  });
};

const collectedDataTypes = (root: Dictionary, report: Report): string[] =>
  dictionaries(root, "NSPrivacyCollectedDataTypes", "TN3184", report).flatMap(
    ([path, entry]) => {
      checkKeys(path, entry, COLLECTED_KEYS, "TN3184", report);
      const type = entry.NSPrivacyCollectedDataType;
      if (
        type !== undefined &&
        (typeof type !== "string" || !COLLECTED_DATA_TYPES.has(type))
      )
        report(
          `${path}.NSPrivacyCollectedDataType`,
          type,
          "Not in Apple's documented set of collected data types.",
          "TN3184",
        );
      for (const key of [
        "NSPrivacyCollectedDataTypeLinked",
        "NSPrivacyCollectedDataTypeTracking",
      ])
        if (entry[key] !== undefined && typeof entry[key] !== "boolean")
          report(`${path}.${key}`, entry[key], "Must be a Boolean.", "TN3184");
      checkStrings(
        `${path}.NSPrivacyCollectedDataTypePurposes`,
        entry.NSPrivacyCollectedDataTypePurposes,
        "TN3184",
        report,
        (purpose) =>
          COLLECTED_DATA_PURPOSES.has(purpose)
            ? null
            : "Not in Apple's documented set of purposes.",
      );
      return typeof type === "string" ? [type] : [];
    },
  );

export const invalidPropertyList = (reason: string): PrivacyManifestFacts => ({
  tracking: null,
  tracking_domains: [],
  collected_data_types: [],
  accessed_apis: [],
  findings: [
    {
      key_path: "",
      value: null,
      rule: `Must be a property list with a dictionary at its root: ${reason}`,
      source: "TN3181",
    },
  ],
});

export const validatePrivacyManifest = (
  value: Dictionary,
): PrivacyManifestFacts => {
  const findings: PrivacyFinding[] = [];
  const report: Report = (key_path, observed, rule, source) => {
    findings.push({ key_path, value: observed ?? null, rule, source });
  };
  for (const [key, entry] of Object.entries(value))
    if (!TOP_LEVEL_KEYS.includes(key))
      report(
        key,
        entry,
        "Not a documented privacy manifest key.",
        "Adding a privacy manifest",
      );
  checkTracking(value, report);
  const collected = collectedDataTypes(value, report);
  const accessed = accessedApis(value, report);
  return {
    tracking:
      typeof value.NSPrivacyTracking === "boolean"
        ? value.NSPrivacyTracking
        : null,
    tracking_domains: strings(value.NSPrivacyTrackingDomains),
    collected_data_types: collected,
    accessed_apis: accessed,
    findings,
  };
};

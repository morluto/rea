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

interface ValidationRun {
  readonly report: Report;
  readonly checkpoint: () => boolean;
}

const VALIDATION_ITEMS_PER_STEP = 128;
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

function* dictionarySteps(
  root: Dictionary,
  key: string,
  source: RuleSource,
  { report, checkpoint }: ValidationRun,
): Generator<void, (readonly [string, Dictionary])[]> {
  const value = root[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    report(key, value, "Must be an array of dictionaries.", source);
    return [];
  }
  const entries: (readonly [string, Dictionary])[] = [];
  for (const [index, entry] of value.entries()) {
    if (checkpoint()) yield;
    const path = `${key}[${String(index)}]`;
    if (isDictionary(entry)) entries.push([path, entry]);
    else report(path, entry, "Must be a dictionary.", source);
  }
  return entries;
}

function* checkKeySteps(
  path: string,
  dictionary: Dictionary,
  { report, checkpoint }: ValidationRun,
  { expected, source }: { expected: readonly string[]; source: RuleSource },
): Generator<void, void> {
  const rule = `The dictionary must have exactly these keys: ${expected.join(", ")}.`;
  for (const [key, value] of Object.entries(dictionary)) {
    if (checkpoint()) yield;
    if (!expected.includes(key)) report(`${path}.${key}`, value, rule, source);
  }
  for (const key of expected)
    if (!Object.hasOwn(dictionary, key))
      report(`${path}.${key}`, undefined, rule, source);
}

function* checkStringSteps(
  path: string,
  value: JsonValue | undefined,
  { report, checkpoint }: ValidationRun,
  {
    source,
    invalid,
    observedStrings,
  }: {
    source: RuleSource;
    invalid: (entry: string) => string | null;
    observedStrings?: string[];
  },
): Generator<void, void> {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    report(path, value, "Must be an array of strings.", source);
    return;
  }
  for (const [index, entry] of value.entries()) {
    if (checkpoint()) yield;
    const rule =
      typeof entry === "string" ? invalid(entry) : "Must be a string.";
    if (rule !== null) report(`${path}[${String(index)}]`, entry, rule, source);
    if (observedStrings !== undefined && typeof entry === "string")
      observedStrings.push(entry);
  }
}

const domainRule = (domain: string): string | null => {
  if (/[/?#]/u.test(domain))
    return "A tracking domain has no scheme, path, query or trailing slash.";
  return /^[^\s.:]+(?:\.[^\s.:]+)+$/u.test(domain)
    ? null
    : "A tracking domain is a domain or subdomain name, such as example.com.";
};

function* trackingSteps(
  root: Dictionary,
  run: ValidationRun,
): Generator<void, string[]> {
  const { report } = run;
  const tracking = root.NSPrivacyTracking;
  const domains = root.NSPrivacyTrackingDomains;
  const domainFacts: string[] = [];
  if (tracking !== undefined && typeof tracking !== "boolean")
    report("NSPrivacyTracking", tracking, "Must be a Boolean.", "TN3181");
  yield* checkStringSteps("NSPrivacyTrackingDomains", domains, run, {
    source: "TN3181",
    invalid: domainRule,
    observedStrings: domainFacts,
  });
  if (tracking === true && domains === undefined)
    report(
      "NSPrivacyTrackingDomains",
      undefined,
      "Must list the tracking domains when NSPrivacyTracking is true.",
      "NSPrivacyTracking",
    );
  if (!Array.isArray(domains)) return domainFacts;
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
  return domainFacts;
}

function* accessedApiSteps(
  root: Dictionary,
  run: ValidationRun,
): Generator<void, PrivacyDeclaration[]> {
  const { report, checkpoint } = run;
  const key = "NSPrivacyAccessedAPITypes";
  const value = root[key];
  if (Array.isArray(value) && value.length === 0)
    report(key, value, "Must not be empty when the key is present.", "TN3181");
  const declarations: PrivacyDeclaration[] = [];
  const entries = yield* dictionarySteps(root, key, "TN3181", run);
  for (const [path, entry] of entries) {
    if (checkpoint()) yield;
    yield* checkKeySteps(path, entry, run, {
      expected: ACCESSED_KEYS,
      source: "TN3183",
    });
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
    const reasonFacts: string[] = [];
    yield* checkStringSteps(
      `${path}.NSPrivacyAccessedAPITypeReasons`,
      reasons,
      run,
      {
        source: "TN3181",
        invalid: (reason) =>
          !known || REQUIRED_REASONS[category].includes(reason)
            ? null
            : `Not in Apple's documented reasons for ${category}.`,
        ...(known ? { observedStrings: reasonFacts } : {}),
      },
    );
    if (known)
      declarations.push({ key_path: path, category, reasons: reasonFacts });
  }
  return declarations;
}

function* collectedDataTypeSteps(
  root: Dictionary,
  run: ValidationRun,
): Generator<void, string[]> {
  const { report, checkpoint } = run;
  const types: string[] = [];
  const entries = yield* dictionarySteps(
    root,
    "NSPrivacyCollectedDataTypes",
    "TN3184",
    run,
  );
  for (const [path, entry] of entries) {
    if (checkpoint()) yield;
    yield* checkKeySteps(path, entry, run, {
      expected: COLLECTED_KEYS,
      source: "TN3184",
    });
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
    yield* checkStringSteps(
      `${path}.NSPrivacyCollectedDataTypePurposes`,
      entry.NSPrivacyCollectedDataTypePurposes,
      run,
      {
        source: "TN3184",
        invalid: (purpose) =>
          COLLECTED_DATA_PURPOSES.has(purpose)
            ? null
            : "Not in Apple's documented set of purposes.",
      },
    );
    if (typeof type === "string") types.push(type);
  }
  return types;
}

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

export function* validatePrivacyManifestSteps(
  value: Dictionary,
): Generator<void, PrivacyManifestFacts> {
  const findings: PrivacyFinding[] = [];
  const report: Report = (key_path, observed, rule, source) => {
    findings.push({ key_path, value: observed ?? null, rule, source });
  };
  let checkedItems = 0;
  const checkpoint = () => ++checkedItems % VALIDATION_ITEMS_PER_STEP === 0;
  const run = { report, checkpoint };
  for (const [key, entry] of Object.entries(value)) {
    if (checkpoint()) yield;
    if (!TOP_LEVEL_KEYS.includes(key))
      report(
        key,
        entry,
        "Not a documented privacy manifest key.",
        "Adding a privacy manifest",
      );
  }
  const domains = yield* trackingSteps(value, run);
  const collected = yield* collectedDataTypeSteps(value, run);
  const accessed = yield* accessedApiSteps(value, run);
  return {
    tracking:
      typeof value.NSPrivacyTracking === "boolean"
        ? value.NSPrivacyTracking
        : null,
    tracking_domains: domains,
    collected_data_types: collected,
    accessed_apis: accessed,
    findings,
  };
}

export const validatePrivacyManifest = (
  value: Dictionary,
): PrivacyManifestFacts => {
  const steps = validatePrivacyManifestSteps(value);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

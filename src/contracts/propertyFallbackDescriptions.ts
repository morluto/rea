import { isRecord } from "../kernel/isRecord.js";
import type { PropertyDescriber } from "./inputSchemaPresentation.js";

/**
 * Fallback descriptions by property name, each for the JSON type it
 * describes. A property of another type keeps no description rather than
 * one written for a different field. `undefined` describes any type.
 */
const PROPERTY_DESCRIPTIONS: Readonly<
  Record<string, readonly [JsonType | undefined, string]>
> = {
  addresses: [
    "array",
    "Ordered provider-normalized procedure addresses to analyze.",
  ],
  after: [undefined, "The later or right-hand observation to compare."],
  before: [undefined, "The earlier or left-hand observation to compare."],
  boundary_id: [
    "string",
    "Exact reconstruction boundary identifier to evaluate.",
  ],
  case_sensitive: [
    "boolean",
    "Whether text matching distinguishes uppercase and lowercase.",
  ],
  cdp_endpoint: [
    "string",
    "Literal loopback Chrome DevTools Protocol endpoint.",
  ],
  comment: ["string", "Exact analyst comment text to write."],
  comparisons: ["array", "Validated comparison Evidence records to aggregate."],
  coverage: ["object", "Exact reconstruction-coverage commitment to verify."],
  direction: [
    "string",
    "Direction in which to traverse or compare relationships.",
  ],
  document: ["string", "Exact provider document or program identity."],
  error: [
    "object",
    "Structured, caller-actionable error when the operation fails.",
  ],
  evidence: ["object", "Evidence record produced by this operation."],
  evidence_id: [
    "string",
    "Stable identifier of the recorded Evidence observation.",
  ],
  executable: ["string", "Command name or executable path to run."],
  format: ["string", "Declared input artifact format."],
  name: ["string", "Exact name used by this operation."],
  pattern: [
    "string",
    "Literal text or regular expression used to filter matching results.",
  ],
  phase: ["string", "Current plan or execution phase of the operation."],
  plan: ["object", "Content-bound execution plan and its digest commitment."],
  query: ["string", "Non-empty feature or text query to investigate."],
  question: [
    "string",
    "Concrete unresolved question to retain for later investigation.",
  ],
  result: [undefined, "Primary structured result returned by this operation."],
  left: [undefined, "Left-hand input to compare."],
  limits: [
    "object",
    "Resource budgets that bound execution and retained output for this operation.",
  ],
  mode: ["string", "Operation mode that selects the requested behavior."],
  overwrite: ["boolean", "Whether an existing destination may be replaced."],
  path: ["string", "Local filesystem path used by this operation."],
  provider_id: [
    "string",
    "Exact deep-analysis provider ID, or automatic selection when omitted.",
  ],
  right: [undefined, "Right-hand input to compare."],
  source_evidence: [
    "array",
    "Evidence records supporting the prepared source transformation.",
  ],
  status: ["string", "Current lifecycle or verification status."],
  summary: ["string", "Concise evidence-backed summary of the result."],
  symbols: ["array", "Ordered Swift symbols to demangle."],
  target_id: [
    "string",
    "Exact CDP target identifier selected from the endpoint's target listing.",
  ],
  unknown_id: ["string", "Exact residual-unknown identifier."],
};

type JsonType =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "array"
  | "object";

/** The one JSON type a property accepts besides null, or undefined. */
const declaredType = (
  schema: Readonly<Record<string, unknown>>,
): JsonType | undefined => {
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : [schema];
  const types = new Set<unknown>();
  for (const branch of branches) {
    if (!isRecord(branch)) return undefined;
    if (branch.type !== "null") types.add(branch.type);
  }
  const [type] = types;
  return types.size === 1 && typeof type === "string"
    ? (type as JsonType)
    : undefined;
};

/** Name-derived fallbacks, each for the JSON types it describes. */
const NAME_FALLBACKS: readonly (readonly [
  (property: string) => boolean,
  readonly JsonType[],
  (words: string) => string,
])[] = [
  [
    (name) => name.startsWith("max_"),
    ["integer", "number"],
    (words) => `Maximum permitted ${words.slice(4)} for this operation.`,
  ],
  [
    (name) => name.startsWith("include_"),
    ["boolean"],
    (words) => `Whether to include ${words.slice(8)} in the result.`,
  ],
  [
    (name) => name.startsWith("expected_"),
    ["string", "integer", "number"],
    (words) =>
      `Expected ${words.slice(9)} used to reject stale or mismatched input.`,
  ],
  [
    (name) => name.endsWith("_sha256"),
    ["string"],
    (words) => `Exact SHA-256 digest of ${words.slice(0, -7)}.`,
  ],
  [
    (name) => name.endsWith("_evidence_id"),
    ["string"],
    (words) =>
      `Exact Evidence identifier for the ${words.slice(0, -12)} observation.`,
  ],
  [
    (name) => name.endsWith("_evidence_ids"),
    ["array"],
    (words) =>
      `Ordered Evidence identifiers for the ${words.slice(0, -13)} observations.`,
  ],
  [
    (name) => name.endsWith("_path"),
    ["string"],
    (words) => `Local filesystem path for ${words.slice(0, -5)}.`,
  ],
  [
    (name) => name.endsWith("_uri"),
    ["string"],
    (words) => `Canonical URI for ${words.slice(0, -4)}.`,
  ],
  [
    (name) => name.endsWith("_bytes"),
    ["integer", "number"],
    (words) => `Byte count for ${words.slice(0, -6)}.`,
  ],
  [
    (name) => name.endsWith("_root") || name.endsWith("_roots"),
    ["string", "array"],
    (words) => `Local filesystem ${words} selected for this operation.`,
  ],
  [
    (name) => name.startsWith("is_") || name.startsWith("has_"),
    ["boolean"],
    (words) => `Whether ${words}.`,
  ],
];

/** The fallback description for a property its contract left undescribed. */
export const fallbackPropertyDescription: PropertyDescriber = (
  property,
  schema,
) => {
  const type = declaredType(schema);
  const explicit = Object.hasOwn(PROPERTY_DESCRIPTIONS, property)
    ? PROPERTY_DESCRIPTIONS[property]
    : undefined;
  if (explicit !== undefined)
    return explicit[0] === undefined || explicit[0] === type
      ? explicit[1]
      : undefined;
  const words = property.replaceAll("_", " ");
  for (const [matches, types, describe] of NAME_FALLBACKS)
    if (matches(property))
      return type !== undefined && types.includes(type)
        ? describe(words)
        : undefined;
  // A generic sentence would only restate the property name in every schema.
  return undefined;
};

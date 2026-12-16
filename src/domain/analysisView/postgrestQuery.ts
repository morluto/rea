import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import { iterateUrlQueryParameters } from "../recordedTransportUrl.js";

/** One parsed PostgREST horizontal filter expression (e.g. `eq.42`, `in.(a,b)`, `not.is.null`). */
export type PostgrestFilter =
  | {
      readonly operator: "eq" | "neq";
      readonly value: string;
      readonly negated: boolean;
    }
  | {
      readonly operator: "in";
      readonly values: readonly string[];
      readonly negated: boolean;
    }
  | {
      readonly operator: "is";
      readonly value: "null" | "true" | "false" | "unknown";
      readonly negated: boolean;
    }
  | {
      readonly operator: "gt" | "gte" | "lt" | "lte";
      readonly value: string;
      readonly negated: boolean;
    }
  | {
      readonly operator: "like" | "ilike";
      readonly tokens: readonly LikeToken[];
      readonly negated: boolean;
    };

/** Parse the parenthesized list inside a PostgREST `in.(...)` filter value. */
export const parsePostgrestInValues = (
  inner: string,
): readonly string[] | undefined => {
  if (inner.length === 0) return [];
  const values: string[] = [];
  let index = 0;
  while (index <= inner.length) {
    if (inner[index] === '"') {
      index += 1;
      let current = "";
      let closed = false;
      while (index < inner.length) {
        const ch = inner[index]!;
        if (ch === "\\" && index + 1 < inner.length) {
          current += inner[index + 1]!;
          index += 2;
        } else if (ch === '"') {
          if (inner[index + 1] === '"') {
            current += '"';
            index += 2;
          } else {
            index += 1;
            closed = true;
            break;
          }
        } else {
          current += ch;
          index += 1;
        }
      }
      if (!closed) return undefined;
      values.push(current);
      if (index === inner.length) break;
      if (inner[index] !== ",") return undefined;
      index += 1;
    } else {
      const comma = inner.indexOf(",", index);
      if (comma === -1) {
        values.push(inner.slice(index));
        break;
      }
      values.push(inner.slice(index, comma));
      index = comma + 1;
    }
  }
  return values;
};

/** Parse a PostgREST horizontal filter query parameter value, or undefined for ordinary values. */
export const parsePostgrestFilter = (
  raw: string,
): PostgrestFilter | undefined => {
  const negated = raw.startsWith("not.");
  const expr = negated ? raw.slice(4) : raw;
  const dot = expr.indexOf(".");
  if (dot <= 0) return undefined;
  const op = expr.slice(0, dot);
  const rest = expr.slice(dot + 1);
  if (op === "eq" || op === "neq")
    return { operator: op, value: rest, negated };
  if (op === "in") {
    if (!rest.startsWith("(") || !rest.endsWith(")")) return undefined;
    const values = parsePostgrestInValues(rest.slice(1, -1));
    return values === undefined
      ? undefined
      : { operator: "in", values, negated };
  }
  if (op === "is") {
    const lower = rest.toLowerCase();
    if (
      lower === "null" ||
      lower === "true" ||
      lower === "false" ||
      lower === "unknown"
    )
      return { operator: "is", value: lower, negated };
    return undefined;
  }
  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    if (rest.length === 0) return undefined;
    return { operator: op, value: rest, negated };
  }
  if (op === "like" || op === "ilike") {
    const tokens = parseLikePattern(rest, op === "ilike");
    return tokens === undefined ? undefined : { operator: op, tokens, negated };
  }
  return undefined;
};

type LikeToken =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "one" | "many" };

/** Interpret PostgREST aliases and SQL escapes once at the filter boundary. */
const parseLikePattern = (
  pattern: string,
  caseInsensitive: boolean,
): readonly LikeToken[] | undefined => {
  // PostgREST replaces every star with percent before passing the SQL pattern.
  const normalized = pattern.replaceAll("*", "%");
  const characters = Array.from(
    caseInsensitive ? normalized.toLowerCase() : normalized,
  );
  const tokens: LikeToken[] = [];
  for (let i = 0; i < characters.length; i += 1) {
    const character = characters[i]!;
    if (character === "\\") {
      const escaped = characters[++i];
      if (escaped === undefined) return undefined;
      tokens.push({ kind: "literal", value: escaped });
    } else if (character === "%") {
      if (tokens.at(-1)?.kind !== "many") tokens.push({ kind: "many" });
    } else if (character === "_") {
      tokens.push({ kind: "one" });
    } else {
      tokens.push({ kind: "literal", value: character });
    }
  }
  return tokens;
};

/** Match parsed SQL LIKE tokens against Unicode characters, including SQL escapes. */
const matchesLikePattern = (
  text: string,
  tokens: readonly LikeToken[],
  caseInsensitive: boolean,
): boolean => {
  const source = Array.from(caseInsensitive ? text.toLowerCase() : text);
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < source.length) {
    const token = tokens[pi];
    if (token?.kind === "many") {
      starPi = pi++;
      starSi = si;
    } else if (
      token?.kind === "one" ||
      (token?.kind === "literal" && token.value === source[si])
    ) {
      si += 1;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (tokens[pi]?.kind === "many") pi += 1;
  return pi === tokens.length;
};

interface CanonicalDecimal {
  readonly sign: -1 | 0 | 1;
  readonly normExp: number;
  readonly sigDigits: string;
}

const parseCanonicalDecimal = (raw: string): CanonicalDecimal | undefined => {
  const match =
    /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/u.exec(
      raw.trim(),
    );
  if (match === null) return undefined;
  const intPart = match[2] ?? "";
  const fracPart = match[3] ?? match[4] ?? "";
  const exp = match[5] === undefined ? 0 : Number.parseInt(match[5], 10);
  if (!Number.isSafeInteger(exp)) return undefined;
  const allDigits = `${intPart}${fracPart}`;
  const firstNonZero = allDigits.search(/[1-9]/u);
  if (firstNonZero === -1) return { sign: 0, normExp: 0, sigDigits: "0" };
  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits[lastNonZero] === "0") {
    lastNonZero -= 1;
  }
  const normExp = intPart.length - 1 - firstNonZero + exp;
  if (!Number.isSafeInteger(normExp)) return undefined;
  return {
    sign: match[1] === "-" ? -1 : 1,
    normExp,
    sigDigits: allDigits.slice(firstNonZero, lastNonZero + 1),
  };
};

const compareCanonicalDecimals = (
  left: CanonicalDecimal,
  right: CanonicalDecimal,
): number => {
  if (left.sign !== right.sign) return left.sign - right.sign;
  if (left.sign === 0) return 0;
  if (left.normExp !== right.normExp) {
    return (left.normExp - right.normExp) * left.sign;
  }
  if (left.sigDigits === right.sigDigits) return 0;
  return (left.sigDigits < right.sigDigits ? -1 : 1) * left.sign;
};

const compareOrderValues = (
  field: JsonValue | undefined,
  rawTarget: string,
): number | undefined => {
  if (field === undefined || field === null) return undefined;
  if (typeof field === "number") {
    const left = parseCanonicalDecimal(String(field));
    const right = parseCanonicalDecimal(rawTarget);
    return left === undefined || right === undefined
      ? undefined
      : compareCanonicalDecimals(left, right);
  }
  // Text ordering requires database collation evidence.
  if (typeof field === "string") return undefined;
  return undefined;
};

const isScalar = (
  value: JsonValue | undefined,
): value is string | number | boolean =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

/** PostgREST equality compares numbers by exact decimal form, strings/booleans textually, and containers via JSON equality. */
const postgrestValueEquals = (
  field: JsonValue,
  rawTarget: string,
): boolean | undefined => {
  if (typeof field === "number") {
    const compared = compareOrderValues(field, rawTarget);
    return compared === undefined ? undefined : compared === 0;
  }
  if (typeof field === "boolean" && !["true", "false"].includes(rawTarget))
    return undefined;
  if (isScalar(field)) return String(field) === rawTarget;
  const trimmed = rawTarget.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as JsonValue;
    return equalJsonValues(field, parsed);
  } catch {
    return undefined;
  }
};

/** Evaluate one parsed PostgREST filter against a single entity field value, preserving SQL UNKNOWN for nulls before negation. */
export const evaluatePostgrestFilter = (
  filter: PostgrestFilter,
  field: JsonValue | undefined,
): boolean | undefined => {
  if (filter.operator === "is") {
    if (
      filter.value !== "null" &&
      field !== undefined &&
      field !== null &&
      typeof field !== "boolean"
    )
      return undefined;
    const matched =
      filter.value === "null" || filter.value === "unknown"
        ? field === null || field === undefined
        : filter.value === "true"
          ? field === true
          : field === false;
    return filter.negated ? !matched : matched;
  }
  if (field === undefined || field === null) return false;
  let outcome: boolean | undefined;
  switch (filter.operator) {
    case "eq":
      outcome = postgrestValueEquals(field, filter.value);
      break;
    case "neq": {
      const equal = postgrestValueEquals(field, filter.value);
      outcome = equal === undefined ? undefined : !equal;
      break;
    }
    case "in": {
      // Validate every operand before membership; a matching prefix cannot hide an invalid value.
      const matches = filter.values.map((value) =>
        postgrestValueEquals(field, value),
      );
      outcome = matches.includes(undefined)
        ? undefined
        : matches.includes(true);
      break;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const order = compareOrderValues(field, filter.value);
      if (order === undefined) outcome = undefined;
      else if (filter.operator === "gt") outcome = order > 0;
      else if (filter.operator === "gte") outcome = order >= 0;
      else if (filter.operator === "lt") outcome = order < 0;
      else outcome = order <= 0;
      break;
    }
    case "like":
    case "ilike":
      outcome =
        typeof field === "string"
          ? matchesLikePattern(
              field,
              filter.tokens,
              filter.operator === "ilike",
            )
          : undefined;
      break;
  }
  if (outcome === undefined) return undefined;
  return filter.negated ? !outcome : outcome;
};

export const POSTGREST_OBSERVED_TYPES = [
  "string",
  "integer",
  "decimal",
  "boolean",
  "array",
  "object",
] as const;

export type PostgrestObservedType = (typeof POSTGREST_OBSERVED_TYPES)[number];

/** JSON categories observed in captured fields; these do not assert a SQL column type. */
export const postgrestObservedType = (
  value: JsonValue | undefined,
): PostgrestObservedType | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "decimal";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  return Array.isArray(value) ? "array" : "object";
};

// Only operand validity is consulted, never these values' match results.
// One representative per category shares the actual evaluator's syntax rules.
const POSTGREST_TYPE_REPRESENTATIVES: Record<PostgrestObservedType, JsonValue> =
  {
    string: "",
    integer: 0,
    decimal: 0.5,
    boolean: false,
    array: [],
    object: {},
  };

/** Validate against retained and current field types before row selection can short-circuit. */
export const supportsPostgrestFilter = (
  filter: PostgrestFilter,
  fields: readonly (JsonValue | undefined)[],
  observedTypes: readonly PostgrestObservedType[] = [],
): boolean => {
  const types = new Set(observedTypes);
  for (const value of fields) {
    const type = postgrestObservedType(value);
    if (type !== undefined) types.add(type);
  }
  const known = [...types].map((type) => POSTGREST_TYPE_REPRESENTATIVES[type]);
  if (filter.operator === "is")
    return (
      filter.value === "null" ||
      (known.length > 0 && known.every((value) => typeof value === "boolean"))
    );
  // Integral JSON samples cannot distinguish SQL integer columns from decimal columns.
  // Only a non-integral observation establishes that decimal operand syntax is usable.
  if (
    known.some((value) => typeof value === "number") &&
    !known.some(
      (value) => typeof value === "number" && !Number.isInteger(value),
    ) &&
    !("tokens" in filter)
  ) {
    const targets = filter.operator === "in" ? filter.values : [filter.value];
    if (targets.some((value) => !/^[+-]?\d+$/u.test(value.trim())))
      return false;
  }
  return (
    known.length > 0 &&
    known.every((value) => evaluatePostgrestFilter(filter, value) !== undefined)
  );
};

/** Parse a single-column PostgREST `order` value (`col.asc`, `col.desc`, optional `.nullsfirst`/`.nullslast`). */
export const parsePostgrestOrder = (
  value: string,
):
  | {
      readonly column: string;
      readonly descending: boolean;
      readonly nulls?: "first" | "last";
    }
  | undefined => {
  const match =
    /^([A-Za-z_][A-Za-z0-9_]*)\.(asc|desc)(?:\.(nullsfirst|nullslast))?$/iu.exec(
      value,
    );
  if (match === null) return undefined;
  const nullModifier = match[3]?.toLowerCase();
  return {
    column: match[1]!,
    descending: match[2]!.toLowerCase() === "desc",
    ...(nullModifier === "nullsfirst"
      ? { nulls: "first" as const }
      : nullModifier === "nullslast"
        ? { nulls: "last" as const }
        : {}),
  };
};

const pathSegments = (path: string): string[] => {
  const parts = path.split("/");
  if (parts[0] === "") parts.shift();
  if (parts.at(-1) === "") parts.pop();
  return parts;
};

/** Whether a path matches PostgREST's `/rest/v1/<table>` table endpoint. */
export const isPostgrestTablePath = (path: string): boolean => {
  const segments = pathSegments(path);
  return (
    segments.length === 3 &&
    segments[0] === "rest" &&
    segments[1] === "v1" &&
    segments[2] !== "rpc"
  );
};

/** Whether a path matches PostgREST's `/rest/v1/rpc/<fn>` RPC endpoint. */
export const isPostgrestRpcPath = (path: string): boolean => {
  const segments = pathSegments(path);
  return (
    segments.length === 4 &&
    segments[0] === "rest" &&
    segments[1] === "v1" &&
    segments[2] === "rpc"
  );
};

/** Whether a path matches Supabase's `/functions/v1/<name>` Edge Function endpoint. */
export const isSupabaseEdgeFunctionPath = (path: string): boolean => {
  const segments = pathSegments(path);
  return (
    segments.length >= 3 && segments[0] === "functions" && segments[1] === "v1"
  );
};

/** Whether segment `position` in a literal path is a PostgREST table, RPC name, or Edge Function name. */
export const isPostgrestNamedSegment = (
  literals: readonly (string | undefined)[],
  position: number,
): boolean => {
  // `/rest/v1/<table>`
  if (
    position === 2 &&
    literals[0] === "rest" &&
    literals[1] === "v1" &&
    literals[2] !== "rpc"
  )
    return true;
  // `/rest/v1/rpc/<fn>`
  if (
    position === 3 &&
    literals[0] === "rest" &&
    literals[1] === "v1" &&
    literals[2] === "rpc"
  )
    return true;
  // `/functions/v1/<name>`
  if (position === 2 && literals[0] === "functions" && literals[1] === "v1")
    return true;
  return false;
};

/** Positive `eq.` and `in.(...)` filter targets parsed from one PostgREST query string. */
export interface PostgrestFilterTarget {
  readonly parameter: string;
  readonly operator: "eq" | "in";
  readonly values: readonly string[];
}

/** Extract positive `eq.` and `in.(...)` PostgREST filter targets from a URL query string. */
export const postgrestFilterTargets = (
  query: string | undefined,
): readonly PostgrestFilterTarget[] => {
  if (query === undefined || query.length === 0) return [];
  const targets: PostgrestFilterTarget[] = [];
  for (const [parameter, rawValue] of iterateUrlQueryParameters(query)) {
    const parsed = parsePostgrestFilter(rawValue);
    if (parsed === undefined || parsed.negated) continue;
    if (parsed.operator === "eq")
      targets.push({ parameter, operator: "eq", values: [parsed.value] });
    else if (parsed.operator === "in" && parsed.values.length > 0)
      targets.push({ parameter, operator: "in", values: parsed.values });
  }
  return targets;
};

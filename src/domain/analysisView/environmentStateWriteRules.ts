import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  decodedSegment,
  isParam,
  normalizedPath,
  pathSegmentMatches,
  same,
  segmentsOf,
  type JsonObject,
} from "./environmentStateRules.js";
import {
  sortedStrings,
  type Ampersand,
  type ClockFormat,
} from "../environment/environmentStateWriteValues.js";
import {
  showsFixedWidth,
  trimmedLike,
  type ClockPattern,
} from "../environment/environmentStateWriteClockFormats.js";

export type WriteEffect = "create" | "update" | "delete" | "document" | "none";

export type WriteReason =
  | "no-state-target"
  | "no-call"
  | "body-unusable"
  | "no-observation"
  | "unexplained-change"
  | "contradicted"
  | "side-effect"
  | "unconfirmed"
  | "incomplete-entities"
  | "unknown-clock";

export const usesWriteClock = (plan: Pick<StateWritePlan, "rules">): boolean =>
  plan.rules.some(
    (rule) =>
      rule.rule === "clock" ||
      rule.rule === "held-clock" ||
      rule.rule === "nested-clock" ||
      rule.rule === "made-object",
  );

export type GeneratedRule =
  | {
      readonly field: string;
      readonly rule: "identity";
      readonly generator: "sequence" | "uuid" | "token";
    }
  | {
      readonly field: string;
      readonly rule: "sequence";
      readonly scope: "collection" | "type";
      readonly start?: number;
      readonly sent?: true;
    }
  | { readonly field: string; readonly rule: "unique" }
  | {
      readonly field: string;
      readonly rule: "renewed";
      readonly pointers: string[];
    }
  | {
      readonly field: string;
      readonly rule: "clock";
      readonly format: ClockFormat;
    }
  | {
      readonly field: string;
      readonly rule: "nested-clock";
      readonly members: string[];
      readonly format: ClockFormat;
    }
  | {
      readonly field: string;
      readonly rule: "held-clock";
      readonly format: ClockFormat;
    }
  | {
      readonly field: string;
      readonly rule: "made-object";
      readonly clocks: string[];
      readonly format: ClockFormat;
      readonly own: string[];
      readonly counts: { readonly member: string; readonly start: number }[];
    };

export type FieldRule =
  | GeneratedRule
  | { readonly field: string; readonly rule: "echo"; readonly sorted?: true }
  | { readonly field: string; readonly rule: "copy"; readonly from: string }
  | { readonly field: string; readonly rule: "path"; readonly from: string }
  | {
      readonly field: string;
      readonly rule: "slug";
      readonly from: string;
      readonly ampersand?: Ampersand;
    }
  | { readonly field: string; readonly rule: "template"; readonly from: string }
  | {
      readonly field: string;
      readonly rule: "composed";
      readonly parts: ComposedPart[];
    }
  | {
      readonly field: string;
      readonly rule: "reference";
      readonly member: string;
      readonly type: string;
      readonly fields: string[];
      readonly many?: true;
    }
  | { readonly field: string; readonly rule: "increment" }
  | {
      readonly field: string;
      readonly rule: "constant";
      readonly value: JsonValue;
    }
  | {
      readonly field: string;
      readonly rule: "stamp";
      readonly value: JsonValue;
    }
  | {
      readonly field: string;
      readonly rule: "derived";
      readonly value: JsonValue;
      readonly from: JsonValue;
      readonly member: string;
    }
  | {
      readonly field: string;
      readonly rule: "set";
      readonly value: JsonValue;
    }
  | {
      readonly field: string;
      readonly rule: "toggle";
    };

export const siblingTrimmedClocks = (
  rules: readonly FieldRule[],
  values: Readonly<Record<string, JsonValue>> | undefined,
  ...later: readonly Readonly<Record<string, JsonValue>>[]
): FieldRule[] => {
  const trimmed = new Map<string, Extract<ClockFormat, { kind: "iso" }>>();
  for (const rule of rules) {
    if (
      rule.rule !== "clock" ||
      rule.format.kind !== "iso" ||
      rule.format.trimmed !== true
    )
      continue;
    const format = rule.format;
    const group = `${format.separator}${format.zone}`;
    const widest = trimmed.get(group);
    if (widest === undefined || format.fraction > widest.fraction)
      trimmed.set(group, format);
  }
  if (trimmed.size === 0) return [...rules];
  return rules.map((rule) => {
    if (rule.rule !== "clock" || rule.format.kind !== "iso") return rule;
    const peer = trimmed.get(`${rule.format.separator}${rule.format.zone}`);
    if (peer === undefined) return rule;
    const format = later.some((fields) =>
      showsFixedWidth(rule.format, ownMember(fields, rule.field)),
    )
      ? rule.format
      : trimmedLike(rule.format, peer, ownMember(values, rule.field));
    return format === rule.format ? rule : { ...rule, format };
  });
};

export const alikeRules = (
  held: FieldRule,
  later: FieldRule,
  kept: ReadonlySet<string> = new Set(),
): FieldRule | undefined => {
  if (held.rule !== "echo" || later.rule !== "echo")
    return same(held, later) ? held : undefined;
  if ((held.sorted === true) === (later.sorted === true)) return held;
  if (kept.has(held.field)) return undefined;
  return held.sorted === true ? held : later;
};

export const keptOrders = (body: JsonObject, stored: JsonObject): string[] =>
  Object.keys(body).filter(
    (member) =>
      sortedStrings(body[member]) !== undefined &&
      same(ownMember(stored, member), body[member]),
  );

export type ComposedPart =
  | { readonly text: string }
  | { readonly from: string; readonly as: "value" }
  | {
      readonly from: string;
      readonly as: "slug";
      readonly ampersand?: Ampersand;
    }
  | {
      readonly from: string;
      readonly as: "clock";
      readonly pattern: ClockPattern;
    };

export type InsertRule =
  | { readonly rule: "first" | "last" }
  | {
      readonly rule: "sorted";
      readonly field: string;
      readonly direction: "ascending" | "descending";
    };

export type JsonKind = "array" | "boolean" | "number" | "object" | "string";

export interface WriteBody {
  readonly accepted: string[];
  readonly fixed: { readonly member: string; readonly sent: JsonValue }[];
  readonly required: string[];
  readonly identity: string | null;
  readonly kinds: { readonly member: string; readonly kind: JsonKind }[];
  readonly envelope?: string | undefined;
  readonly defaults?:
    | { readonly member: string; readonly value: JsonValue }[]
    | undefined;
  readonly blank?:
    | { readonly member: string; readonly sent: JsonValue }[]
    | undefined;
}

const isEmptyContainerSpelling = (value: JsonValue | undefined): boolean =>
  value === null ||
  (Array.isArray(value)
    ? value.length === 0
    : typeof value === "object" && Object.keys(value).length === 0);

export const emptySpellings = (
  left: JsonValue | undefined,
  right: JsonValue | undefined,
): boolean => isEmptyContainerSpelling(left) && isEmptyContainerSpelling(right);

export const isBlankValue = (value: JsonValue | undefined): boolean =>
  value === "" || value === false || isEmptyContainerSpelling(value);

export type WriteAddress =
  | { readonly by: "action"; readonly segment: string }
  | {
      readonly by: "ids";
      readonly member: string | null;
      readonly kind: "number" | "string";
    }
  | { readonly by: "elements"; readonly member: string | null };

export type BodyAddress = Exclude<WriteAddress, { by: "action" }>;

export interface WriteResponse {
  readonly ordinal: number;
  readonly shape: "entity" | "identity" | "empty" | "recorded";
  readonly pointer: string | null;
}

export interface StateWritePlan {
  readonly tool: string;
  readonly effect: WriteEffect;
  readonly target: string | null;
  readonly served: boolean;
  readonly reason: WriteReason | null;
  readonly reason_detail?: string;
  readonly exemplar_ordinal: number | null;
  readonly observation: {
    readonly ordinal: number;
    readonly pointer: string;
    readonly read?: {
      readonly ordinal: number;
      readonly pointer: string;
      readonly shape: "item" | "list";
      readonly unloaded?: string[];
    };
  } | null;
  readonly response: WriteResponse | null;
  readonly body: WriteBody | null;
  readonly rules: FieldRule[];
  readonly collection: string | null;
  readonly insert: InsertRule | null;
  readonly merge: "merge" | "replace" | null;
  readonly checked_record_ordinals: number[];
  readonly contradicted_by: number | null;
  readonly address?: WriteAddress | undefined;
}

interface WriteToolFacts {
  readonly method: string;
  readonly path_template: string;
}

export const classifyWrite = (
  tool: WriteToolFacts,
  types: ReadonlySet<string>,
  documents: ReadonlyMap<string, string>,
): { readonly effect: WriteEffect; readonly target: string | null } => {
  const segments = segmentsOf(tool.path_template);
  const path = normalizedPath(tool.path_template);
  const parent = `/${segments.slice(0, -1).join("/")}`;
  const item = segments.length > 0 && isParam(segments.at(-1)!);
  if (tool.method === "POST" && types.has(path))
    return { effect: "create", target: path };
  if (item && types.has(parent)) {
    if (tool.method === "DELETE") return { effect: "delete", target: parent };
    if (["PUT", "PATCH", "POST"].includes(tool.method))
      return { effect: "update", target: parent };
  }
  const document = documents.get(path);
  if (document !== undefined && ["PUT", "PATCH", "POST"].includes(tool.method))
    return { effect: "document", target: document };
  return { effect: "none", target: null };
};

export const unservedPlan = (
  tool: string,
  effect: WriteEffect,
  target: string | null,
  reason: WriteReason,
): StateWritePlan => ({
  tool,
  effect,
  target,
  served: false,
  reason,
  exemplar_ordinal: null,
  observation: null,
  response: null,
  body: null,
  rules: [],
  collection: null,
  insert: null,
  merge: null,
  checked_record_ordinals: [],
  contradicted_by: null,
});

export interface WriteCall {
  readonly path: string;
  readonly pathValues: ReadonlyMap<string, string>;
  readonly body: JsonObject | undefined;
}

export const pathParameterKeys = (
  segments: readonly string[],
): Map<number, string> => {
  const parameters = segments.flatMap((segment, index) =>
    isParam(segment) ? [[index, segment.slice(1, -1)] as const] : [],
  );
  const repeated =
    new Set(parameters.map(([, name]) => name)).size !== parameters.length;
  return new Map(
    parameters.map(([index, name]) => [
      index,
      repeated ? JSON.stringify([index, name]) : name,
    ]),
  );
};

export const pathValuesOf = (
  template: string,
  path: string,
): Map<string, string> | undefined => {
  const pattern = segmentsOf(template);
  const concrete = segmentsOf(path);
  if (pattern.length !== concrete.length) return undefined;
  const values = new Map<string, string>();
  const keys = pathParameterKeys(pattern);
  for (const [index, segment] of pattern.entries()) {
    const value = concrete[index]!;
    const key = keys.get(index);
    if (key !== undefined) values.set(key, decodedSegment(value));
    else if (segment !== value) return undefined;
  }
  return values;
};

export const prefixRelated = (left: string, right: string): boolean => {
  const a = segmentsOf(left);
  const b = segmentsOf(right);
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1)
    if (
      !isParam(a[index]!) &&
      !isParam(b[index]!) &&
      !pathSegmentMatches(a[index]!, b[index]!)
    )
      return false;
  return true;
};

import { appendToMapList } from "../appendToMapList.js";
import type { jsonValueType } from "../jsonShape.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import {
  spelledLikeObserved,
  spellingSummary,
  type SpellingSummary,
} from "./environmentManifestSpelling.js";
import type { RouteRule } from "./webNetworkRouteTemplates.js";
import { isPostgrestNamedSegment } from "./postgrestQuery.js";
import { appendAll } from "../appendAll.js";

export const TEMPLATE_RULES = [
  "after-uid-literal",
  "opaque-token",
  "sibling-variance",
  "sibling-pair-variance",
  "prefix-variance",
] as const;
export type TemplateRule = (typeof TEMPLATE_RULES)[number];
type SharedRule = Exclude<TemplateRule, "prefix-variance">;

export type JsonTypeName = ReturnType<typeof jsonValueType>;

export interface BodyShape {
  readonly type: "object";
  readonly properties: Readonly<Record<string, JsonTypeName>>;
}

export interface LiteralPart {
  readonly kind: "literal";
  readonly value: string;
}
interface ParamFields {
  readonly kind: "param";
  readonly values: ReadonlySet<string>;
  readonly pairRole?: "namespace" | "name";
}
export type ParamPart =
  | (ParamFields & { readonly rule: RouteRule | SharedRule })
  | (ParamFields & {
      readonly rule: "prefix-variance";
      readonly sharedRule: SharedRule;
    });
export type RoutePart = LiteralPart | ParamPart;

export interface ToolGroup {
  readonly method: string;
  readonly origin: string;
  readonly api_surface_template: string;
  readonly parts: readonly RoutePart[];
  readonly positions: readonly number[];
  readonly statuses: ReadonlySet<number>;
  readonly contentTypes: ReadonlySet<string>;
  readonly queryNames: ReadonlySet<string>;
  readonly bodyShape: BodyShape | null;
}

const OPAQUE_TOKEN = /^(?=.*\d)(?=.*[a-z])[a-z0-9]{12,}$/u;
export const VERSION_TOKEN = /^v\d/u;
const STOP_WORDS = new Set([
  "search",
  "settings",
  "errors",
  "list",
  "members",
  "versions",
  "health",
  "merged",
  "usage",
  "checks",
  "dto",
  "markdown",
]);
export const SIBLING_VARIANCE_SEGMENT_LIMIT = 32;
export const SEGMENT_LIMITED_RULES = [
  "sibling-variance",
  "sibling-pair-variance",
  "prefix-variance",
] as const;
const OPT_IN_RULES: ReadonlySet<string> = new Set(TEMPLATE_RULES);

const param = (rule: SharedRule, values: Iterable<string>): ParamPart => ({
  kind: "param",
  rule,
  values: new Set(values),
});

const partKey = (part: RoutePart): unknown =>
  part.kind === "literal" ? part.value : ["param", part.rule];

const withParts = (
  group: ToolGroup,
  parts: readonly RoutePart[],
): ToolGroup => ({
  ...group,
  parts,
});

const earliest = (groups: readonly ToolGroup[]): ToolGroup =>
  groups.reduce((best, group) =>
    (group.positions[0] ?? Infinity) < (best.positions[0] ?? Infinity)
      ? group
      : best,
  );

const mergeGroups = (
  groups: readonly ToolGroup[],
  shape: ToolGroup,
): ToolGroup => {
  if (groups.length === 1) return groups[0]!;
  const primary = earliest(groups);
  return {
    method: primary.method,
    origin: primary.origin,
    api_surface_template: primary.api_surface_template,
    parts: shape.parts.map((part, index) =>
      part.kind === "literal"
        ? part
        : {
            ...part,
            values: new Set(
              groups.flatMap((group) => {
                const sibling = group.parts[index];
                if (sibling === undefined) return [];
                return sibling.kind === "param"
                  ? [...sibling.values]
                  : [sibling.value];
              }),
            ),
          },
    ),
    positions: groups
      .flatMap((group) => group.positions)
      .sort((left, right) => left - right),
    statuses: new Set(groups.flatMap((group) => [...group.statuses])),
    contentTypes: new Set(groups.flatMap((group) => [...group.contentTypes])),
    queryNames: new Set(groups.flatMap((group) => [...group.queryNames])),
    bodyShape: primary.bodyShape,
  };
};

const rebucket = (
  groups: readonly ToolGroup[],
  keyOf: (part: RoutePart) => unknown = partKey,
  shapeOf: (bucket: readonly ToolGroup[]) => ToolGroup = earliest,
): ToolGroup[] => {
  const buckets = new Map<string, ToolGroup[]>();
  for (const group of groups) {
    const key = compositeKey([
      group.method,
      group.origin,
      ...group.parts.map(keyOf),
    ]);
    appendToMapList(buckets, key, group);
  }
  return [...buckets.values()].map((bucket) =>
    mergeGroups(bucket, shapeOf(bucket)),
  );
};

const templateAfterUidLiteral = (parts: readonly RoutePart[]): RoutePart[] =>
  parts.map((part, index) => {
    const previous = parts[index - 1];
    return part.kind === "literal" &&
      previous?.kind === "literal" &&
      previous.value === "uid" &&
      !STOP_WORDS.has(part.value)
      ? param("after-uid-literal", [part.value])
      : part;
  });

const literalNames = (parts: readonly RoutePart[]): (string | undefined)[] =>
  parts.map((part) => (part.kind === "literal" ? part.value : undefined));

const templateOpaqueTokens = (parts: readonly RoutePart[]): RoutePart[] => {
  const literals = literalNames(parts);
  return parts.map((part, index) =>
    part.kind === "literal" &&
    OPAQUE_TOKEN.test(part.value) &&
    !VERSION_TOKEN.test(part.value) &&
    !isPostgrestNamedSegment(literals, index)
      ? param("opaque-token", [part.value])
      : part,
  );
};

const literalAt = (group: ToolGroup, position: number): string => {
  const part = group.parts[position];
  return part?.kind === "literal" ? part.value : "";
};

const identifierLikeSiblings = (
  literal: readonly ToolGroup[],
  position: number,
): ReadonlySet<ToolGroup> => {
  const eligible = new Set<ToolGroup>();
  const sampleParts = literal[0]?.parts;
  if (
    sampleParts !== undefined &&
    isPostgrestNamedSegment(literalNames(sampleParts), position)
  )
    return eligible;
  const previous = sampleParts?.[position - 1];
  const plural = previous?.kind === "literal" && previous.value.endsWith("s");
  const hyphenated: ToolGroup[] = [];
  for (const group of literal) {
    const value = literalAt(group, position);
    if (STOP_WORDS.has(value)) continue;
    if (/[\d:]/u.test(value)) eligible.add(group);
    if (plural && value.includes("-")) hyphenated.push(group);
  }
  if (hyphenated.length >= 3)
    for (const group of hyphenated) eligible.add(group);
  return eligible;
};

const optInParamAt = (group: ToolGroup, position: number): boolean => {
  const part = group.parts[position];
  return part?.kind === "param" && OPT_IN_RULES.has(part.rule);
};

const mergeLiteralSiblings = (
  literal: readonly ToolGroup[],
  position: number,
): ToolGroup[] => {
  const eligible = identifierLikeSiblings(literal, position);
  if (eligible.size < 2) return [...literal];
  const groups = [...eligible];
  const first = earliest(groups);
  const shape = withParts(
    first,
    first.parts.map((part, index) =>
      index === position ? param("sibling-variance", []) : part,
    ),
  );
  return [
    mergeGroups(groups, shape),
    ...literal.filter((group) => !eligible.has(group)),
  ];
};

const mergeSiblings = (
  bucket: readonly ToolGroup[],
  position: number,
): ToolGroup[] => {
  if (bucket.length < 2) return [...bucket];
  const templated = bucket.filter(
    (group) => group.parts[position]?.kind === "param",
  );
  const literal = bucket.filter(
    (group) => group.parts[position]?.kind === "literal",
  );
  const targets = templated.filter((group) => optInParamAt(group, position));
  if (targets.length === 0)
    return [...templated, ...mergeLiteralSiblings(literal, position)];
  const target = earliest(targets);
  const foldable = new Set(
    literal.filter((group) => !STOP_WORDS.has(literalAt(group, position))),
  );
  return [
    mergeGroups([target, ...foldable], target),
    ...templated.filter((group) => group !== target),
    ...literal.filter((group) => !foldable.has(group)),
  ];
};

const mergeSiblingPositions = (
  groups: readonly ToolGroup[],
  width: 1 | 2,
  mergeBucket: (bucket: readonly ToolGroup[], position: number) => ToolGroup[],
  eligible?: (group: ToolGroup, position: number) => boolean,
): ToolGroup[] => {
  let current = [...groups];
  const longest = Math.max(0, ...current.map((group) => group.parts.length));
  for (let position = 2; position + width <= longest; position += 1) {
    const buckets = new Map<string, ToolGroup[]>();
    const output: ToolGroup[] = [];
    const end = position + width;
    for (const group of current) {
      if (end > group.parts.length || eligible?.(group, position) === false) {
        output.push(group);
        continue;
      }
      const key = compositeKey([
        group.method,
        group.origin,
        group.parts.length,
        ...group.parts.map((part, index) =>
          index >= position && index < end ? null : partKey(part),
        ),
      ]);
      appendToMapList(buckets, key, group);
    }
    for (const bucket of buckets.values())
      appendAll(output, mergeBucket(bucket, position));
    current = output;
  }
  return current;
};

const mergeSiblingVariance = (groups: readonly ToolGroup[]): ToolGroup[] =>
  mergeSiblingPositions(groups, 1, mergeSiblings);

export const SIBLING_PAIR_MINIMUM = 3;

const pairCandidate = (group: ToolGroup, position: number): boolean => {
  const previous = group.parts[position - 1];
  const first = group.parts[position];
  const second = group.parts[position + 1];
  return (
    previous?.kind === "literal" &&
    previous.value.endsWith("s") &&
    !STOP_WORDS.has(previous.value) &&
    first?.kind === "literal" &&
    second?.kind === "literal" &&
    group.parts[position + 2]?.kind === "literal" &&
    [first.value, second.value].every(
      (value) => !STOP_WORDS.has(value) && !VERSION_TOKEN.test(value),
    )
  );
};

const mergePairBucket = (
  bucket: readonly ToolGroup[],
  position: number,
): ToolGroup[] => {
  const pairs = new Set(
    bucket.map((group) =>
      compositeKey([
        literalAt(group, position),
        literalAt(group, position + 1),
      ]),
    ),
  );
  const firsts = new Set(bucket.map((group) => literalAt(group, position)));
  const seconds = new Set(
    bucket.map((group) => literalAt(group, position + 1)),
  );
  if (pairs.size < SIBLING_PAIR_MINIMUM || firsts.size < 2 || seconds.size < 2)
    return [...bucket];
  const first = earliest(bucket);
  const shape = withParts(
    first,
    first.parts.map((part, index) =>
      index === position || index === position + 1
        ? {
            ...param("sibling-pair-variance", []),
            pairRole: index === position ? "namespace" : "name",
          }
        : part,
    ),
  );
  return [mergeGroups(bucket, shape)];
};

const mergeSiblingPairs = (groups: readonly ToolGroup[]): ToolGroup[] =>
  mergeSiblingPositions(groups, 2, mergePairBucket, pairCandidate);

const nameKey = (part: RoutePart): unknown =>
  part.kind === "literal"
    ? part.value
    : [
        "param",
        part.rule === "prefix-variance" ? part.sharedRule : part.rule,
        part.pairRole ?? null,
      ];

const prefixKey = (group: ToolGroup, position: number): string =>
  compositeKey([group.origin, ...group.parts.slice(0, position).map(nameKey)]);

interface SharedDonor {
  readonly part: ParamPart & { readonly rule: SharedRule };
  readonly values: Set<string>;
}

const isShared = (
  part: RoutePart | undefined,
): part is ParamPart & { readonly rule: SharedRule } =>
  part?.kind === "param" &&
  part.rule !== "prefix-variance" &&
  OPT_IN_RULES.has(part.rule);

type SharedPosition = readonly (SharedDonor & {
  readonly spelling: SpellingSummary;
})[];

const sharedPositions = (
  groups: readonly ToolGroup[],
  position: number,
  inRecordOrder: readonly number[],
): Map<string, SharedPosition> => {
  const donors = new Map<string, Map<string, SharedDonor>>();
  for (const index of inRecordOrder) {
    const group = groups[index]!;
    const part = group.parts[position];
    if (!isShared(part)) continue;
    const key = prefixKey(group, position);
    const byRule = donors.get(key) ?? new Map<string, SharedDonor>();
    donors.set(key, byRule);
    const rule = compositeKey([nameKey(part)]);
    const known = byRule.get(rule);
    if (known === undefined)
      byRule.set(rule, { part, values: new Set(part.values) });
    else for (const value of part.values) known.values.add(value);
  }
  return new Map(
    [...donors].map(([key, byRule]) => [
      key,
      [...byRule.values()].map((donor) => ({
        ...donor,
        spelling: spellingSummary(donor.values),
      })),
    ]),
  );
};

const donorFor = (
  value: string,
  donors: SharedPosition,
): SharedDonor | undefined =>
  value === "" || STOP_WORDS.has(value) || VERSION_TOKEN.test(value)
    ? undefined
    : (donors.find((donor) => donor.values.has(value)) ??
      donors.find((donor) => spelledLikeObserved(value, donor.spelling)));

const sharedShape = (bucket: readonly ToolGroup[]): ToolGroup => {
  const first = earliest(bucket);
  return withParts(
    first,
    first.parts.map((part, index) =>
      part.kind === "param" && part.rule === "prefix-variance"
        ? (bucket.map((group) => group.parts[index]).find(isShared) ?? part)
        : part,
    ),
  );
};

const mergePrefixVariance = (groups: readonly ToolGroup[]): ToolGroup[] => {
  let current = [...groups];
  const inRecordOrder = groups
    .map((_, index) => index)
    .sort(
      (left, right) =>
        (groups[left]!.positions[0] ?? 0) - (groups[right]!.positions[0] ?? 0),
    );
  const longest = groups.reduce(
    (length, group) => Math.max(length, group.parts.length),
    0,
  );
  for (let position = 0; position < longest; position += 1) {
    const shared = sharedPositions(current, position, inRecordOrder);
    if (shared.size === 0) continue;
    current = current.map((group) => {
      const part = group.parts[position];
      const donors =
        part?.kind === "literal"
          ? shared.get(prefixKey(group, position))
          : undefined;
      const known =
        part?.kind === "literal" && donors !== undefined
          ? donorFor(part.value, donors)
          : undefined;
      if (part?.kind !== "literal" || known === undefined) return group;
      const templated: ParamPart = {
        ...known.part,
        rule: "prefix-variance",
        sharedRule: known.part.rule,
        values: new Set([part.value]),
      };
      return withParts(
        group,
        group.parts.map((other, index) =>
          index === position ? templated : other,
        ),
      );
    });
  }
  return rebucket(current, nameKey, sharedShape);
};

const withinSegmentLimit = (
  groups: readonly ToolGroup[],
  pass: (groups: readonly ToolGroup[]) => ToolGroup[],
): ToolGroup[] => [
  ...pass(
    groups.filter(
      (group) => group.parts.length <= SIBLING_VARIANCE_SEGMENT_LIMIT,
    ),
  ),
  ...groups.filter(
    (group) => group.parts.length > SIBLING_VARIANCE_SEGMENT_LIMIT,
  ),
];

export const applyTemplateRules = (
  groups: readonly ToolGroup[],
  rules: ReadonlySet<TemplateRule>,
): ToolGroup[] => {
  let current = [...groups];
  if (rules.has("after-uid-literal"))
    current = current.map((group) =>
      withParts(group, templateAfterUidLiteral(group.parts)),
    );
  if (rules.has("opaque-token"))
    current = current.map((group) =>
      withParts(group, templateOpaqueTokens(group.parts)),
    );
  current = rebucket(current);
  if (rules.has("sibling-pair-variance"))
    current = withinSegmentLimit(current, mergeSiblingPairs);
  if (rules.has("sibling-variance"))
    current = withinSegmentLimit(current, mergeSiblingVariance);
  if (rules.has("prefix-variance"))
    current = withinSegmentLimit(current, mergePrefixVariance);
  return current;
};

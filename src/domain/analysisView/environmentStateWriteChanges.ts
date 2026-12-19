import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  isObject,
  same,
  type JsonObject,
  type StateEntity,
} from "./environmentStateRules.js";
import type { FieldRule, WriteCall } from "./environmentStateWriteRules.js";
import {
  integerOf,
  readClock,
  slugSpellings,
  sortedStrings,
  type Ampersand,
} from "../environment/environmentStateWriteValues.js";
import { freshUuid, renewedRule } from "./environmentStateWriteGenerated.js";
import { composedChange } from "./environmentStateWriteComposed.js";
import { referenceRule } from "./environmentStateWriteReferences.js";
import {
  derivedRule,
  freshToken,
  isClockNear,
  nestedClockRule,
  stampRule,
  type ChangeEvidence,
} from "./environmentStateWriteStamps.js";

export interface SlugSource {
  readonly from: string;
  readonly ampersand?: Ampersand;
}

export const slugRule = (field: string, source: SlugSource): FieldRule => ({
  field,
  rule: "slug",
  from: source.from,
  ...(source.ampersand === undefined ? {} : { ampersand: source.ampersand }),
});

export interface UpdateEvidence extends ChangeEvidence {
  readonly call: WriteCall & { readonly body: JsonObject };
  readonly method: string;
  readonly idField: string;
  readonly id: string;
  readonly startMs: number | undefined;
  readonly readFields?: readonly string[];
  readonly shown?: readonly string[];
  readonly action?: boolean;
  readonly named?: ((id: string) => readonly StateEntity[]) | undefined;
  readonly references?: readonly Extract<FieldRule, { rule: "reference" }>[];
}

export const changeRule = (
  evidence: UpdateEvidence,
  field: string,
  slugs: ReadonlyMap<string, SlugSource>,
): FieldRule | undefined => {
  const before = ownMember(evidence.before, field);
  const after = ownMember(evidence.after, field)!;
  if (readClock(after) !== undefined && isClockNear(after, evidence.startMs))
    return { field, rule: "clock", format: readClock(after)!.format };
  if (freshUuid(evidence, field)) return { field, rule: "unique" };
  const source = typeof after === "string" ? slugs.get(after) : undefined;
  if (source !== undefined) return slugRule(field, source);
  if (freshToken(evidence, field)) return { field, rule: "unique" };
  const nested = nestedClockRule(field, { before, after }, evidence);
  if (nested !== undefined) return nested;
  const reference =
    evidence.named === undefined
      ? undefined
      : referenceRule(field, after, evidence.call.body, evidence.named);
  if (reference !== undefined) return reference;
  const renewed =
    Array.isArray(before) || isObject(before)
      ? renewedRule(field, { before, after }, evidence.others)
      : undefined;
  if (renewed !== undefined) return renewed;
  const was = integerOf(before);
  if (was !== undefined && integerOf(after) === was + 1)
    return { field, rule: "increment" };
  return (
    stampRule(evidence, field) ??
    derivedRule(evidence, field) ??
    composedChange(field, {
      ...evidence,
      sent: evidence.call.body,
    }) ??
    actionRule(evidence, field)
  );
};

const actionRule = (
  evidence: UpdateEvidence,
  field: string,
): FieldRule | undefined => {
  const after = ownMember(evidence.after, field)!;
  return evidence.action === true &&
    (after === null || typeof after !== "object") &&
    readClock(after) === undefined
    ? { field, rule: "set", value: after }
    : undefined;
};

const inCallSecond = (
  value: JsonValue | undefined,
  startMs: number | undefined,
): boolean => {
  const clock = readClock(value);
  return (
    clock !== undefined &&
    startMs !== undefined &&
    clock.ms % 1000 === 0 &&
    clock.subMillisecond === 0 &&
    Math.abs(clock.ms - startMs) < 1000
  );
};

export const heldClock = (
  evidence: UpdateEvidence,
  member: string,
  sent: JsonValue,
): boolean =>
  inCallSecond(sent, evidence.startMs) &&
  same(ownMember(evidence.before, member), sent) &&
  same(ownMember(evidence.after, member), sent);

const CREATION_CLOCK = /creat(?:ed|ion)/iu;

export const sameSecondClocks = (evidence: UpdateEvidence): string[] =>
  Object.keys(evidence.after).filter(
    (field) =>
      !CREATION_CLOCK.test(field) &&
      !Object.hasOwn(evidence.call.body, field) &&
      Object.hasOwn(evidence.before, field) &&
      same(evidence.before[field], evidence.after[field]) &&
      inCallSecond(evidence.after[field], evidence.startMs),
  );

const sentSlugSource = (
  evidence: UpdateEvidence,
  member: string,
): SlugSource | undefined => {
  const stored = ownMember(evidence.after, member);
  if (typeof stored !== "string") return undefined;
  for (const [other, value] of Object.entries(evidence.call.body))
    if (
      other !== member &&
      typeof value === "string" &&
      same(ownMember(evidence.after, other), value)
    )
      for (const { slug, ampersand } of slugSpellings(value))
        if (slug === stored)
          return {
            from: other,
            ...(ampersand === undefined ? {} : { ampersand }),
          };
  return undefined;
};

const restampedClock = (
  evidence: UpdateEvidence,
  member: string,
  sent: JsonValue,
): boolean =>
  !CREATION_CLOCK.test(member) &&
  readClock(sent) !== undefined &&
  same(ownMember(evidence.before, member), sent) &&
  readClock(ownMember(evidence.after, member)) !== undefined &&
  isClockNear(ownMember(evidence.after, member)!, evidence.startMs);

export const sentRule = (
  evidence: UpdateEvidence,
  member: string,
  held: readonly string[],
): FieldRule => {
  const sent = ownMember(evidence.call.body, member)!;
  if (held.length === 1 && held[0] === member && !CREATION_CLOCK.test(member))
    return {
      field: member,
      rule: "held-clock",
      format: readClock(sent)!.format,
    };
  if (same(ownMember(evidence.after, member), sent))
    return { field: member, rule: "echo" };
  if (same(ownMember(evidence.after, member), sortedStrings(sent)))
    return { field: member, rule: "echo", sorted: true };
  if (restampedClock(evidence, member, sent))
    return {
      field: member,
      rule: "clock",
      format: readClock(ownMember(evidence.after, member))!.format,
    };
  const source = sentSlugSource(evidence, member);
  if (source !== undefined) return slugRule(member, source);
  return freshUuid(evidence, member)
    ? { field: member, rule: "unique" }
    : {
        field: member,
        rule: "constant",
        value: ownMember(evidence.after, member)!,
      };
};

import { jsonTextCodeUnits } from "../jsonSerialization.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import type { JsonValue } from "../jsonValue.js";
import { ownMember, same, type JsonObject } from "./environmentStateRules.js";
import { storedKinds } from "./environmentStateWriteApply.js";
import { composedValue } from "./environmentStateWriteComposed.js";
import {
  ampersandSpelled,
  type AmpersandSpelling,
} from "./environmentStateWriteCreateCalls.js";
import type { explainUpdate } from "./environmentStateWriteExplain.js";
import {
  alikeRules,
  type FieldRule,
  type StateWritePlan,
  type WriteBody,
} from "./environmentStateWriteRules.js";
import {
  integerOf,
  slugOf,
} from "../environment/environmentStateWriteValues.js";

export const unsentChange = (rule: FieldRule): boolean =>
  rule.rule === "increment" ||
  rule.rule === "slug" ||
  rule.rule === "composed" ||
  rule.rule === "stamp" ||
  rule.rule === "derived" ||
  rule.rule === "set" ||
  rule.rule === "toggle";

export const regenerates = (rule: FieldRule): boolean =>
  rule.rule === "unique" ||
  rule.rule === "renewed" ||
  rule.rule === "nested-clock";

export const keptFields = (before: JsonObject, after: JsonObject): string[] =>
  Object.keys(after).filter(
    (field) =>
      Object.hasOwn(before, field) && same(before[field], after[field]),
  );

export const disagreesWithCall = (
  rules: readonly FieldRule[],
  call: {
    readonly written: JsonObject;
    readonly after: JsonObject;
    readonly kept: readonly string[];
  },
): boolean => {
  let checkedKept = false;
  let kept: Set<string> | undefined;
  const hasKeptField = (field: string): boolean => {
    if (checkedKept) return (kept ??= new Set(call.kept)).has(field);
    checkedKept = true;
    return call.kept.includes(field);
  };
  return rules.some(
    (rule) =>
      (unsentChange(rule) &&
        Object.hasOwn(call.after, rule.field) &&
        !same(ownMember(call.written, rule.field), call.after[rule.field])) ||
      (regenerates(rule) && hasKeptField(rule.field)),
  );
};

export const toggledRules = (
  rules: readonly FieldRule[],
  later: readonly FieldRule[],
  before: JsonObject,
  steady: ReadonlySet<string>,
  earlier: readonly { readonly startedBoolean: ReadonlySet<string> }[],
): { readonly rules: FieldRule[]; readonly later: FieldRule[] } => {
  const byField = new Map<string, FieldRule>();
  for (const rule of rules)
    if (!byField.has(rule.field)) byField.set(rule.field, rule);
  const flipped = new Set(
    later.flatMap((rule) => {
      const was = ownMember(before, rule.field);
      const held = byField.get(rule.field);
      return rule.rule === "set" &&
        typeof was === "boolean" &&
        rule.value === !was &&
        !steady.has(rule.field) &&
        earlier.every((call) => call.startedBoolean.has(rule.field)) &&
        ((held?.rule === "set" && held.value === was) ||
          held?.rule === "toggle")
        ? [rule.field]
        : [];
    }),
  );
  const toggle = (rule: FieldRule): FieldRule =>
    flipped.has(rule.field) ? { field: rule.field, rule: "toggle" } : rule;
  return { rules: rules.map(toggle), later: later.map(toggle) };
};

export const steadyFields = (
  rules: readonly FieldRule[],
  before: JsonObject,
  after: JsonObject,
): string[] =>
  rules.flatMap((rule) =>
    rule.rule === "set" &&
    same(ownMember(before, rule.field), rule.value) &&
    same(ownMember(after, rule.field), rule.value)
      ? [rule.field]
      : [],
  );

const scalars = (object: JsonObject): Map<string, JsonValue> =>
  new Map(
    Object.entries(object).filter(
      ([, value]) => value === null || typeof value !== "object",
    ),
  );

type ObservedValue =
  | { readonly kind: "scalar"; readonly value: JsonValue }
  | { readonly kind: "structured"; readonly digest: string };

const observedValue = (value: JsonValue): ObservedValue =>
  value !== null && typeof value === "object"
    ? { kind: "structured", digest: digestCanonicalValue(value) }
    : { kind: "scalar", value };

const shownScalars = (shown: ReadonlyMap<string, ObservedValue>): JsonObject =>
  Object.fromEntries(
    [...shown].flatMap(([field, observed]) =>
      observed.kind === "scalar" ? [[field, observed.value]] : [],
    ),
  );

const sameObserved = (left: ObservedValue, right: ObservedValue): boolean =>
  left.kind === "structured"
    ? right.kind === "structured" && left.digest === right.digest
    : right.kind === "scalar" && same(left.value, right.value);

export interface UpdateCall {
  readonly shown: ReadonlyMap<string, ObservedValue>;
  readonly read: ReadonlyMap<string, ObservedValue>;
  readonly sent: ReadonlyMap<string, JsonValue>;
  readonly sentMembers: ReadonlySet<string>;
  readonly kept: readonly string[];
  readonly startedBoolean: ReadonlySet<string>;
}

export interface UpdateSpelling {
  readonly entity: JsonObject;
  readonly ampersands: ReadonlyMap<string, AmpersandSpelling>;
}

export const reconciledUpdateRule = (
  held: FieldRule,
  later: FieldRule,
  kept: ReadonlySet<string>,
  spelling?: UpdateSpelling,
): FieldRule | undefined => {
  const alike = alikeRules(held, later, kept);
  if (alike !== undefined) return alike;
  if (spelling !== undefined) {
    const spelled = ampersandSpelled(
      held,
      { rule: later, entity: spelling.entity },
      spelling.ampersands.get(held.field),
    );
    if (spelled !== undefined) return spelled;
  }
  for (const [derived, ambiguous] of [
    [held, later],
    [later, held],
  ] as const) {
    if (
      derived.rule === "slug" &&
      ambiguous.rule === "echo" &&
      ambiguous.sorted !== true
    )
      return derived;
    if (
      derived.rule === "clock" &&
      ambiguous.rule === "held-clock" &&
      same(derived.format, ambiguous.format)
    )
      return derived;
  }
  return undefined;
};

export const contradictsEarlierCalls = (
  draft: {
    readonly plan: { readonly rules: readonly FieldRule[] };
    readonly updates: readonly UpdateCall[];
  },
  rules: readonly FieldRule[],
): boolean => {
  const ruled = new Map(draft.plan.rules.map((rule) => [rule.field, rule]));
  return rules.some((rule) => {
    const held = ruled.get(rule.field);
    if (
      !(unsentChange(rule) || regenerates(rule) || rule.rule === "clock") ||
      (held !== undefined &&
        !(
          rule.rule === "slug" &&
          (held.rule === "echo" ||
            (held.rule === "slug" &&
              held.ampersand === undefined &&
              rule.ampersand !== undefined))
        ))
    )
      return false;
    const expected =
      rule.rule === "set" || rule.rule === "stamp" || rule.rule === "derived"
        ? observedValue(rule.value)
        : undefined;
    return draft.updates.some(({ shown, sent, kept }) => {
      if (regenerates(rule)) return kept.includes(rule.field);
      const observation = shown.get(rule.field);
      if (observation === undefined) return false;
      if (rule.rule === "increment")
        return (
          observation.kind === "structured" ||
          integerOf(observation.value) !== undefined
        );
      if (rule.rule === "set") return !sameObserved(observation, expected!);
      if (rule.rule === "clock" || rule.rule === "toggle") return true;
      if (rule.rule === "stamp") return !sameObserved(observation, expected!);
      if (rule.rule === "derived")
        return sent.has(rule.member) && !sameObserved(observation, expected!);
      if (rule.rule === "composed") {
        const value = composedValue(rule.parts, shownScalars(shown));
        return (
          value === undefined ||
          !sameObserved(observation, observedValue(value))
        );
      }
      const from = rule.rule === "slug" ? sent.get(rule.from) : undefined;
      return (
        rule.rule === "slug" &&
        (typeof from === "string"
          ? !sameObserved(
              observation,
              observedValue(slugOf(from, rule.ampersand)),
            )
          : !kept.includes(rule.field))
      );
    });
  });
};

export const refinedBody = (
  body: WriteBody,
  later: WriteBody,
  values: { readonly observed: JsonObject; readonly stored: JsonObject },
): WriteBody => {
  const fixed = new Set(body.fixed.map((entry) => entry.member));
  const known = new Set(body.accepted);
  const required = new Set(later.required);
  const accepted = later.accepted.filter((member) => !known.has(member));
  const held = body.defaults ?? [];
  const defaulted = new Set(held.map((entry) => entry.member));
  const defaults = [
    ...held,
    ...(later.defaults ?? []).filter((entry) => !defaulted.has(entry.member)),
  ];
  return {
    ...body,
    ...(defaults.length === 0 ? {} : { defaults }),
    identity: body.identity ?? later.identity,
    accepted: [...body.accepted, ...accepted],
    required: body.required.filter((member) => required.has(member)),
    fixed: [
      ...body.fixed,
      ...later.fixed.filter((entry) => !fixed.has(entry.member)),
    ],
    kinds: [
      ...body.kinds,
      ...storedKinds(accepted, values.observed, values.stored),
    ],
  };
};

export const conflictsWithPlan = (
  plan: Pick<StateWritePlan, "body" | "rules">,
  explained: ReturnType<typeof explainUpdate>,
  kept: ReadonlySet<string>,
  spelling?: UpdateSpelling,
): boolean => {
  const body = plan.body!;
  const fixed = new Map(body.fixed.map((entry) => [entry.member, entry.sent]));
  const rules = new Map(plan.rules.map((rule) => [rule.field, rule]));
  const { identity } = explained.body;
  return (
    explained.body.accepted.some((member) => fixed.has(member)) ||
    explained.body.fixed.some(
      (entry) =>
        body.accepted.includes(entry.member) ||
        entry.member === body.identity ||
        (fixed.has(entry.member) && !same(fixed.get(entry.member), entry.sent)),
    ) ||
    (identity !== null && fixed.has(identity)) ||
    explained.rules.some((rule) => {
      const held = rules.get(rule.field);
      return (
        held !== undefined &&
        reconciledUpdateRule(held, rule, kept, spelling) === undefined
      );
    })
  );
};

export const appliedUpdate = (
  plan: Pick<StateWritePlan, "body" | "rules">,
  at: {
    readonly targets: string[];
    readonly target: {
      readonly type: string;
      readonly collection: string;
      readonly id: string;
    };
  },
  before: JsonObject,
  call: { readonly written: JsonObject; readonly body: JsonObject },
) => {
  const { written, body } = call;
  const sent = Object.keys(body).filter(
    (member) => member !== plan.body?.identity,
  );
  const derived = Object.keys(written).filter(
    (field) =>
      !Object.hasOwn(before, field) ||
      !same(written[field], ownMember(before, field)),
  );
  const changed = {
    fields: [...new Set([...sent, ...derived])],
    accumulated: plan.rules.flatMap((rule) =>
      rule.rule === "increment" ? [rule.field] : [],
    ),
  };
  return {
    kind: "applied" as const,
    targets: at.targets,
    entity: at.target,
    fields: sent,
    changed,
  };
};

export const defaultsDisagree = (
  defaults: WriteBody["defaults"],
  calls: {
    readonly earlier: readonly UpdateCall[];
    readonly sent?: JsonObject;
    readonly after?: JsonObject;
  },
  rules: readonly FieldRule[],
): boolean => {
  const sources = new Map(
    rules.flatMap((rule) =>
      rule.rule === "reference" ? [[rule.field, rule.member] as const] : [],
    ),
  );
  const supplied = (sent: (member: string) => boolean, member: string) =>
    sent(member) || (sources.has(member) && sent(sources.get(member)!));
  return (defaults ?? []).some(
    ({ member, value }) =>
      calls.earlier.some((call) => {
        const stored = call.shown.get(member) ?? call.read.get(member);
        return (
          !supplied((name) => call.sentMembers.has(name), member) &&
          stored !== undefined &&
          !same(stored, observedValue(value))
        );
      }) ||
      (calls.sent !== undefined &&
        calls.after !== undefined &&
        !supplied((name) => Object.hasOwn(calls.sent!, name), member) &&
        Object.hasOwn(calls.after, member) &&
        !same(calls.after[member], value)),
  );
};

export const rememberCall = (
  retain: (bytes: number) => void,
  draft: {
    readonly plan: { readonly rules: readonly FieldRule[] };
    readonly updates: UpdateCall[];
    readonly steady: Set<string>;
    readonly unstamped: Set<string>;
  },
  call: {
    readonly before: JsonObject;
    readonly after: JsonObject;
    readonly sent: JsonObject;
    readonly kept: readonly string[];
    readonly read?: JsonObject | undefined;
  },
  sameSecond: readonly string[],
): void => {
  const unstamped = new Set(sameSecond);
  for (const field of unstamped) draft.unstamped.add(field);
  const kept = call.kept.filter((field) => !unstamped.has(field));
  const shown = new Map(
    Object.entries(call.after).map(([field, value]) => [
      field,
      observedValue(value),
    ]),
  );
  for (const field of unstamped) shown.delete(field);
  const read = new Map(
    Object.entries(call.read ?? {})
      .filter(([field]) => !Object.hasOwn(call.after, field))
      .map(([field, value]) => [field, observedValue(value)]),
  );
  const facts = {
    shown,
    read,
    sent: scalars(call.sent),
    sentMembers: new Set(Object.keys(call.sent)),
    kept,
    startedBoolean: new Set(
      Object.entries(call.before).flatMap(([field, value]) =>
        typeof value === "boolean" ? [field] : [],
      ),
    ),
  };
  retain(
    64 +
      jsonTextCodeUnits([
        ...facts.shown,
        ...facts.read,
        ...facts.sent,
        [...facts.sentMembers],
        kept,
        [...facts.startedBoolean],
      ]) *
        2,
  );
  draft.updates.push(facts);
  for (const field of steadyFields(draft.plan.rules, call.before, call.after))
    draft.steady.add(field);
};

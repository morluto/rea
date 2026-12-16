import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import { listSteps, recordOfField } from "./appTaskDraftSteps.js";
import { isXmlElement, resolvePointer } from "./viewPointer.js";
import { spellCondition } from "./viewSelector.js";

type Suggestion = DesktopTaskCheckInput;

const MAX_COUNTS = 2;
const MAX_COUNT_GUARDS = 1;

const KIND_KEY = /^(?:[^:]*:)?(?:type|kind|shape)$/iu;

export interface CountContext {
  readonly file: string;
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly whole: (view: JsonValue | null, list: string) => boolean;
  readonly noisy: (pointer: string) => boolean;
  readonly covered: (pointer: string) => boolean;
  readonly coveredRun: (pointer: string, view: JsonValue | null) => boolean;
}

interface Counted {
  readonly list: string;
  readonly tag: string;
  readonly kind?: { readonly key: string; readonly value: string };
}

const listOf = (pointer: string): string | undefined =>
  /^(?<list>.+\/children)\/[^/]+$/u.exec(pointer)?.groups?.list;

const memberCount = (view: JsonValue | null, { list, tag, kind }: Counted) => {
  const items = resolvePointer(view, list, "xml");
  return Array.isArray(items)
    ? items.filter(
        (item) =>
          isXmlElement(item) &&
          item.name === tag &&
          (kind === undefined || item.attributes[kind.key] === kind.value),
      ).length
    : 0;
};

const eachOwn = (items: JsonValue, tag: string, key: string) => {
  const values = (Array.isArray(items) ? items : []).flatMap((item) =>
    isXmlElement(item) && item.name === tag ? [item.attributes[key]] : [],
  );
  return values.length > 1 && new Set(values).size === values.length;
};

const kindOf = (member: JsonValue, items: JsonValue, before?: JsonValue) => {
  if (!isXmlElement(member)) return undefined;
  const key = Object.keys(member.attributes).find((name) =>
    KIND_KEY.test(name),
  );
  const value = key === undefined ? undefined : member.attributes[key];
  return key === undefined ||
    typeof value !== "string" ||
    value.includes("][") ||
    eachOwn(items, member.name, key) ||
    (before !== undefined &&
      (!isXmlElement(before) || before.attributes[key] !== value))
    ? undefined
    : { key, value };
};

const keyOf = ({ list, tag, kind }: Counted) =>
  JSON.stringify([list, tag, kind?.key, kind?.value]);

const mixed = ({ ends }: CountContext, list: string) =>
  [ends.baseline, ends.final].some((view) => {
    const owner = resolvePointer(
      view,
      list.slice(0, -"/children".length),
      "xml",
    );
    return (
      isXmlElement(owner) &&
      owner.children.some(
        (child) => typeof child === "string" && child.trim() !== "",
      )
    );
  });

const matchingOf = ({ tag, kind }: Counted) =>
  `[name=${tag}]${kind === undefined ? "" : spellCondition({ prefix: "@", ...kind })}`;

const countAt = (
  context: CountContext,
  counted: Counted,
  equals: number,
): Suggestion | undefined => {
  const { ends, file } = context;
  if (
    !context.whole(ends.baseline, counted.list) ||
    !context.whole(ends.final, counted.list) ||
    mixed(context, counted.list)
  )
    return undefined;
  return {
    kind: "member_count",
    file,
    pointer: counted.list,
    matching: matchingOf(counted),
    equals,
  };
};

const depth = ({ list }: Counted) => list.split("/").length;

type EditedCount = Counted & { readonly seed: number; readonly end: number };

const editedList = (
  { ends }: CountContext,
  pointer: string,
): EditedCount | undefined => {
  const steps = listSteps(pointer, true);
  for (const [index, step] of steps.entries()) {
    const { list } = step;
    const at = `${list}/${step.member}`;
    const member = resolvePointer(ends.final, at, "xml");
    const local = isXmlElement(member)
      ? (member.name.split(":").at(-1) ?? member.name)
      : "";
    if (/^(?:itext|tspan|span)$/iu.test(local)) continue;
    if (
      !isXmlElement(member) ||
      recordOfField(ends.final, step, steps.slice(index + 1)) !== undefined
    )
      continue;
    const kind = kindOf(
      member,
      resolvePointer(ends.final, list, "xml") ?? null,
      resolvePointer(ends.baseline, at, "xml") ?? null,
    );
    const counted = { list, tag: member.name, ...(kind && { kind }) };
    const seed = memberCount(ends.baseline, counted);
    if (seed <= 1) continue;
    const end = memberCount(ends.final, counted);
    if (end > 1) return { ...counted, seed, end };
  }
  return undefined;
};

export const draftCounts = (
  context: CountContext,
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
): { readonly checks: Suggestion[]; readonly guards: Suggestion[] } => {
  const { ends } = context;
  const changed = new Map<string, Counted>();
  const note = (pointer: string, view: JsonValue | null) => {
    const list = listOf(pointer);
    const value = resolvePointer(view, pointer, "xml");
    if (
      list === undefined ||
      !isXmlElement(value) ||
      context.noisy(pointer) ||
      context.coveredRun(pointer, view) ||
      context.covered(list.slice(0, -"/children".length))
    )
      return;
    const kind = kindOf(value, resolvePointer(view, list, "xml") ?? null);
    const counted = { list, tag: value.name, ...(kind && { kind }) };
    changed.set(keyOf(counted), counted);
  };
  for (const pointer of change.added) note(pointer, ends.final);
  for (const pointer of change.removed) note(pointer, ends.baseline);
  const checks = [...changed.values()]
    .toSorted((left, right) => depth(left) - depth(right))
    .flatMap((counted) => {
      const seed = memberCount(ends.baseline, counted);
      const end = memberCount(ends.final, counted);
      return seed !== end && Math.max(seed, end) > 1
        ? (countAt(context, counted, end) ?? [])
        : [];
    })
    // generation-cap: suggested count checks
    .slice(0, MAX_COUNTS);
  const edited = new Map<string, EditedCount>();
  for (const pointer of change.changed) {
    const counted = context.noisy(pointer)
      ? undefined
      : editedList(context, pointer);
    if (
      counted !== undefined &&
      !context.covered(counted.list.slice(0, -"/children".length)) &&
      ![...changed.values()].some(
        ({ list, tag }) => list === counted.list && tag === counted.tag,
      )
    )
      edited.set(keyOf(counted), counted);
  }
  const guards = [...edited.values()]
    .toSorted((left, right) => depth(left) - depth(right))
    .filter(({ seed, end }) => seed === end)
    .flatMap((counted) => countAt(context, counted, counted.seed) ?? [])
    // generation-cap: suggested count guards
    .slice(0, MAX_COUNT_GUARDS);
  return { checks, guards };
};

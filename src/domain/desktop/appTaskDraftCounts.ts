import { groupByNonNullKey } from "../appendToMapList.js";
import { boundedList } from "../boundedList.js";
import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import { listSteps, recordOfField } from "./appTaskDraftSteps.js";
import { isXmlElement, resolvePointer } from "./viewPointer.js";
import { xmlCountKind } from "./attributeRank.js";
import { spellCondition } from "./viewSelector.js";

type Suggestion = DesktopTaskCheckInput;

const MAX_COUNTS = 2;
const MAX_COUNT_GUARDS = 1;

export const withMemberCounts = (
  details: readonly Suggestion[],
  counts: readonly Suggestion[],
  limit: number,
): Suggestion[] => {
  const checks = [...details, ...counts];
  if (checks.length <= limit) return checks;
  const isTotal = (check: Suggestion) =>
    check.kind === "member_count" && check.equals !== undefined;
  const totals = checks.filter(isTotal);
  const others = checks.filter((check) => !isTotal(check));
  return [
    ...boundedList(others, limit - totals.length).items,
    ...boundedList(totals, limit).items,
  ];
};

export const changedMemberCounts = <
  T extends {
    readonly list: string;
    readonly tag?: string;
    readonly kind?: unknown;
  },
>(
  candidates: Iterable<T>,
  unfiltered: (item: T) => T,
  check: (item: T) => { check: Suggestion; delta: number } | undefined,
): Suggestion[] => {
  const ordered = [...candidates].toSorted(
    (left, right) => depth(left) - depth(right),
  );
  const groups = groupByNonNullKey(ordered, ({ list, tag }) =>
    JSON.stringify([list, tag]),
  );
  const eligible: {
    needsTotal: boolean;
    matching: Suggestion[];
    total: Suggestion | undefined;
  }[] = [];
  for (const group of groups.values()) {
    const matching: Suggestion[] = [];
    let delta = 0;
    for (const item of group) {
      if (item.kind === undefined) continue;
      const specific = check(item);
      if (specific === undefined) continue;
      matching.push(specific.check);
      delta += specific.delta;
      if (matching.length + eligible.length > MAX_COUNTS) break;
    }
    const total = check(unfiltered(group[0]!));
    if (total === undefined && matching.length === 0) continue;
    eligible.push({
      needsTotal:
        delta !== total?.delta || group.some((item) => item.kind === undefined),
      matching,
      total: total?.check,
    });
    if (eligible.length === MAX_COUNTS) break;
  }
  const checks: Suggestion[] = [];
  for (const [index, { needsTotal, matching, total }] of eligible.entries()) {
    const reserved = eligible.length - index - 1;
    const limit = MAX_COUNTS - reserved;
    if (
      total !== undefined &&
      (needsTotal || checks.length + matching.length > limit)
    )
      checks.push(total);
    checks.push(...boundedList(matching, limit - checks.length).items);
  }
  return checks;
};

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

interface ViewCounts {
  readonly view: JsonValue | null;
  readonly lists: Map<string, JsonValue[]>;
  readonly members: Map<string, number>;
  readonly columns: Map<string, { unique: boolean; partial: boolean }>;
}

interface CountCache {
  readonly views: Map<JsonValue | null, ViewCounts>;
}

const newCountCache = (): CountCache => ({ views: new Map() });

const countsFor = (cache: CountCache, view: JsonValue | null): ViewCounts => {
  let counts = cache.views.get(view);
  if (counts === undefined) {
    counts = {
      view,
      lists: new Map(),
      members: new Map(),
      columns: new Map(),
    };
    cache.views.set(view, counts);
  }
  return counts;
};

const listAt = (counts: ViewCounts, list: string): JsonValue[] => {
  let items = counts.lists.get(list);
  if (items === undefined) {
    const found = resolvePointer(counts.view, list, "xml");
    items = Array.isArray(found) ? found : [];
    counts.lists.set(list, items);
  }
  return items;
};

const memberCount = (counts: ViewCounts, { list, tag, kind }: Counted) => {
  const key = keyOf({ list, tag, ...(kind && { kind }) });
  const cached = counts.members.get(key);
  if (cached !== undefined) return cached;
  const count = listAt(counts, list).filter(
    (item) =>
      isXmlElement(item) &&
      item.name === tag &&
      (kind === undefined || item.attributes[kind.key] === kind.value),
  ).length;
  counts.members.set(key, count);
  return count;
};

const kindColumn = (
  counts: ViewCounts,
  list: string,
  tag: string,
  key: string,
) => {
  const id = `${list}\u0000${tag}\u0000${key}`;
  const cached = counts.columns.get(id);
  if (cached !== undefined) return cached;
  const values = listAt(counts, list).flatMap((item) =>
    isXmlElement(item) && item.name === tag ? [item.attributes[key]] : [],
  );
  const distinct = new Set(values);
  const column = {
    unique: values.length > 1 && distinct.size === values.length,
    partial: distinct.has(undefined),
  };
  counts.columns.set(id, column);
  return column;
};

const kindOf = (
  counts: ViewCounts,
  list: string,
  member: JsonValue,
  before?: JsonValue,
) => {
  if (!isXmlElement(member)) return undefined;
  const kind = xmlCountKind(member.attributes);
  if (!kind || kindColumn(counts, list, member.name, kind.key).unique)
    return undefined;
  if (
    before !== undefined &&
    (!isXmlElement(before) || before.attributes[kind.key] !== kind.value)
  )
    return undefined;
  return kind;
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

const depth = ({ list }: { readonly list: string }) => list.split("/").length;

type EditedCount = Counted & { readonly seed: number; readonly end: number };

const editedList = (
  { ends }: CountContext,
  cache: CountCache,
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
      countsFor(cache, ends.final),
      list,
      member,
      resolvePointer(ends.baseline, at, "xml") ?? null,
    );
    const counted = { list, tag: member.name, ...(kind && { kind }) };
    const seed = memberCount(countsFor(cache, ends.baseline), counted);
    if (seed <= 1) continue;
    const end = memberCount(countsFor(cache, ends.final), counted);
    if (end > 1) return { ...counted, seed, end };
  }
  return undefined;
};

export const draftCounts = (
  context: CountContext,
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  extraKinds?: Pick<DesktopStateDifference, "added" | "removed">,
): { readonly checks: Suggestion[]; readonly guards: Suggestion[] } => {
  const { ends } = context;
  const cache = newCountCache();
  const changed = new Map<string, Counted>();
  const candidate = (pointer: string, view: JsonValue | null) => {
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
    const kind = kindOf(countsFor(cache, view), list, value);
    return { list, tag: value.name, ...(kind && { kind }) };
  };
  const note = (pointer: string, view: JsonValue | null) => {
    const counted = candidate(pointer, view);
    if (!counted) return;
    changed.set(keyOf(counted), counted);
    const { list, tag, kind } = counted;
    if (kind && kindColumn(countsFor(cache, view), list, tag, kind.key).partial)
      changed.set(keyOf({ list, tag }), { list, tag });
  };
  for (const pointer of change.added) note(pointer, ends.final);
  for (const pointer of change.removed) note(pointer, ends.baseline);
  const measure = (counted: Counted) => {
    const seed = memberCount(countsFor(cache, ends.baseline), counted);
    const end = memberCount(countsFor(cache, ends.final), counted);
    if (seed === end || Math.max(seed, end) <= 1) return undefined;
    const check = countAt(context, counted, end);
    return check && { check, delta: end - seed };
  };
  const checks = changedMemberCounts(
    changed.values(),
    ({ list, tag }) => ({ list, tag }),
    measure,
  );
  const changedTags = new Set(
    [...changed.values()].map(({ list, tag }) => `${list}\u0000${tag}`),
  );
  const supplement = (pointers: readonly string[], view: JsonValue | null) => {
    for (const pointer of pointers) {
      if (checks.length === MAX_COUNTS) break;
      const counted = candidate(pointer, view);
      if (!counted?.kind || changed.has(keyOf(counted))) continue;
      changed.set(keyOf(counted), counted);
      const result = measure(counted);
      if (result) checks.push(result.check);
    }
  };
  if (extraKinds) {
    supplement(extraKinds.added, ends.final);
    supplement(extraKinds.removed, ends.baseline);
  }
  const edited = new Map<string, EditedCount>();
  for (const pointer of change.changed) {
    const counted = context.noisy(pointer)
      ? undefined
      : editedList(context, cache, pointer);
    if (
      counted !== undefined &&
      !context.covered(counted.list.slice(0, -"/children".length)) &&
      !changedTags.has(`${counted.list}\u0000${counted.tag}`)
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

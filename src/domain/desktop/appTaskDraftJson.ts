import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import {
  escapeJsonPointerToken,
  jsonPointerTokens,
  unescapeJsonPointerToken,
} from "../jsonPointer.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import { incrementCount } from "../valueCounts.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import { changedMemberCounts } from "./appTaskDraftCounts.js";
import type { FileNote } from "./appTaskDraftFileNotes.js";
import {
  MAX_GUARDS,
  MAX_GUARDS_PER_CHECK,
  MAX_SIBLINGS_READ,
} from "./appTaskDraftGuards.js";
import { isStamp } from "./appTaskDraftNoise.js";
import { valueEqualsCheck } from "./appTaskDraftScalars.js";
import { jsonCountKind } from "./jsonRecordPairing.js";
import { pairMembers } from "./memberPairing.js";
import type {
  DesktopStateDifference,
  GeneratedRecordIds,
} from "./stateChanges.js";
import {
  locatePointer as locateView,
  resolvePointer as resolveView,
} from "./viewPointer.js";

const locatePointer = (view: JsonValue | null, pointer: string) =>
  locateView(view, pointer, "json");
const resolvePointer = (view: JsonValue | null, pointer: string) =>
  resolveView(view, pointer, "json");
import { selectorOf, spellCondition } from "./viewSelector.js";
import { isRecord } from "../../kernel/isRecord.js";

type Suggestion = DesktopTaskCheckInput;

type Ends = {
  readonly baseline: JsonValue | null;
  readonly final: JsonValue | null;
};

export const generatedValue = (
  generated: GeneratedRecordIds,
  view: JsonValue,
  format: string | null,
) => {
  const generatedIn = (value: JsonValue): "reference" | "id" | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    const list = Array.isArray(value);
    let hasId = generated.fields.has(value);
    for (const item of list ? value : Object.values(value)) {
      if (list && typeof item === "string" && generated.values.has(item))
        return "reference";
      const nested = generatedIn(item);
      if (nested === "reference") return nested;
      if (nested === "id") hasId = true;
    }
    return hasId ? "id" : undefined;
  };
  return (pointer: string, value: JsonValue | undefined) => {
    if (value === undefined || generated.values.size === 0) return undefined;
    if (typeof value !== "string") return generatedIn(value);
    if (!generated.values.has(value)) return undefined;
    const at = pointer.lastIndexOf("/");
    const owner = resolveView(view, pointer.slice(0, at), format);
    if (Array.isArray(owner)) return "reference";
    return isRecord(owner) &&
      generated.fields.get(owner) ===
        unescapeJsonPointerToken(pointer.slice(at + 1))
      ? "id"
      : undefined;
  };
};

const MAX_LISTED = 5;

const ownNameRecord = (pointer: string): string | undefined => {
  const spelled = pointer.split("/");
  const segments = spelled.map(unescapeJsonPointerToken);
  const at = segments.findIndex((segment, index) => {
    const conditions = selectorOf(segment) ?? [];
    const rest = segments.slice(index + 1).join("/");
    return (
      conditions.some(({ prefix }) => prefix === ">") &&
      conditions.some(({ prefix, key }) => prefix !== "@" && key === rest)
    );
  });
  return at === -1 ? undefined : spelled.slice(0, at + 1).join("/");
};

export const ownNamesUnreadOtherwise = (
  checks: readonly Suggestion[],
): Suggestion[] => {
  const records = checks.map((check) =>
    "pointer" in check ? ownNameRecord(check.pointer) : undefined,
  );
  const read = new Set<string>();
  const reads = (pointer: string) => {
    for (const prefix of slashPrefixes(pointer)) read.add(prefix);
  };
  const kept = checks.filter((check, index) => {
    if (records[index] !== undefined) return false;
    if ("pointer" in check) reads(check.pointer);
    return true;
  });
  checks.forEach((check, index) => {
    const record = records[index];
    if (record === undefined || read.has(record) || !("pointer" in check))
      return;
    reads(check.pointer);
    kept.push(check);
  });
  return kept;
};

interface Counted {
  readonly list: string;
  readonly kind?: { readonly key: string; readonly value: string };
}

const kindOf = (member: JsonValue | undefined, items: readonly JsonValue[]) => {
  const kind = jsonCountKind(member);
  return kind &&
    items.every((item) => isRecord(item) && typeof item[kind.key] === "string")
    ? kind
    : undefined;
};

const kindCounts = () => {
  const lists = new WeakMap<
    readonly JsonValue[],
    Map<string, Map<string | undefined, number>>
  >();
  return (items: readonly JsonValue[], key: string) => {
    let fields = lists.get(items);
    if (!fields) {
      fields = new Map();
      lists.set(items, fields);
    }
    let counts = fields.get(key);
    if (!counts) {
      counts = new Map();
      for (const item of items) {
        const value = isRecord(item) ? item[key] : undefined;
        incrementCount(counts, typeof value === "string" ? value : undefined);
      }
      fields.set(key, counts);
    }
    return counts;
  };
};

const countOf = (
  file: string,
  { list, kind }: Counted,
  equals: number,
): Suggestion => ({
  kind: "member_count",
  file,
  pointer: list,
  ...(kind === undefined
    ? {}
    : { matching: spellCondition({ prefix: "", ...kind }) }),
  equals,
});

const namedArrays = (ends: Ends, list: string) => {
  const seed = locatePointer(ends.baseline, list);
  const end = locatePointer(ends.final, list);
  if (
    seed.byPosition.length ||
    end.byPosition.length ||
    end.kind !== "value" ||
    !Array.isArray(end.value)
  )
    return undefined;
  return {
    seed:
      seed.kind === "value" && Array.isArray(seed.value)
        ? seed.value
        : undefined,
    end: end.value,
  };
};

export const jsonRemovals = (
  file: string,
  ends: Ends,
  change: {
    readonly removed: readonly string[];
    readonly forCounts: Pick<DesktopStateDifference, "removed">;
  },
  canCount: (list: string) => boolean = () => true,
) => {
  const cleared = new Set<string>();
  const parent = (pointer: string) =>
    pointer.slice(0, pointer.lastIndexOf("/"));
  for (const pointer of change.forCounts.removed) {
    const list = parent(pointer);
    if (cleared.has(list)) continue;
    const arrays = namedArrays(ends, list);
    if (arrays?.seed?.length && arrays.end.length === 0 && canCount(list))
      cleared.add(list);
  }
  return {
    checks: [...cleared].map((list) => countOf(file, { list }, 0)),
    remaining: change.removed.filter(
      (pointer) => !cleared.has(parent(pointer)),
    ),
  };
};

export const jsonCounts = (
  file: string,
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  ends: Ends,
  canCount: (list: string) => boolean = () => true,
): { readonly checks: Suggestion[]; readonly guards: Suggestion[] } => {
  const lists = new Map<string, Counted>();
  const byList = new Map<string, ReturnType<typeof namedArrays>>();
  const counts = kindCounts();
  const memberCount = (items: readonly JsonValue[], kind?: Counted["kind"]) =>
    kind === undefined
      ? items.length
      : (counts(items, kind.key).get(kind.value) ?? 0);
  const note = (pointer: string, removed: boolean) => {
    const list = pointer.replace(/\/[^/]+$/u, "");
    if (list === pointer) return;
    if (!byList.has(list)) {
      const arrays = namedArrays(ends, list);
      byList.set(
        list,
        arrays?.end.length && canCount(list) ? arrays : undefined,
      );
    }
    const arrays = byList.get(list);
    if (arrays === undefined) return;
    const items = removed ? arrays.seed : arrays.end;
    if (items === undefined) return;
    const candidate = jsonCountKind(
      resolvePointer(removed ? ends.baseline : ends.final, pointer),
    );
    const kind =
      candidate && !counts(items, candidate.key).has(undefined)
        ? candidate
        : undefined;
    const counted = { list, ...(kind && { kind }) };
    lists.set(JSON.stringify(counted), counted);
  };
  for (const pointer of change.added) note(pointer, false);
  for (const pointer of change.removed) note(pointer, true);
  const checks = changedMemberCounts(
    lists.values(),
    ({ list }) => ({ list }),
    (counted) => {
      const arrays = byList.get(counted.list)!;
      const seed = memberCount(arrays.seed ?? [], counted.kind);
      const end = memberCount(arrays.end, counted.kind);
      return seed !== end &&
        Math.max(arrays.seed?.length ?? 0, arrays.end.length) > 1
        ? { check: countOf(file, counted, end), delta: end - seed }
        : undefined;
    },
  );
  const tried = new Set<string>();
  for (const pointer of change.changed) {
    const segments = pointer.split("/");
    for (let index = segments.length - 1; index > 0; index -= 1) {
      const list = segments.slice(0, index).join("/");
      const counted = { list };
      if (tried.has(list)) continue;
      tried.add(list);
      if (lists.has(JSON.stringify(counted))) continue;
      const arrays = namedArrays(ends, list);
      if (arrays?.seed === undefined) continue;
      const seed = memberCount(arrays.seed);
      if (seed > 1 && seed === memberCount(arrays.end))
        return { checks, guards: [countOf(file, counted, seed)] };
    }
  }
  return { checks, guards: [] };
};

interface AddedRecord {
  readonly list: string;
  readonly member: string;
  readonly field: string;
  readonly item: JsonValue;
  readonly items: readonly JsonValue[];
  readonly like: (item: JsonValue) => boolean;
}

const addedRecordOf = (
  ends: Ends,
  added: ReadonlySet<string>,
  pointer: string,
): AddedRecord | undefined => {
  const segments = pointer.split("/");
  for (let index = segments.length - 1; index >= 1; index -= 1) {
    const list = segments.slice(0, index).join("/");
    const items = resolvePointer(ends.final, list);
    const member = segments[index] ?? "";
    const record = resolvePointer(ends.final, `${list}/${member}`);
    if (!Array.isArray(items) || !isRecord(record)) continue;
    if (!added.has(`${list}/${member}`)) return undefined;
    const kind = kindOf(record, items);
    const like = (item: JsonValue) =>
      item !== record &&
      isRecord(item) &&
      (kind === undefined || item[kind.key] === kind.value);
    return {
      list,
      member,
      field: `/${segments.slice(index + 1).join("/")}`,
      item: record,
      items,
      like,
    };
  }
  return undefined;
};

export const isLikeDefault = (
  ends: Ends,
  added: ReadonlySet<string>,
  pointer: string,
  value: JsonValue,
): boolean => {
  const record = addedRecordOf(ends, added, pointer);
  if (record === undefined || record.field === "/") return false;
  let found = false;
  for (const item of record.items) {
    if (!record.like(item)) continue;
    if (!equalJsonValues(resolvePointer(item, record.field), value))
      return false;
    found = true;
  }
  return found;
};

const variesInBaseline = (
  baseline: JsonValue,
  record: AddedRecord,
): boolean => {
  const older = resolvePointer(baseline, record.list);
  if (!Array.isArray(older)) return false;
  let first: string | undefined;
  for (const item of older) {
    if (!record.like(item)) continue;
    const value = JSON.stringify(resolvePointer(item, record.field) ?? null);
    if (first !== undefined && first !== value) return true;
    first = value;
  }
  return false;
};

const selectsBy = (member: string, field: string) => {
  const path = jsonPointerTokens(field).join("/");
  return (selectorOf(member) ?? []).some(
    ({ prefix, key }) => prefix !== "@" && key === path,
  );
};

const recordGuard = (
  file: string,
  ends: Ends,
  member: string,
  field: string,
): Suggestion | undefined => {
  const pointer = `${member}${field}`;
  const [before, after] = [ends.baseline, ends.final].map((view) =>
    locatePointer(view, pointer).byPosition.length === 0
      ? resolvePointer(view, pointer)
      : undefined,
  );
  return before !== undefined &&
    after !== undefined &&
    typeof before !== "object" &&
    equalJsonValues(after, before) &&
    !isStamp(before)
    ? valueEqualsCheck(file, pointer, before)
    : undefined;
};

export const recordGuards = (
  file: string,
  suggested: readonly Suggestion[],
  ends: Ends,
  added: ReadonlySet<string>,
): Suggestion[] => {
  const taken = new Set(
    suggested.flatMap((check) => ("pointer" in check ? [check.pointer] : [])),
  );
  const pairings = new Map<string, ReturnType<typeof pairMembers>>();
  const pairingOf = (list: string) => {
    const known = pairings.get(list);
    if (known !== undefined) return known;
    const [newer = [], older = []] = [ends.final, ends.baseline].map((view) => {
      const items = resolvePointer(view, list);
      return Array.isArray(items) ? items : [];
    });
    const pairing = pairMembers(newer, older, undefined, "json");
    pairings.set(list, pairing);
    return pairing;
  };
  const guards: Suggestion[] = [];
  for (const check of suggested) {
    if (guards.length >= MAX_GUARDS) break;
    const record =
      check.kind === "value_equals"
        ? addedRecordOf(ends, added, check.pointer)
        : undefined;
    if (
      record === undefined ||
      /^\d+$/u.test(record.member) ||
      record.field === "/" ||
      !variesInBaseline(ends.baseline, record)
    )
      continue;
    const pairing = pairingOf(record.list);
    const addedAt = record.items.indexOf(record.item);
    const siblings = record.items
      .flatMap((item, place) => (record.like(item) ? [place] : []))
      .toSorted(
        (left, right) =>
          Math.abs(left - addedAt) - Math.abs(right - addedAt) || left - right,
      )
      .flatMap((place) => {
        const key = pairing.newer.keys[place];
        const partner = pairing.newer.partners[place];
        return key === undefined ||
          /^\d+$/u.test(key) ||
          partner === undefined ||
          pairing.older.keys[partner] !== key ||
          selectsBy(key, record.field)
          ? []
          : [`${record.list}/${escapeJsonPointerToken(key)}`];
      })
      // generation-cap: siblings read while looking for a guard
      .slice(0, MAX_SIBLINGS_READ);
    let found = 0;
    for (const member of siblings) {
      if (found === MAX_GUARDS_PER_CHECK) break;
      const guard = recordGuard(file, ends, member, record.field);
      if (
        guard === undefined ||
        !("pointer" in guard) ||
        taken.has(guard.pointer)
      )
        continue;
      taken.add(guard.pointer);
      guards.push(guard);
      found += 1;
    }
  }
  // generation-cap: suggested guards
  return guards.slice(0, MAX_GUARDS);
};

export const decisive = (
  suggestions: readonly Suggestion[],
  ends: Ends,
): Suggestion[] =>
  suggestions.filter((check) =>
    check.kind === "value_equals"
      ? !equalJsonValues(
          resolvePointer(ends.baseline, check.pointer),
          check.value,
        )
      : check.kind !== "value_absent" ||
        locatePointer(ends.final, check.pointer).kind === "none",
  );

export const positionalNotes = (
  file: string,
  suggestions: readonly Suggestion[],
  view: JsonValue | null,
): FileNote[] => {
  const pointers = suggestions.flatMap((check) =>
    "pointer" in check &&
    locatePointer(view, check.pointer).byPosition.length > 0
      ? [check.pointer]
      : [],
  );
  return pointers.length === 0
    ? []
    : [
        {
          code: "by_position",
          file,
          message: `${String(pointers.length)} suggested check(s) of ~/${file} reach their value only by position, as nothing names the record they read: another save may order its array otherwise, so check the record by a value another way, such as a count.`,
          // sample-cap: example pointers; the note states the full count and the file's change lists every pointer
          pointers: pointers.slice(0, MAX_LISTED),
        },
      ];
};

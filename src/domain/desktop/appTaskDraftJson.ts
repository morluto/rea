import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import {
  escapeJsonPointerToken,
  jsonPointerTokens,
  unescapeJsonPointerToken,
} from "../jsonPointer.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import type { FileNote } from "./appTaskDraftFileNotes.js";
import {
  MAX_GUARDS,
  MAX_GUARDS_PER_CHECK,
  MAX_SIBLINGS_READ,
} from "./appTaskDraftGuards.js";
import { isStamp } from "./appTaskDraftNoise.js";
import { valueEqualsCheck } from "./appTaskDraftScalars.js";
import { KIND_FIELD } from "./jsonRecordPairing.js";
import { pairMembers } from "./memberPairing.js";
import {
  isObjectReset,
  type DesktopStateDifference,
  type GeneratedRecordIds,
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
  readonly objectResets?: readonly string[];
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

const MAX_COUNTS = 2;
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
  if (!isRecord(member)) return undefined;
  const key = Object.keys(member).find((field) => KIND_FIELD.test(field));
  const value = key === undefined ? undefined : member[key];
  return key === undefined ||
    typeof value !== "string" ||
    value.includes("][") ||
    !items.every((item) => isRecord(item) && typeof item[key] === "string")
    ? undefined
    : { key, value };
};

const memberCount = (items: readonly JsonValue[], kind?: Counted["kind"]) => {
  if (kind === undefined) return items.length;
  let count = 0;
  for (const item of items)
    if (isRecord(item) && item[kind.key] === kind.value) count++;
  return count;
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

const clearedObject = (ends: Ends, parent: string) => {
  if (parent === "") return false;
  const end = locatePointer(ends.final, parent);
  if (end.byPosition.length || end.kind !== "value" || !isRecord(end.value))
    return false;
  const seed = locatePointer(ends.baseline, parent);
  return (
    seed.byPosition.length === 0 &&
    seed.kind === "value" &&
    isObjectReset(seed.value, end.value)
  );
};

export const jsonRemovals: typeof arrayRemovals = (
  file,
  ends,
  removed,
  canCount,
) => {
  const arrays = arrayRemovals(file, ends, removed, canCount);
  if (!ends.objectResets?.length) return arrays;
  const cleared = new Set<string>();
  for (const parent of ends.objectResets) {
    if (!clearedObject(ends, parent) || canCount?.(parent) === false) continue;
    cleared.add(parent);
  }
  for (const parent of cleared)
    arrays.checks.push(valueEqualsCheck(file, parent, {}));
  return {
    checks: arrays.checks,
    remaining: arrays.remaining.filter(
      (pointer) => !cleared.has(pointer.slice(0, pointer.lastIndexOf("/"))),
    ),
  };
};

const arrayRemovals = (
  file: string,
  ends: Ends,
  removed: readonly string[],
  canCount: (list: string) => boolean = () => true,
) => {
  const cleared = new Set<string>();
  const remaining: string[] = [];
  for (const pointer of removed) {
    const list = pointer.slice(0, pointer.lastIndexOf("/"));
    if (cleared.has(list)) continue;
    const arrays = namedArrays(ends, list);
    if (arrays?.seed?.length && arrays.end.length === 0 && canCount(list))
      cleared.add(list);
    else remaining.push(pointer);
  }
  return {
    checks: [...cleared].map((list) => countOf(file, { list }, 0)),
    remaining,
  };
};

export const jsonCounts = (
  file: string,
  change: Pick<DesktopStateDifference, "added" | "changed" | "removed">,
  ends: Ends,
): { readonly checks: Suggestion[]; readonly guards: Suggestion[] } => {
  const lists = new Map<string, Counted & { seed: number; end: number }>();
  const note = (pointer: string, removed: boolean) => {
    const list = pointer.replace(/\/[^/]+$/u, "");
    if (list === pointer) return;
    const arrays = namedArrays(ends, list);
    if (arrays === undefined || arrays.end.length === 0) return;
    const items = removed ? arrays.seed : arrays.end;
    if (items === undefined) return;
    const kind = kindOf(
      resolvePointer(removed ? ends.baseline : ends.final, pointer),
      items,
    );
    const counted = { list, ...(kind && { kind }) };
    const key = JSON.stringify(counted);
    if (!lists.has(key))
      lists.set(key, {
        ...counted,
        seed: memberCount(arrays.seed ?? [], kind),
        end: memberCount(arrays.end, kind),
      });
  };
  for (const pointer of change.added) note(pointer, false);
  for (const pointer of change.removed) note(pointer, true);
  const depth = ({ list }: Counted) => list.split("/").length;
  const checks = [...lists.values()]
    .toSorted((left, right) => depth(left) - depth(right))
    .filter(({ seed, end }) => seed !== end && Math.max(seed, end) > 1)
    .map((counted) => countOf(file, counted, counted.end))
    // generation-cap: suggested count checks
    .slice(0, MAX_COUNTS);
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
): Suggestion[] => {
  const clears: Suggestion[] = [];
  const details: Suggestion[] = [];
  for (const check of suggestions) {
    if (check.kind === "value_equals") {
      const before = resolvePointer(ends.baseline, check.pointer);
      if (equalJsonValues(before, check.value)) continue;
      if (isObjectReset(before, check.value)) {
        clears.push(check);
        continue;
      }
    } else if (
      check.kind === "value_absent" &&
      locatePointer(ends.final, check.pointer).kind !== "none"
    )
      continue;
    details.push(check);
  }
  return clears.concat(details);
};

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

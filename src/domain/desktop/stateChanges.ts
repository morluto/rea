import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { countValues } from "../valueCounts.js";
import { xmlCountKind } from "./attributeRank.js";
import { jsonCountKind } from "./jsonRecordPairing.js";
import type { DesktopStateFormat } from "./stateFormats.js";
import { holdsTagOnly, pairMembers } from "./memberPairing.js";
import { isXmlElement, memberLookup } from "./viewPointer.js";
import { zipEntryFormatAt, zipLeavesOut } from "./zipView.js";
import { textViewLines } from "./desktopTextSyntax.js";
import { isRecord, ownField } from "../../kernel/isRecord.js";

const MAX_LISTED = 100;

export interface DesktopStateDifference {
  readonly kind: "lines" | "values" | "keys" | "rows" | "content";
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly added_count: number;
  readonly removed_count: number;
  readonly changed_count: number;
  readonly complete: boolean;
}

const MAX_LISTED_POINTER = 4096;

interface Found {
  readonly listed: string[];
  count: number;
}

interface PointerPath {
  text: string;
  length: number;
}

const found = (): Found => ({ listed: [], count: 0 });

const countListed = (into: Found, value: string, count = 1): void => {
  into.count += count;
  for (let i = 0; i < count && into.listed.length < MAX_LISTED; i += 1)
    into.listed.push(value);
};

const note = (into: Found, path: PointerPath): void => {
  into.count += 1;
  if (into.listed.length < MAX_LISTED && path.length <= MAX_LISTED_POINTER)
    into.listed.push(path.text);
};

const ownEntry = (value: JsonValue): string => {
  if (Array.isArray(value)) return "[]";
  return isRecord(value) ? "{}" : JSON.stringify(value);
};

export interface GeneratedRecordIds {
  readonly fields: WeakMap<object, string>;
  readonly values: Set<string>;
}

interface WalkOptions {
  readonly generated?: GeneratedRecordIds | undefined;
  readonly keyed?: boolean;
  readonly outermost?: boolean;
  readonly unlisted?: { added: CountSamples; removed: CountSamples };
  readonly format?: (
    pointer: string,
    older: boolean,
  ) => string | null | undefined;
}

interface Noting extends WalkOptions {
  readonly missing: Found;
  readonly changed?: Found;
  readonly older?: boolean;
  readonly memo: PairingMemo;
}

type Paired = ReturnType<typeof pairMembers>;

interface PairingMemo {
  readonly pairs: WeakMap<
    readonly JsonValue[],
    WeakMap<readonly JsonValue[], Map<string, Paired>>
  >;
  readonly lists: Map<string, string>;
}

const pairedMembers = (
  memo: PairingMemo,
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
  at: {
    readonly list: string;
    readonly format: string | null | undefined;
  },
): Paired => {
  let byOlder = memo.pairs.get(newer);
  if (byOlder === undefined) {
    byOlder = new WeakMap();
    memo.pairs.set(newer, byOlder);
  }
  let byKey = byOlder.get(older);
  if (byKey === undefined) {
    byKey = new Map();
    byOlder.set(older, byKey);
  }
  let placeKey = memo.lists.get(at.list);
  if (placeKey === undefined) {
    const place = holdsTagOnly(at.list);
    placeKey = JSON.stringify([place.root, place.owner]);
    memo.lists.set(at.list, placeKey);
  }
  const key = `${String(at.format)}\u0000${placeKey}`;
  let paired = byKey.get(key);
  if (paired === undefined) {
    paired = pairMembers(newer, older, holdsTagOnly(at.list), at.format);
    byKey.set(key, paired);
  }
  return paired;
};

const keyedMembers = (
  from: readonly JsonValue[],
  other: JsonValue | undefined,
  at: {
    readonly generated: GeneratedRecordIds | undefined;
    readonly older: boolean;
    readonly list: string;
    readonly format: string | null | undefined;
    readonly otherFormat: string | null | undefined;
  },
  memo: PairingMemo,
) => {
  const others = Array.isArray(other) ? other : [];
  if (
    Array.isArray(other) &&
    at.format !== at.otherFormat &&
    at.format != null &&
    at.otherFormat != null
  )
    return from.map((_item, index) => ({
      key: String(index),
      counterpart: others[index],
    }));
  const pairing = pairedMembers(
    memo,
    at.older ? others : from,
    at.older ? from : others,
    at,
  );
  const side = at.older ? pairing.older : pairing.newer;
  if (
    !at.older &&
    at.format === "json" &&
    at.generated &&
    pairing.generatedIds?.selectors.size
  ) {
    const { field, selectors } = pairing.generatedIds;
    for (const [index, key] of side.keys.entries()) {
      if (!selectors.has(key)) continue;
      const record = from[index];
      if (!isRecord(record) || typeof record[field] !== "string") continue;
      at.generated.fields.set(record, field);
      at.generated.values.add(record[field]);
    }
  }
  if (!Array.isArray(other)) {
    const lookup = memberLookup(other, [], at.otherFormat);
    return side.keys.map((key, index) => ({
      key,
      counterpart: side.partners[index] === undefined ? lookup(key) : undefined,
    }));
  }
  return side.keys.map((key, index) => {
    const partner = side.partners[index];
    return {
      key,
      counterpart: partner === undefined ? undefined : others[partner],
    };
  });
};

type CountSamples = ReturnType<typeof countSamples>;

const countPriority = ["list", "nested", "kind", "xmlKind"] as const;
type CountSample = (typeof countPriority)[number];

const countSamples = () => {
  const samples: Record<CountSample, string[]> = {
    list: [],
    nested: [],
    kind: [],
    xmlKind: [],
  };
  let size = 0;
  const lowestPriority = () =>
    countPriority.findLast((key) => samples[key].length > 0)!;
  return {
    full: (sample: CountSample) =>
      size === MAX_LISTED &&
      countPriority.indexOf(sample) >= countPriority.indexOf(lowestPriority()),
    add: (pointer: string, sample: CountSample) => {
      if (size === MAX_LISTED) samples[lowestPriority()].pop();
      else size += 1;
      samples[sample].push(pointer);
    },
    paths: () => [...samples.list, ...samples.nested, ...samples.kind],
    xmlKinds: samples.xmlKind,
  };
};

const sampleKind = (kind: { key: string; value: string } | undefined) =>
  kind ? `${kind.key}\u0000${kind.value}` : "";

const sampleAddedArrays = (
  added: CountSamples,
  list: string,
  value: JsonValue,
  source: "list" | "nested" = "list",
): void => {
  if (list.length >= MAX_LISTED_POINTER || added.full(source)) return;
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      if (added.full("nested")) break;
      const child = value[key]!;
      if (child !== null && typeof child === "object")
        sampleAddedArrays(
          added,
          `${list}/${escapeJsonPointerToken(key)}`,
          child,
          "nested",
        );
    }
    return;
  }
  if (!Array.isArray(value) || value.length < 2) return;
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    const sample = seen.size > 0 ? "kind" : source;
    if (added.full(sample)) break;
    const group = sampleKind(jsonCountKind(item));
    if (seen.has(group)) continue;
    const pointer = `${list}/${String(index)}`;
    if (pointer.length > MAX_LISTED_POINTER) break;
    seen.add(group);
    added.add(pointer, sample);
  }
};

const walk = (
  from: JsonValue,
  other: JsonValue | undefined,
  path: PointerPath,
  into: Noting,
): void => {
  if (other === undefined) {
    note(into.missing, path);
    if (into.outermost === true) return;
  } else if (into.changed !== undefined && ownEntry(from) !== ownEntry(other))
    note(into.changed, path);
  const parent = path.text;
  const parentLength = path.length;
  const visit = (key: string, item: JsonValue, counterpart?: JsonValue) => {
    if (item === counterpart) return;
    const segment = escapeJsonPointerToken(key);
    path.text = `${parent}/${segment}`;
    path.length = parentLength + segment.length + 1;
    if (
      counterpart === undefined &&
      into.unlisted &&
      !into.older &&
      !Array.isArray(from) &&
      item !== null &&
      typeof item === "object" &&
      into.format?.(path.text, false) === "json"
    )
      sampleAddedArrays(into.unlisted.added, path.text, item);
    walk(item, counterpart, path, into);
  };
  if (Array.isArray(from) && into.keyed === true) {
    const list = parent;
    const format = into.format?.(list, into.older === true);
    const members = keyedMembers(
      from,
      other,
      {
        generated: into.generated,
        older: into.older === true,
        list,
        format,
        otherFormat: into.format?.(list, into.older !== true),
      },
      into.memo,
    );
    const unlisted = into.older ? into.unlisted?.removed : into.unlisted?.added;
    let seen: Map<string, Set<string>> | undefined;
    const sampleForCounts = (item: JsonValue, key: string) => {
      if (!unlisted) return;
      const element = format === "xml" && isXmlElement(item) ? item : undefined;
      const tag = element?.name ?? "";
      const kinds = seen?.get(tag);
      const sample =
        kinds === undefined ? "list" : element ? "xmlKind" : "kind";
      if (unlisted.full(sample)) return;
      const kind = sampleKind(
        element
          ? xmlCountKind(element.attributes)
          : format === "json"
            ? jsonCountKind(item)
            : undefined,
      );
      if (kinds?.has(kind)) return;
      const pointer = `${list}/${escapeJsonPointerToken(key)}`;
      if (pointer.length > MAX_LISTED_POINTER) return;
      if (kinds) kinds.add(kind);
      else (seen ??= new Map()).set(tag, new Set([kind]));
      if (into.missing.listed.length < MAX_LISTED) return;
      if (sample !== "xmlKind" || kind) unlisted.add(pointer, sample);
    };
    from.forEach((item, index) => {
      const member = members[index];
      if (member === undefined) return;
      if (member.counterpart === undefined) sampleForCounts(item, member.key);
      visit(member.key, item, member.counterpart);
    });
  } else if (Array.isArray(from) || isRecord(from)) {
    const lookup = memberLookup(
      other,
      Array.isArray(from) ? [] : Object.keys(from),
      into.format?.(parent, into.older !== true),
    );
    if (Array.isArray(from))
      from.forEach((item, index) => {
        const key = String(index);
        visit(key, item, lookup(key));
      });
    else
      for (const [key, item] of Object.entries(from))
        visit(key, item, lookup(key));
  }
  path.text = parent;
  path.length = parentLength;
};

const compareTrees = (
  before: JsonValue,
  after: JsonValue,
  options: WalkOptions = {},
): DesktopStateDifference => {
  const [added, removed, changed] = [found(), found(), found()];
  const start = (): PointerPath => ({ text: "", length: 0 });
  const memo: PairingMemo = { pairs: new WeakMap(), lists: new Map() };
  walk(after, before, start(), { ...options, missing: added, changed, memo });
  walk(before, after, start(), {
    ...options,
    missing: removed,
    older: true,
    memo,
  });
  return listedDifference("values", added, removed, changed);
};

const listedDifference = (
  kind: DesktopStateDifference["kind"],
  added: Found,
  removed: Found,
  changed: Found,
): DesktopStateDifference => ({
  kind,
  added: added.listed,
  removed: removed.listed,
  changed: changed.listed,
  added_count: added.count,
  removed_count: removed.count,
  changed_count: changed.count,
  complete: true,
});

const compareMaps = (
  kind: DesktopStateDifference["kind"],
  before: ReadonlyMap<string, string | null>,
  after: ReadonlyMap<string, string | null>,
): DesktopStateDifference => {
  const [added, removed, changed] = [found(), found(), found()];
  for (const [key, value] of after) {
    const previous = before.get(key);
    if (previous === undefined) countListed(added, key);
    else if (previous !== value) countListed(changed, key);
  }
  for (const key of before.keys())
    if (!after.has(key)) countListed(removed, key);
  return listedDifference(kind, added, removed, changed);
};

const lineDifference = (
  before: JsonValue,
  after: JsonValue,
): DesktopStateDifference => {
  const counts = countValues(textViewLines(before));
  for (const line of textViewLines(after))
    counts.set(line, (counts.get(line) ?? 0) - 1);
  const [added, removed] = [found(), found()];
  for (const [line, count] of counts)
    countListed(count > 0 ? removed : added, line, Math.abs(count));
  return listedDifference("lines", added, removed, found());
};

const keyEntries = (view: JsonValue): Map<string, string> => {
  const entries = new Map<string, string>();
  const groups = isRecord(view) && isRecord(view.groups) ? view.groups : {};
  for (const [group, keys] of Object.entries(groups))
    if (isRecord(keys))
      for (const [key, value] of Object.entries(keys))
        entries.set(
          `${group}/${escapeJsonPointerToken(key)}`,
          JSON.stringify(value),
        );
  return entries;
};

export const keyEntryPointer = (entry: string): string => {
  const separator = entry.lastIndexOf("/");
  const group = escapeJsonPointerToken(entry.slice(0, separator));
  return `/groups/${group}${entry.slice(separator)}`;
};

const tablesOf = (view: JsonValue): Record<string, JsonValue> =>
  isRecord(view) && isRecord(view.tables) ? view.tables : {};

const unreadTables = (view: JsonValue): string[] =>
  Object.entries(tablesOf(view))
    .filter(([, table]) => isRecord(table) && typeof table.error === "string")
    .map(([name]) => name);

export const sqliteKeyIndexes = (
  columns: readonly JsonValue[],
  key: readonly JsonValue[],
): readonly number[] => {
  if (key.length < 64) return key.map((column) => columns.indexOf(column));

  // Index only key columns, stopping once their first positions are known.
  const remaining = new Set(key);
  const positions = new Map<JsonValue, number>();
  for (
    let index = 0;
    index < columns.length && remaining.size > 0;
    index += 1
  ) {
    if (!(index in columns)) continue;
    const column = columns[index]!;
    if (remaining.delete(column) && !Number.isNaN(column))
      positions.set(column, index);
  }
  return key.map((column) => positions.get(column) ?? -1);
};

export const sqliteRowKey = (
  columns: readonly JsonValue[],
  key: readonly JsonValue[],
) => {
  if (key.length === 0) return () => undefined;
  const indexes = sqliteKeyIndexes(columns, key);
  if (indexes.includes(-1)) return () => undefined;
  return (row: readonly JsonValue[]): string | undefined =>
    indexes.every((index) => row[index] !== null && row[index] !== undefined)
      ? JSON.stringify(indexes.map((index) => row[index]))
      : undefined;
};

export const sqliteColumnLayout = (
  columns: readonly JsonValue[],
  order: readonly JsonValue[],
) => {
  if (columns.length !== order.length) return { compatible: false };
  if (columns.every((column, index) => column === order[index]))
    return { compatible: true };
  const indexes = sqliteKeyIndexes(columns, order);
  return indexes.includes(-1) || new Set(indexes).size !== columns.length
    ? { compatible: false }
    : { compatible: true, indexes };
};

export const sqliteComparisonKey = (
  before: readonly JsonValue[],
  after: readonly JsonValue[],
): readonly JsonValue[] =>
  sqliteColumnLayout(before, after).compatible ? after : [];

const tableFields = (
  table: JsonValue | undefined,
  field: "primary_key" | "columns",
): readonly JsonValue[] =>
  isRecord(table) && Array.isArray(table[field]) ? table[field] : [];

const rowEntries = (
  view: JsonValue,
  skipped: ReadonlySet<string>,
  otherTables: Readonly<Record<string, JsonValue>>,
  side: "before" | "after",
): Map<string, string | null> => {
  const entries = new Map<string, string | null>();
  for (const [name, table] of Object.entries(tablesOf(view))) {
    if (skipped.has(name) || !isRecord(table) || !Array.isArray(table.rows))
      continue;
    const columns = tableFields(table, "columns");
    const other = ownField(otherTables, name);
    const key = tableFields(table, "primary_key");
    const sharedKey =
      other === undefined
        ? key
        : side === "before"
          ? sqliteComparisonKey(key, tableFields(other, "primary_key"))
          : sqliteComparisonKey(tableFields(other, "primary_key"), key);
    const keyOf = sqliteRowKey(columns, sharedKey);
    const layout =
      side === "before" && other !== undefined
        ? sqliteColumnLayout(columns, tableFields(other, "columns"))
        : undefined;
    const order = layout?.indexes;
    const seen = new Map<string, number>();
    for (const row of table.rows) {
      if (!Array.isArray(row)) continue;
      const value = JSON.stringify(
        order === undefined || order.length !== row.length
          ? row
          : order.map((index) => row[index]),
      );
      const identity = keyOf(row) ?? value;
      const occurrence = seen.get(identity) ?? 0;
      seen.set(identity, occurrence + 1);
      entries.set(
        `${name}:${identity}${occurrence === 0 ? "" : `#${String(occurrence)}`}`,
        layout?.compatible === false ? null : value,
      );
    }
  }
  return entries;
};

const truncatedView = (view: JsonValue): boolean => {
  if (!isRecord(view)) return false;
  if (view.truncated === true || view.tables_truncated === true) return true;
  return Object.values(tablesOf(view)).some(
    (table) =>
      isRecord(table) &&
      (typeof table.error === "string" || table.truncated === true),
  );
};

export const diffStateViews = (
  format: DesktopStateFormat,
  before: JsonValue,
  after: JsonValue,
  options: {
    readonly named?: boolean;
    readonly generated?: GeneratedRecordIds;
  } = {},
): DesktopStateDifference => {
  const difference =
    (format === "xml" || format === "json") && options.named === true
      ? namedOrPositional(before, after, format, options.generated)
      : compareViews(format, before, after, options.generated);
  const flagged = format === "text" || format === "xml" || format === "sqlite";
  const partial =
    format === "binary" ||
    (format === "zip"
      ? zipLeavesOut(before) || zipLeavesOut(after)
      : flagged && (truncatedView(before) || truncatedView(after)));
  return partial ? { ...difference, complete: false } : difference;
};

const namedOrPositional = (
  before: JsonValue,
  after: JsonValue,
  format: "xml" | "json",
  generated?: GeneratedRecordIds,
): DesktopStateDifference => {
  const named = compareTrees(before, after, {
    generated,
    keyed: true,
    format: () => format,
  });
  return named.added_count + named.removed_count + named.changed_count > 0
    ? named
    : compareTrees(before, after);
};

const compareViews = (
  format: DesktopStateFormat,
  before: JsonValue,
  after: JsonValue,
  generated?: GeneratedRecordIds,
): DesktopStateDifference => {
  switch (format) {
    case "text":
      return lineDifference(before, after);
    case "json":
    case "xml":
      return compareTrees(before, after);
    case "zip":
      return compareTrees(before, after, {
        generated,
        keyed: true,
        format: archiveFormat(after, before),
      });
    case "keyfile":
    case "dconf":
      return compareMaps("keys", keyEntries(before), keyEntries(after));
    case "sqlite": {
      const unread = new Set([...unreadTables(before), ...unreadTables(after)]);
      return compareMaps(
        "rows",
        rowEntries(before, unread, tablesOf(after), "before"),
        rowEntries(after, unread, tablesOf(before), "after"),
      );
    }
    case "binary":
      return compareMaps("content", new Map(), new Map());
  }
};

export const diffNamedMembers = (
  before: JsonValue,
  after: JsonValue,
  format: "json" | "xml" | "zip" = "xml",
) => {
  const unlisted = { added: countSamples(), removed: countSamples() };
  const change = compareTrees(before, after, {
    keyed: true,
    outermost: true,
    unlisted,
    format: format === "zip" ? archiveFormat(after, before) : () => format,
  });
  return {
    ...change,
    xmlKinds: {
      added: unlisted.added.xmlKinds,
      removed: unlisted.removed.xmlKinds,
    },
    forCounts: {
      ...change,
      added: [...change.added, ...unlisted.added.paths()],
      removed: [...change.removed, ...unlisted.removed.paths()],
    },
  };
};

const archiveFormat =
  (after: JsonValue, before: JsonValue) =>
  (pointer: string, older: boolean): string | undefined =>
    zipEntryFormatAt(older ? before : after, pointer);

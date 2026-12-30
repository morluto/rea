import type { z } from "zod";

import { appendToMapList } from "../appendToMapList.js";
import { isSuccessfulHttpStatus } from "../httpResponseStatus.js";
import { isRecord } from "../../kernel/isRecord.js";
import { escapeJsonPointerToken, jsonPointerTokens } from "../jsonPointer.js";
import {
  iterateUrlQueryParameters,
  parseUrlQueryParameterNames,
} from "../recordedTransportUrl.js";
import type {
  StateRecordChronology,
  StateRecordFacts,
} from "../environment/StateRecordChronology.js";
import type * as reportRows from "./environmentStateReportRows.js";
import type { ListQuery } from "./environmentStateListQuery.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { equalJsonValues as same, type JsonValue } from "../jsonValue.js";
import type { StateWritePlan } from "./environmentStateWriteRules.js";
import {
  respellClock,
  type ClockFormat,
} from "../environment/environmentStateWriteValues.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";
import {
  counterAt,
  withCounter,
} from "../environment/environmentStateCounters.js";

type StateFields = typeof reportRows.stateReportRows;
type RecordedView = Readonly<z.output<typeof reportRows.recordedViewSchema>>;
type DocumentView = Readonly<z.output<typeof reportRows.documentViewSchema>>;

export const requestLine = (record: StateRecordFacts): string =>
  record.path + (record.query ?? "");

export interface StateToolFacts {
  readonly name: string;
  readonly method: string;
  readonly path_template: string;
  readonly record_ordinals: readonly number[];
}

export type ParsedBody =
  | { readonly kind: "json"; readonly value: JsonValue }
  | { readonly kind: "unusable" };

export type ParsedRequestBody = ParsedBody | { readonly kind: "absent" };

export const requestJson = (body: ParsedRequestBody): JsonValue | undefined =>
  body.kind === "json" ? body.value : undefined;

export interface StateBudget {
  readonly body: (ordinal: number) => ParsedBody | null;
  readonly withRequestBody: <T>(
    ordinal: number,
    use: (body: ParsedRequestBody) => T,
  ) => T | null;
  readonly emptyResponse: (ordinal: number) => boolean;
  readonly retain: (bytes: number) => boolean;
  readonly checkpoint: () => () => void;
  readonly release: () => void;
}

export type RecordedViewReason = RecordedView["reason"];

export const STATE_BODY_LIMIT_BYTES = 256 * 1024;

export type StateType = Readonly<z.output<StateFields["types"]>[number]>;

export type JsonObject = Record<string, JsonValue>;

export interface StateEntity {
  readonly type: string;
  readonly collection: string;
  readonly id: string;
  readonly fields: JsonObject;
  readonly view_fields: {
    readonly tool: string;
    readonly fields: JsonObject;
  }[];
  readonly record_ordinals: number[];
}

export type StateDocument = Readonly<
  z.output<StateFields["documents"]>[number]
>;

interface EntityViewPlan {
  readonly tool: string;
  readonly type: string;
  readonly pointer: string;
  readonly fields: string[];
  readonly required_fields: string[];
  readonly checked_record_ordinals: number[];
  readonly clock_formats?: Readonly<Record<string, ClockFormat>> | undefined;
  readonly sorted_arrays?: string[] | undefined;
  readonly nested_fields?: Readonly<Record<string, string[]>> | undefined;
  readonly per_response_members?: string[] | undefined;
}

export interface ReplayKey {
  readonly name: string;
  readonly value?: string | undefined;
  readonly absent?: true | undefined;
}

interface ReplayedReads {
  readonly projected_record_ordinals?: number[] | undefined;
  readonly projected_query_keys?: ReplayKey[] | undefined;
}

export type StateItemView = EntityViewPlan &
  ReplayedReads & {
    readonly shape: "item";
    readonly envelope_ordinal: number;
    readonly deleted_flag?: (typeof DELETED_FLAGS)[number] | undefined;
  };

export const isProjectionParameter = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    lower === "fields" ||
    lower.startsWith("fields[") ||
    lower === "select" ||
    lower === "$select"
  );
};

export const projectsFields = (query: string | undefined): boolean => {
  for (const name of parseUrlQueryParameterNames(query ?? ""))
    if (isProjectionParameter(name)) return true;
  return false;
};

export const selectsSomeFields = (query: string | undefined): boolean => {
  for (const [name, value] of iterateUrlQueryParameters(query ?? ""))
    if (isProjectionParameter(name) && value !== "*") return true;
  return false;
};

export type StateListView = EntityViewPlan &
  ReplayedReads & {
    readonly shape: "list";
    readonly membership: "all" | "recorded";
    readonly all_record_ordinals?: number[] | undefined;
    readonly counters: string[];
    readonly listed_ids?: ListedIds[] | undefined;
    readonly query?: ListQuery | undefined;
  };

export const DELETED_FLAGS = ["deleted", "isDeleted", "is_deleted"] as const;

export const deletedFlag = (
  object: JsonValue | undefined,
): (typeof DELETED_FLAGS)[number] | undefined =>
  isObject(object)
    ? DELETED_FLAGS.find((name) => ownMember(object, name) === true)
    : undefined;

export const markedDeleted = (object: JsonValue | undefined): boolean =>
  deletedFlag(object) !== undefined;

export interface ListedIds {
  readonly member: string;
  readonly field: string;
}

export const listsIds = (
  value: JsonValue | undefined,
  items: readonly JsonObject[],
  field: string,
): boolean =>
  Array.isArray(value) &&
  value.length === items.length &&
  items.every((item, index) => {
    const id = ownMember(item, field);
    return id !== undefined && same(value[index], id);
  });

export const listsAll = (view: StateListView, ordinal: number): boolean =>
  view.membership === "all" ||
  (view.all_record_ordinals?.includes(ordinal) ?? false);

export const allLines = (view: StateListView): readonly number[] =>
  view.membership === "all"
    ? view.checked_record_ordinals
    : (view.all_record_ordinals ?? []);

export type StateView =
  | StateItemView
  | StateListView
  | DocumentView
  | RecordedView;

export interface ExtractedState {
  readonly types: StateType[];
  readonly entities: StateEntity[];
  readonly documents: StateDocument[];
  readonly views: StateView[];
  readonly writes: StateWritePlan[];
  readonly write_clock: string | null;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const isSafeHttpMethod = (method: string): boolean =>
  method === "GET" ||
  method === "HEAD" ||
  method === "OPTIONS" ||
  method === "TRACE";
export const QUERY_SEGMENTS = new Set([
  "search",
  "query",
  "list",
  "find",
  "fuzzy",
  "lookup",
  "count",
  "aggregate",
  "stats",
  "_search",
  "_count",
  "_msearch",
]);
export const IDENTITY_NAMES = [
  "id",
  "uid",
  "uuid",
  "_id",
  "ID",
  "UID",
  "Id",
  "guid",
  "key",
  "slug",
  "name",
];
const VERSION_SEGMENT = /^v\d+(?:\.\d+)*$/u;

export const segmentsOf = (path: string): string[] => {
  const segments = path.split("/");
  if (segments[0] === "") segments.shift();
  if (segments.at(-1) === "") segments.pop();
  return segments;
};
export const isParam = (segment: string): boolean =>
  segment.startsWith("{") && segment.endsWith("}");
export const isObject = (value: JsonValue | undefined): value is JsonObject =>
  isRecord(value);
export const scalarText = (value: JsonValue | undefined): string | undefined =>
  typeof value === "string"
    ? value
    : typeof value === "number"
      ? String(value)
      : undefined;
export const ownMember = <Value>(
  object: Readonly<Record<string, Value>> | undefined,
  member: string,
): Value | undefined =>
  object !== undefined && Object.hasOwn(object, member)
    ? object[member]
    : undefined;

export const setOwnMember = (
  object: JsonObject,
  member: string,
  value: JsonValue,
): void => {
  Object.defineProperty(object, member, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

export { same };

export const decodedSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const pathSegmentMatches = (segment: string, value: string): boolean => {
  if (segment === value) return true;
  const decoded = decodedSegment(segment);
  if (decoded === value) return true;
  const supplied = decodedSegment(value);
  return supplied === segment || supplied === decoded;
};

export interface SuppliedSegment {
  readonly text: string;
  readonly supplied: boolean;
}

export const collectionMatch = (
  collection: string,
  segments: readonly SuppliedSegment[],
): number | undefined => {
  const held = segmentsOf(collection);
  if (held.length !== segments.length) return undefined;
  let verbatim = 0;
  for (const [index, { text, supplied }] of segments.entries()) {
    const segment = held[index]!;
    if (supplied ? !pathSegmentMatches(segment, text) : segment !== text)
      return undefined;
    if (supplied && segment === text) verbatim += 1;
  }
  return verbatim;
};

export const selectedCollection = (
  segments: readonly SuppliedSegment[],
  candidates: readonly string[],
): string => {
  let chosen: string | undefined;
  let verbatim = -1;
  for (const collection of candidates) {
    const matched = collectionMatch(collection, segments);
    if (matched !== undefined && matched > verbatim) {
      chosen = collection;
      verbatim = matched;
    }
  }
  return (
    chosen ??
    `/${segments
      .map(({ text, supplied }) => (supplied ? encodeURIComponent(text) : text))
      .join("/")}`
  );
};

export const lastSegmentValue = (path: string): string =>
  decodedSegment(segmentsOf(path).at(-1) ?? "");

export const normalizedPath = (path: string): string =>
  `/${segmentsOf(path).join("/")}`;

export const collectionPathOf = (
  record: Pick<StateRecordFacts, "path">,
  item: boolean,
): string =>
  item
    ? `/${segmentsOf(record.path).slice(0, -1).join("/")}`
    : normalizedPath(record.path);

export const isQueryPost = (method: string, path: string): boolean =>
  method === "POST" &&
  segmentsOf(path).some((segment) => QUERY_SEGMENTS.has(segment.toLowerCase()));

export const changesState = (method: string, path: string): boolean =>
  WRITE_METHODS.has(method) && !isQueryPost(method, path);

export const succeeded = (record: Pick<StateRecordFacts, "status">): boolean =>
  isSuccessfulHttpStatus(record.status);

export const isStateWrite = (
  record: Pick<StateRecordFacts, "method" | "path" | "status">,
): boolean =>
  changesState(record.method, record.path) &&
  (record.status === null || (record.status >= 200 && record.status < 400));

export const writeSpanIndex = (
  writes: readonly StateRecordFacts[],
  chronology: StateRecordChronology,
): ((
  earlier: StateRecordFacts,
  later: StateRecordFacts,
) => number | undefined) => {
  const reach: (number | undefined)[] = [];
  const starts: (number | undefined)[] = [];
  let maximum: number | undefined;
  let unknown = false;
  for (const write of writes) {
    const end = chronology.endMs(write);
    if (end === undefined) unknown = true;
    else maximum = maximum === undefined ? end : Math.max(maximum, end);
    reach.push(unknown ? undefined : maximum);
    starts.push(chronology.startMs(write));
  }
  return (earlier, later) => {
    const beginning = chronology.startMs(earlier);
    const ending = chronology.endMs(later);
    let low = 0;
    let high = writes.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const end = reach[middle];
      if (beginning === undefined || end === undefined || end > beginning)
        high = middle;
      else low = middle + 1;
    }
    const start = starts[low];
    return low < writes.length &&
      (ending === undefined || start === undefined || start < ending)
      ? low
      : undefined;
  };
};

export const writeSpanCheck = (
  writes: readonly StateRecordFacts[],
  chronology: StateRecordChronology,
): ((earlier: StateRecordFacts, later: StateRecordFacts) => boolean) => {
  const index = writeSpanIndex(writes, chronology);
  return (earlier, later) => index(earlier, later) !== undefined;
};

export const apiBaseLengths = (
  templates: readonly string[],
): ReadonlyMap<string, number> => {
  const groups = new Map<string, string[][]>();
  for (const template of templates) {
    const segments = segmentsOf(template);
    const first = segments[0] ?? "";
    appendToMapList(groups, first, segments);
  }
  return new Map(
    [...groups.entries()].map(([first, members]) => {
      const head = members[0] ?? [];
      let length = 0;
      while (
        length < head.length &&
        !isParam(head[length]!) &&
        members.every((segments) => segments[length] === head[length])
      )
        length += 1;
      return [first, length];
    }),
  );
};

export const rootOf = (
  path: string,
  bases: ReadonlyMap<string, number>,
): string[] => {
  const segments = segmentsOf(path);
  let end = Math.min(bases.get(segments[0] ?? "") ?? 0, segments.length);
  while (end < segments.length && VERSION_SEGMENT.test(segments[end]!))
    end += 1;
  return segments.slice(0, end + 1);
};

export const stateValueRetentionBytes = (value: JsonValue): number => {
  if (typeof value === "string") return textBytes(value.length);
  if (Array.isArray(value))
    return value.reduce<number>(
      (sum, item) => sum + stateValueRetentionBytes(item),
      ENTRY_BYTES,
    );
  if (isObject(value))
    return Object.entries(value).reduce<number>(
      (sum, [name, item]) =>
        sum + textBytes(name.length) + stateValueRetentionBytes(item),
      ENTRY_BYTES,
    );
  return ENTRY_BYTES;
};

export const pointerTo = (name: string): string =>
  `/${escapeJsonPointerToken(name)}`;

const memberOf = (
  body: JsonValue | undefined,
  name: string,
): JsonValue | undefined =>
  isObject(body) ? ownMember(body, name) : undefined;

const soleElement = (value: JsonValue | undefined): JsonValue | undefined =>
  Array.isArray(value) && value.length === 1 ? value[0] : undefined;

export const at = (body: JsonValue, pointer: string): JsonValue | undefined => {
  const [first, second, ...rest] = jsonPointerTokens(pointer);
  if (first === undefined) return body;
  if (second !== undefined)
    return second === "0" && rest.length === 0
      ? soleElement(memberOf(body, first))
      : undefined;
  return Array.isArray(body)
    ? first === "0"
      ? soleElement(body)
      : undefined
    : memberOf(body, first);
};

export const replaceAt = (
  body: JsonValue,
  pointer: string,
  value: JsonValue,
): JsonValue => {
  const [first, second] = jsonPointerTokens(pointer);
  if (first === undefined) return value;
  if (at(body, pointer) === undefined) return body;
  if (!isObject(body)) return [value];
  const replaced = second === undefined ? value : [value];
  return Object.fromEntries(
    Object.entries(body).map(([key, item]) => [
      key,
      key === first ? replaced : item,
    ]),
  );
};

const matchingKeys = (object: JsonObject, value: string): string[] =>
  Object.keys(object).filter((key) => scalarText(object[key]) === value);

export const locateItems = (
  body: JsonValue,
  value: string,
  idField?: string,
): readonly { readonly pointer: string; readonly keys: string[] }[] => {
  const located = (
    object: JsonValue | undefined,
    pointer: string,
    named = false,
  ) => {
    const keys = isObject(object)
      ? matchingKeys(object, value).filter((key) =>
          idField !== undefined
            ? key === idField
            : !named || IDENTITY_NAMES.includes(key),
        )
      : [];
    return keys.length > 0 ? [{ pointer, keys }] : [];
  };
  const members = isObject(body) ? Object.entries(body) : [];
  const tiers = [
    located(body, ""),
    members.flatMap(([name, item]) => located(item, pointerTo(name))),
    located(soleElement(body), "/0", true),
    members.flatMap(([name, item]) =>
      located(soleElement(item), `${pointerTo(name)}/0`, true),
    ),
  ];
  return tiers.find((tier) => tier.length > 0) ?? [];
};

export const locateItem = (
  body: JsonValue,
  value: string,
  idField?: string,
): { readonly pointer: string; readonly keys: string[] } | undefined => {
  const candidates = locateItems(body, value, idField);
  return candidates.length === 1 ? candidates[0] : undefined;
};

export const identifies = (
  items: readonly JsonObject[],
  name: string,
): boolean => {
  const seen = new Set<string>();
  for (const item of items) {
    const value = scalarText(ownMember(item, name));
    if (value === undefined || seen.has(value)) return false;
    seen.add(value);
  }
  return true;
};

const IDENTITY_SUFFIX = /(?:Id|_id)$/u;

const suffixIdentities = (items: readonly JsonObject[]): string[] =>
  Object.keys(items[0] ?? {}).filter(
    (name) =>
      IDENTITY_SUFFIX.test(name) &&
      !IDENTITY_NAMES.includes(name) &&
      identifies(items, name),
  );

export const identityCandidates = (items: readonly JsonObject[]): string[] => [
  ...IDENTITY_NAMES.filter((name) => identifies(items, name)),
  ...suffixIdentities(items),
];

export const locateList = (
  body: JsonValue,
  idField: string | undefined,
): string | undefined => {
  if (Array.isArray(body)) return body.every(isObject) ? "" : undefined;
  if (
    !isObject(body) ||
    IDENTITY_NAMES.some(
      (name) => scalarText(ownMember(body, name)) !== undefined,
    )
  )
    return undefined;
  const arrays = Object.entries(body).filter(
    (entry): entry is [string, JsonObject[]] =>
      Array.isArray(entry[1]) && entry[1].every(isObject),
  );
  const carrying = (test: (items: JsonObject[]) => boolean) =>
    arrays.filter(([, items]) => items.length > 0 && test(items));
  const tiers =
    idField === undefined
      ? [
          carrying((items) =>
            IDENTITY_NAMES.some((name) => identifies(items, name)),
          ),
          carrying(
            (items) => items.length > 1 && suffixIdentities(items).length > 0,
          ),
          arrays,
        ]
      : [carrying((items) => identifies(items, idField)), arrays];
  const chosen = tiers.find((entries) => entries.length > 0);
  return chosen?.length === 1 ? pointerTo(chosen[0]![0]) : undefined;
};

export const listItems = (
  body: JsonValue,
  pointer: string,
): JsonObject[] | undefined => {
  const items = at(body, pointer);
  return Array.isArray(items) && items.every(isObject) ? items : undefined;
};

export const recordedItemCount = (
  value: JsonValue | undefined,
): number | undefined => {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : undefined;
  }
  return undefined;
};

export const formatItemCount = (
  count: number,
  observed: JsonValue,
): JsonValue => {
  if (typeof observed !== "string") return count;
  return observed.startsWith("0")
    ? String(count).padStart(observed.length, "0")
    : String(count);
};

export const renderStateEntity = (
  entity: StateEntity,
  view: Pick<
    EntityViewPlan,
    "tool" | "fields" | "clock_formats" | "sorted_arrays" | "nested_fields"
  >,
  volatileFields: ReadonlySet<string>,
  observed?: JsonObject,
): JsonObject => {
  const own =
    entity.view_fields.find((candidate) => candidate.tool === view.tool)
      ?.fields ?? {};
  const formats = view.clock_formats ?? {};
  const nested = view.nested_fields ?? {};
  const sorted = new Set(view.sorted_arrays);
  return Object.fromEntries(
    view.fields.flatMap((name): [string, JsonValue][] => {
      const source =
        observed !== undefined && volatileFields.has(name)
          ? observed
          : Object.hasOwn(own, name)
            ? own
            : entity.fields;
      if (!Object.hasOwn(source, name)) return [];
      const value =
        source !== entity.fields
          ? source[name]!
          : Object.hasOwn(formats, name)
            ? respellClock(source[name]!, formats[name]!)
            : Object.hasOwn(nested, name)
              ? shownKeys(source[name]!, nested[name]!)
              : source[name]!;
      return [[name, sorted.has(name) ? inSetOrder(value) : value]];
    }),
  );
};

const shownKeys = (value: JsonValue, keys: readonly string[]): JsonValue =>
  isObject(value)
    ? Object.fromEntries(
        keys.flatMap((key) =>
          Object.hasOwn(value, key) ? [[key, value[key]!]] : [],
        ),
      )
    : value;

export const isStringArray = (value: JsonValue): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const inSetOrder = (value: JsonValue): JsonValue =>
  isStringArray(value) ? value.toSorted(compareUnicodeCodePoints) : value;

export const missingRequiredFields = (
  entity: StateEntity,
  view: Pick<EntityViewPlan, "tool" | "fields" | "required_fields">,
  volatileFields: ReadonlySet<string>,
): string[] => {
  const shown = renderStateEntity(entity, view, volatileFields);
  return view.required_fields.filter((name) => !Object.hasOwn(shown, name));
};

export const renderStateList = (
  view: Pick<StateListView, "pointer" | "counters" | "listed_ids">,
  base: JsonValue,
  items: readonly JsonObject[],
  whole = true,
): JsonValue => {
  const shown = listItems(base, view.pointer);
  const replaced = replaceAt(base, view.pointer, [...items]);
  if (shown === undefined) return replaced;
  const counted = view.counters.reduce((body, name) => {
    const observed = counterAt(base, name);
    return recordedItemCount(observed) === shown.length
      ? withCounter(body, name, formatItemCount(items.length, observed!))
      : body;
  }, replaced);
  if (!whole || !isObject(base) || !isObject(counted)) return counted;
  let body: JsonObject | undefined;
  for (const { member, field } of view.listed_ids ?? []) {
    if (
      !listsIds(ownMember(base, member), shown, field) ||
      !items.every((item) => ownMember(item, field) !== undefined)
    )
      continue;
    body ??= { ...counted };
    setOwnMember(
      body,
      member,
      items.map((item) => ownMember(item, field)!),
    );
  }
  return body ?? counted;
};

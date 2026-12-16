import type {
  StateRecordChronology,
  StateRecordFacts,
} from "../environment/StateRecordChronology.js";
import type { JsonValue } from "../jsonValue.js";
import {
  succeeded,
  ownMember,
  collectionPathOf,
  IDENTITY_NAMES,
  identityCandidates,
  isObject,
  isParam,
  lastSegmentValue,
  listItems,
  locateItem,
  locateList,
  normalizedPath,
  pathSegmentMatches,
  scalarText,
  segmentsOf,
  type StateEntity,
  type StateToolFacts,
  type StateView,
} from "./environmentStateRules.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";
import {
  isPostgrestRpcPath,
  isSupabaseEdgeFunctionPath,
  postgrestFilterTargets,
} from "./postgrestQuery.js";
import {
  pathValuesOf,
  pathParameterKeys,
  type FieldRule,
  type WriteEffect,
} from "./environmentStateWriteRules.js";

const MIN_ID_LENGTH = 4;

const DESCRIPTIVE_NAMES: ReadonlySet<string> = new Set(["key", "slug", "name"]);

const identityValues = (object: JsonValue | undefined): string[] =>
  isObject(object)
    ? IDENTITY_NAMES.flatMap((name) => {
        const value = scalarText(ownMember(object, name));
        return value === undefined ? [] : [value];
      })
    : [];

const unwrapped = (value: JsonValue): JsonValue =>
  Array.isArray(value) && value.length === 1 ? value[0]! : value;

export const respondedIds = (body: JsonValue | undefined): string[] => {
  if (body === undefined || body === null) return [];
  const target = unwrapped(body);
  const named = (value: JsonValue | undefined): string[] => {
    const text = scalarText(value);
    return text !== undefined && text.length >= MIN_ID_LENGTH ? [text] : [];
  };
  if (!isObject(target)) return named(target);
  const members = Object.values(target);
  return [
    ...new Set([
      ...identityValues(target),
      ...(members.length === 1 ? named(members[0]) : []),
      ...members.flatMap((member) => identityValues(unwrapped(member))),
    ]),
  ];
};

const identitiesIn = (root: JsonValue | undefined): Set<string> => {
  const shown = new Set<string>();
  const pending: JsonValue[] = root === undefined ? [] : [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (Array.isArray(next)) for (const child of next) pending.push(child);
    else if (isObject(next)) {
      for (const id of identityValues(next)) shown.add(id);
      for (const child of Object.values(next)) pending.push(child);
    }
  }
  return shown;
};

const listedIds = (body: JsonValue | undefined): Set<string> => {
  const pointer = body === undefined ? undefined : locateList(body, undefined);
  const items =
    body === undefined || pointer === undefined
      ? undefined
      : listItems(body, pointer);
  if (items === undefined) return identitiesIn(body);
  const candidates = items.length < 2 ? [] : identityCandidates(items);
  const suffixed = candidates.some(
    (name) => IDENTITY_NAMES.includes(name) && !DESCRIPTIVE_NAMES.has(name),
  )
    ? undefined
    : candidates.find((name) => !IDENTITY_NAMES.includes(name));
  return new Set([
    ...items.flatMap(identityValues),
    ...(suffixed === undefined
      ? []
      : items.flatMap((item) => scalarText(ownMember(item, suffixed)) ?? [])),
  ]);
};

const showsItem = (body: JsonValue | undefined, id: string): boolean =>
  body !== undefined && body !== null && locateItem(body, id) !== undefined;

const shownIds = (
  record: StateRecordFacts,
  item: boolean,
  body: JsonValue | undefined,
): Set<string> => {
  if (!item) return listedIds(body);
  const id = lastSegmentValue(record.path);
  return showsItem(body, id) ? new Set([id]) : new Set();
};

const keptIds = (
  shown: ReadonlySet<string>,
  returned: ReadonlySet<string>,
  retain: (bytes: number) => void,
): Set<string> => {
  const kept = new Set<string>();
  for (const id of shown)
    if (returned.has(id)) {
      retain(ENTRY_BYTES + textBytes(id.length));
      kept.add(id);
    }
  retain(ENTRY_BYTES);
  return kept;
};

interface ShownRead {
  readonly at: number;
  readonly end: number | undefined;
  readonly item: boolean;
  readonly ids: ReadonlySet<string>;
}

/**
 * Whether any returned id appears only after a POST began and before `until`. A
 * read finished before the POST began shows what was there, and one still running may show its
 * effect. A short id may be any type's, so it counts only when the type was read before the POST
 * and an item read names it after.
 */
const hasFreshId = (
  ids: readonly string[],
  shown: readonly ShownRead[],
  post: { readonly at: number; readonly start: number | undefined },
  until: number,
): boolean => {
  const before = (read: ShownRead): boolean =>
    read.at < post.at &&
    read.end !== undefined &&
    post.start !== undefined &&
    read.end <= post.start;
  // A completed prior read rules out an id regardless of iteration order.
  // Track only candidates from this response, never the entire read history.
  if (shown.length === 0) return false;
  const candidates = new Set(ids);
  let seen = false;
  for (const read of shown) {
    if (!before(read)) continue;
    seen = true;
    const smaller = read.ids.size < candidates.size ? read.ids : candidates;
    for (const id of smaller) if (read.ids.has(id)) candidates.delete(id);
    if (candidates.size === 0) return false;
  }
  for (const read of shown) {
    if (read.at >= until || before(read)) continue;
    const smaller = read.ids.size < candidates.size ? read.ids : candidates;
    for (const id of smaller)
      if (
        (id.length >= MIN_ID_LENGTH || (seen && read.item)) &&
        candidates.has(id) &&
        read.ids.has(id)
      )
        return true;
  }
  return false;
};

export interface CreatedIds {
  readonly record: StateRecordFacts;
  readonly ids: readonly string[];
}

export const createdIdsOf = (
  writes: readonly StateRecordFacts[],
  idsOf: (ordinal: number) => string[],
): CreatedIds[] =>
  writes.flatMap((record) => {
    if (record.method !== "POST" || !succeeded(record)) return [];
    const ids = idsOf(record.ordinal);
    return ids.length === 0 ? [] : [{ record, ids }];
  });

export const readType = (
  template: string,
): { readonly item: boolean; readonly type: string } => {
  const segments = segmentsOf(template);
  const item = segments.length > 0 && isParam(segments.at(-1)!);
  return {
    item,
    type: item
      ? `/${segments.slice(0, -1).join("/")}`
      : normalizedPath(template),
  };
};

export const creationLimit = (
  creations: readonly CreatedIds[],
  reads: {
    readonly type: string;
    readonly chronology: StateRecordChronology;
    readonly tools: readonly StateToolFacts[];
    readonly records: ReadonlyMap<number, StateRecordFacts>;
    readonly position: (record: StateRecordFacts) => number;
    readonly withBody: <T>(
      ordinal: number,
      use: (body: JsonValue | undefined) => T,
    ) => T;
    readonly retain: (bytes: number) => void;
  },
  until: StateRecordFacts | undefined,
): StateRecordFacts | undefined => {
  if (creations.length === 0) return undefined;
  const returned = new Set(creations.flatMap((creation) => creation.ids));
  const end = until === undefined ? Infinity : reads.position(until);
  const readers = reads.tools.flatMap((tool) => {
    const read = readType(tool.path_template);
    return tool.method === "GET" && read.type === reads.type
      ? [{ tool, item: read.item }]
      : [];
  });
  const shown: ShownRead[] = readers.flatMap(({ tool, item }) =>
    tool.record_ordinals.flatMap((ordinal) => {
      const record = reads.records.get(ordinal);
      if (record === undefined || !succeeded(record)) return [];
      const at = reads.position(record);
      if (at >= end) return [];
      const ids = reads.withBody(ordinal, (body) =>
        shownIds(record, item, body),
      );
      return [
        {
          at,
          end: reads.chronology.endMs(record),
          item,
          ids: keptIds(ids, returned, reads.retain),
        },
      ];
    }),
  );
  for (const creation of [...creations].sort(
    (left, right) => reads.position(left.record) - reads.position(right.record),
  )) {
    const at = reads.position(creation.record);
    if (at >= end) break;
    const post = { at, start: reads.chronology.startMs(creation.record) };
    if (hasFreshId(creation.ids, shown, post, end)) return creation.record;
  }
  return undefined;
};

export const linkedCreate = (input: {
  readonly tool: StateToolFacts;
  readonly chronology: StateRecordChronology;
  readonly records: readonly StateRecordFacts[];
  readonly isWrite: (record: StateRecordFacts) => boolean;
  readonly viewOf: (ordinal: number) => StateView | undefined;
  readonly entities: readonly StateEntity[];
  readonly respondedIds: (ordinal: number) => readonly string[];
  readonly shownIds: (ordinal: number) => ReadonlySet<string>;
  readonly showsItem: (ordinal: number, id: string) => boolean;
}): { readonly type: string; readonly collection: string } | undefined => {
  const { tool, records } = input;
  const own = new Set(tool.record_ordinals);
  const first = records.findIndex(
    (record) => own.has(record.ordinal) && succeeded(record),
  );
  if (first === -1) return undefined;
  const post = records[first]!;
  const ids = new Set(input.respondedIds(post.ordinal));
  if (ids.size === 0) return undefined;
  const before = records
    .slice(0, first)
    .filter((earlier) => input.chronology.completedBefore(earlier, post));
  const heldBefore = (
    type: string,
    collection: string,
    id: string,
  ): boolean => {
    const readBefore = before.some((earlier) => {
      const read = input.viewOf(earlier.ordinal);
      return (
        earlier.method === "GET" &&
        succeeded(earlier) &&
        lastSegmentValue(earlier.path) === id &&
        ((read?.shape === "item" && read.type === type) ||
          normalizedPath(collectionPathOf(earlier, true)) ===
            normalizedPath(collection)) &&
        input.showsItem(earlier.ordinal, id)
      );
    });
    return (
      readBefore ||
      input.entities.some(
        (entity) => entity.type === type && entity.id === id,
      ) ||
      before.some((earlier) => {
        const read = input.viewOf(earlier.ordinal);
        return (
          earlier.method === "GET" &&
          succeeded(earlier) &&
          ((read?.shape === "list" && read.type === type) ||
            normalizedPath(earlier.path) === normalizedPath(collection)) &&
          input.shownIds(earlier.ordinal).has(id)
        );
      })
    );
  };
  const seenTypeBefore = (type: string): boolean =>
    before.some((earlier) => {
      const read = input.viewOf(earlier.ordinal);
      return (
        earlier.method === "GET" &&
        succeeded(earlier) &&
        (read?.shape === "item" || read?.shape === "list") &&
        read.type === type
      );
    });
  for (let index = first + 1; index < records.length; index++) {
    const record = records[index]!;
    if (!own.has(record.ordinal) && input.isWrite(record)) return undefined;
    if (record.method !== "GET" || !succeeded(record)) continue;
    const view = input.viewOf(record.ordinal);
    if (view?.shape === "item") {
      const id = lastSegmentValue(record.path);
      if (!ids.has(id) || !input.showsItem(record.ordinal, id)) continue;
      const collection = collectionPathOf(record, true);
      const held = heldBefore(view.type, collection, id);
      const unseen = id.length < MIN_ID_LENGTH && !seenTypeBefore(view.type);
      return held || unseen ? undefined : { type: view.type, collection };
    }
    if (view?.shape === "list") {
      const shown = input.shownIds(record.ordinal);
      const matched = [...ids].filter((id) => shown.has(id));
      if (matched.length === 0) continue;
      const collection = collectionPathOf(record, false);
      const filterValues = new Set(
        postgrestFilterTargets(record.query).flatMap((target) => target.values),
      );
      const fresh = matched.filter((id) => {
        if (heldBefore(view.type, collection, id)) return false;
        if (id.length < MIN_ID_LENGTH)
          return (
            seenTypeBefore(view.type) &&
            (shown.size === 1 || filterValues.has(id))
          );
        return true;
      });
      if (fresh.length > 0) return { type: view.type, collection };
    }
  }
  return undefined;
};

const diagnoseUnlinkedPost = (input: {
  readonly tool: StateToolFacts;
  readonly chronology: StateRecordChronology;
  readonly records: readonly StateRecordFacts[];
  readonly isWrite: (record: StateRecordFacts) => boolean;
  readonly viewOf: (ordinal: number) => StateView | undefined;
  readonly entities: readonly StateEntity[];
  readonly respondedIds: (ordinal: number) => readonly string[];
  readonly shownIds: (ordinal: number) => ReadonlySet<string>;
}): string | undefined => {
  const isSupabaseRpcOrFunction =
    isPostgrestRpcPath(input.tool.path_template) ||
    isSupabaseEdgeFunctionPath(input.tool.path_template);
  const { tool, records } = input;
  const own = new Set(tool.record_ordinals);
  const first = records.findIndex(
    (record) => own.has(record.ordinal) && succeeded(record),
  );
  if (first === -1)
    return isSupabaseRpcOrFunction
      ? "No successful call was recorded for this write, so no response identity could be linked to a PostgREST read."
      : undefined;
  const post = records[first]!;
  const ids = new Set(input.respondedIds(post.ordinal));
  if (ids.size === 0)
    return isSupabaseRpcOrFunction
      ? "The response returned no candidate entity identity, so it could not be linked to a modelled PostgREST read."
      : undefined;

  let filterRef:
    | {
        readonly path: string;
        readonly parameter: string;
        readonly operator: string;
      }
    | undefined;
  let recordedViewMatch:
    | { readonly path: string; readonly reason: string }
    | undefined;
  let existingType: string | undefined;

  for (let index = first + 1; index < records.length; index++) {
    const record = records[index]!;
    if (!own.has(record.ordinal) && input.isWrite(record)) break;
    if (record.method !== "GET" || !succeeded(record)) continue;
    const view = input.viewOf(record.ordinal);
    const shown = input.shownIds(record.ordinal);
    const matchedInBody = [...ids].find((id) => shown.has(id));
    if (matchedInBody !== undefined) {
      if (view?.shape === "recorded") {
        recordedViewMatch ??= { path: record.path, reason: view.reason };
      } else if (view?.shape === "list" || view?.shape === "item") {
        if (
          input.entities.some(
            (entity) =>
              entity.type === view.type && entity.id === matchedInBody,
          )
        )
          existingType ??= view.type;
      }
      continue;
    }
    for (const filter of postgrestFilterTargets(record.query)) {
      if (filter.values.some((value) => ids.has(value))) {
        filterRef ??= {
          path: record.path,
          parameter: filter.parameter,
          operator: filter.operator,
        };
        break;
      }
    }
  }

  if (recordedViewMatch !== undefined)
    return `Returned id appeared in later read ${recordedViewMatch.path}, but that view is recorded-only (${recordedViewMatch.reason}) and cannot serve as a modelled state target; record an initial baseline read before the write.`;
  if (filterRef !== undefined)
    return `Returned id matched PostgREST filter ${filterRef.parameter}=${filterRef.operator}.<id> on ${filterRef.path} rather than an entity identity in that table; record a read of the created object's own table showing that id.`;
  if (existingType !== undefined && isSupabaseRpcOrFunction)
    return `Returned id already existed in ${existingType} before this call, so it could not be linked as a create; non-create RPC or edge-function mutations require a direct resource target.`;
  if (isSupabaseRpcOrFunction)
    return "The response returned candidate id(s), but no later read before the next write showed any of them in a modelled collection or item view.";
  return undefined;
};

export const linkedCollection = (
  plan: {
    readonly effect: string;
    readonly target: string | null;
    readonly collection: string | null;
  },
  template: string,
): string | undefined =>
  plan.effect === "create" &&
  plan.target !== null &&
  plan.collection !== null &&
  plan.target !== normalizedPath(template)
    ? plan.collection
    : undefined;

export const recordedPathValues = (
  template: string,
  path: string,
): Map<number, string> | undefined => {
  if (pathValuesOf(template, path) === undefined) return undefined;
  const segments = segmentsOf(path);
  return new Map(
    segmentsOf(template).flatMap((segment, index) =>
      isParam(segment) ? [[index, segments[index]!] as const] : [],
    ),
  );
};

export const anyLinkedSource = (
  plan: {
    readonly target: string | null;
    readonly collection: string | null;
    readonly rules: readonly FieldRule[];
  },
  template: string,
): boolean =>
  plan.target !== null &&
  plan.collection !== null &&
  normalizedPath(plan.collection) === plan.target &&
  !segmentsOf(plan.target).some(isParam) &&
  [...pathParameterKeys(segmentsOf(template)).values()].every((name) =>
    plan.rules.some((rule) => rule.rule === "path" && rule.from === name),
  );

export const sameLinkedSource = (
  template: string,
  exemplar: string | undefined,
  call: ReadonlyMap<number, string> | undefined,
): boolean => {
  const recorded =
    exemplar === undefined ? undefined : recordedPathValues(template, exemplar);
  if (recorded === undefined || call === undefined) return false;
  return (
    recorded.size === call.size &&
    [...recorded].every(([index, value]) => {
      const given = call.get(index);
      return given !== undefined && pathSegmentMatches(value, given);
    })
  );
};

export const linkedTarget = (
  tool: StateToolFacts,
  classified: { readonly effect: WriteEffect; readonly target: string | null },
  input: {
    readonly records: readonly StateRecordFacts[];
    readonly chronology: StateRecordChronology;
    readonly isWrite: (record: StateRecordFacts) => boolean;
    readonly viewOf: (ordinal: number) => StateView | undefined;
    readonly entities: readonly StateEntity[];
    readonly io: {
      readonly withBody: <T>(
        ordinal: number,
        use: (body: JsonValue | undefined) => T,
      ) => T;
    };
  },
): {
  readonly effect: WriteEffect;
  readonly target: string | null;
  readonly collection?: string;
  readonly detail?: string;
} => {
  const linkInput = {
    tool,
    records: input.records,
    chronology: input.chronology,
    isWrite: input.isWrite,
    viewOf: input.viewOf,
    entities: input.entities,
    respondedIds: (ordinal: number) => input.io.withBody(ordinal, respondedIds),
    shownIds: (ordinal: number) => input.io.withBody(ordinal, listedIds),
    showsItem: (ordinal: number, id: string) =>
      input.io.withBody(ordinal, (body) => showsItem(body, id)),
  };
  const link =
    classified.effect === "none" && tool.method === "POST"
      ? linkedCreate(linkInput)
      : undefined;
  if (link !== undefined)
    return { effect: "create", target: link.type, collection: link.collection };
  const detail =
    classified.effect === "none" && tool.method === "POST"
      ? diagnoseUnlinkedPost(linkInput)
      : undefined;
  return detail === undefined ? classified : { ...classified, detail };
};

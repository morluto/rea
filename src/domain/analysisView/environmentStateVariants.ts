import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import { appendToMapList } from "../appendToMapList.js";
import {
  iterateUrlQueryParameters,
  parseUrlQueryParameterNames,
} from "../recordedTransportUrl.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";
import type { LateLine, StatePlan } from "./environmentStateGate.js";
import type { ObservedEntity } from "./environmentStateMerge.js";
import {
  isProjectionParameter,
  projectsFields,
  type ReplayKey,
  type StateItemView,
  type StateListView,
  requestLine,
} from "./environmentStateRules.js";

const PAGING = new Set([
  "limit",
  "offset",
  "page",
  "per_page",
  "perpage",
  "page_size",
  "pagesize",
  "size",
  "start",
  "_start",
  "_end",
  "cursor",
  "pagenumber",
  "pageindex",
  "skip",
  "take",
  "top",
  "$top",
  "$skip",
]);

export interface LineShape {
  readonly entities: ReadonlyMap<string, string>;
  readonly carried: ReadonlySet<string>;
  readonly common: ReadonlySet<string> | undefined;
}

export const queryValues = (
  query: string | null | undefined,
): Map<string, string[]> => {
  const values = new Map<string, string[]>();
  for (const [name, value] of iterateUrlQueryParameters(query ?? "")) {
    appendToMapList(values, name, value);
  }
  return values;
};

export const shapesOtherwise = (query: string | null | undefined): boolean =>
  shapingNames(query).some((name) => !isProjectionParameter(name));

const shapingNames = (query: string | null | undefined): string[] =>
  [...new Set(parseUrlQueryParameterNames(query ?? ""))].filter(
    (name) => !PAGING.has(name.toLowerCase()),
  );

export const lineShapes = (
  entities: Iterable<ObservedEntity>,
  retain: (bytes: number) => void,
): Map<number, LineShape> => {
  const shapes = new Map<
    number,
    {
      entities: Map<string, string>;
      carried: Set<string>;
      common: Set<string> | undefined;
    }
  >();
  retain(ENTRY_BYTES);
  for (const entity of entities)
    for (const observation of entity.observations) {
      const members = Object.keys(observation.object);
      let shape = shapes.get(observation.ordinal);
      if (shape === undefined) {
        retain(ENTRY_BYTES * (4 + members.length));
        shape = { entities: new Map(), carried: new Set(), common: undefined };
        shapes.set(observation.ordinal, shape);
      }
      const key = JSON.stringify([entity.type, entity.collection, entity.id]);
      const signature = JSON.stringify([...members].sort(compare));
      if (!shape.entities.has(key))
        retain(ENTRY_BYTES + textBytes(key.length + signature.length));
      shape.entities.set(key, signature);
      for (const member of members)
        if (!shape.carried.has(member)) {
          retain(ENTRY_BYTES);
          shape.carried.add(member);
        }
      shape.common =
        shape.common === undefined
          ? new Set(members)
          : new Set(members.filter((member) => shape!.common!.has(member)));
    }
  return shapes;
};

const EMPTY: LineShape = {
  entities: new Map(),
  carried: new Set(),
  common: undefined,
};

const VARIANT_WORK_LIMIT = 1 << 24;

type LinesByEntity = ReadonlyMap<
  string,
  ReadonlyMap<string, readonly StateRecordFacts[]>
>;

const linesByEntity = (
  lines: readonly StateRecordFacts[],
  shape: (record: StateRecordFacts) => LineShape,
  retain: (bytes: number) => void,
): LinesByEntity => {
  const shown = new Map<string, Map<string, StateRecordFacts[]>>();
  for (const line of lines)
    for (const [key, members] of shape(line).entities) {
      retain(ENTRY_BYTES);
      const showing = shown.get(key) ?? new Map<string, StateRecordFacts[]>();
      shown.set(key, showing);
      appendToMapList(showing, members, line);
    }
  return shown;
};

const conflictingLines = (
  mine: LineShape,
  shown: LinesByEntity,
): Set<StateRecordFacts> => {
  const conflicting = new Set<StateRecordFacts>();
  for (const [key, members] of mine.entities)
    for (const [others, lines] of shown.get(key)!)
      if (others !== members) for (const line of lines) conflicting.add(line);
  return conflicting;
};

interface LineTotals {
  readonly names: Set<string>;
  readonly carried: Set<string>;
  common: Set<string> | undefined;
}

const noLines = (): LineTotals => ({
  names: new Set(),
  carried: new Set(),
  common: undefined,
});

const addLine = (
  totals: LineTotals,
  query: string | null | undefined,
  shape: Pick<LineShape, "carried" | "common">,
): void => {
  for (const name of shapingNames(query)) totals.names.add(name);
  for (const member of shape.carried) totals.carried.add(member);
  const { common } = shape;
  if (common !== undefined)
    totals.common =
      totals.common === undefined
        ? new Set(common)
        : new Set([...totals.common].filter((member) => common.has(member)));
};

const namesNewParameter = (
  query: string | null | undefined,
  totals: LineTotals,
): boolean => shapingNames(query).some((name) => !totals.names.has(name));

const showsOtherMembers = (
  shape: Pick<LineShape, "carried" | "common">,
  totals: LineTotals,
): boolean => {
  const { common } = shape;
  return (
    [...shape.carried].some((member) => !totals.carried.has(member)) ||
    (common !== undefined &&
      totals.common !== undefined &&
      [...totals.common].some((member) => !common.has(member)))
  );
};

interface BaseLines extends LineTotals {
  readonly lines: Set<StateRecordFacts>;
}

export const variantLines = (
  latest: readonly StateRecordFacts[],
  shapeOf: (record: StateRecordFacts) => LineShape | undefined,
  retain: (bytes: number) => void = () => undefined,
): StateRecordFacts[] => {
  if (latest.length < 2) return [];
  const shapes = new Map(
    latest.map((record) => [record, shapeOf(record) ?? EMPTY]),
  );
  const entities = [...shapes.values()].reduce(
    (sum, line) => sum + line.entities.size,
    0,
  );
  if (latest.length * (latest.length + entities) > VARIANT_WORK_LIMIT)
    return [];
  const shape = (record: StateRecordFacts): LineShape => shapes.get(record)!;
  const shown = linesByEntity(latest, shape, retain);
  const ranks = new Map(
    latest.map((record) => {
      const names = shapingNames(record.query).length;
      const agreeing =
        latest.length - 1 - conflictingLines(shape(record), shown).size;
      return [
        record,
        [
          names === 0 ? 0 : 1,
          projectsFields(record.query ?? undefined) ? 1 : 0,
          -agreeing,
          names,
          shape(record).carried.size,
        ],
      ];
    }),
  );
  const ordered = [...latest].sort((left, right) => {
    const [a, b] = [ranks.get(left)!, ranks.get(right)!];
    const differs = a.findIndex((value, index) => value !== b[index]);
    return differs === -1 ? 0 : a[differs]! - b[differs]!;
  });
  const base: BaseLines = { ...noLines(), lines: new Set() };
  const variants: StateRecordFacts[] = [];
  for (const record of ordered) {
    if (base.lines.size > 0 && isVariant(record, base, shape(record), shown))
      variants.push(record);
    else {
      base.lines.add(record);
      addLine(base, record.query, shape(record));
    }
  }
  return variants;
};

const isVariant = (
  record: StateRecordFacts,
  base: BaseLines,
  mine: LineShape,
  shown: LinesByEntity,
): boolean =>
  [...conflictingLines(mine, shown)].some((line) => base.lines.has(line)) ||
  (namesNewParameter(record.query, base) && showsOtherMembers(mine, base));

interface KeyBase {
  readonly values: ReadonlyMap<string, ReadonlySet<string>>;
  readonly everywhere: readonly string[];
}

const keyBase = (base: readonly (string | null | undefined)[]): KeyBase => {
  const baseValues = base.map(queryValues);
  const values = new Map<string, Set<string>>();
  for (const line of baseValues)
    for (const [name, given] of line) {
      const seen = values.get(name) ?? new Set<string>();
      values.set(name, seen);
      for (const value of given) seen.add(value);
    }
  const everywhere = [...values.keys()].filter(
    (name) =>
      !PAGING.has(name.toLowerCase()) &&
      baseValues.every((line) => line.has(name)),
  );
  return { values, everywhere };
};

export const replayKeys = (
  base: readonly (string | null | undefined)[],
  replayed: readonly (string | null | undefined)[],
  retain: (bytes: number) => void = () => undefined,
): ReplayKey[] => keysAgainst(keyBase(base), replayed, retain);

const keysAgainst = (
  { values: baseValues, everywhere }: KeyBase,
  replayed: readonly (string | null | undefined)[],
  retain: (bytes: number) => void,
): ReplayKey[] => {
  const keys = new Map<string, ReplayKey>();
  const add = (key: ReplayKey): void => {
    const id = JSON.stringify([
      key.name,
      key.value ?? null,
      key.absent ?? false,
    ]);
    if (keys.has(id)) return;
    retain(ENTRY_BYTES * 2 + textBytes(id.length));
    keys.set(id, key);
  };
  for (const query of replayed) {
    const values = queryValues(query);
    for (const [name, given] of values) {
      if (PAGING.has(name.toLowerCase())) continue;
      const seen = baseValues.get(name);
      const unseen = given.filter((value) => seen?.has(value) !== true);
      if (seen === undefined) add({ name });
      else for (const value of unseen) add({ name, value });
    }
    for (const name of everywhere)
      if (!values.has(name)) add({ name, absent: true });
  }
  return [...keys.values()].sort(
    (left, right) =>
      compare(left.name, right.name) ||
      compare(left.value ?? "", right.value ?? "") ||
      Number(left.absent ?? false) - Number(right.absent ?? false),
  );
};

const matchesReplayKey = (
  keys: readonly ReplayKey[],
  call: ReadonlyMap<string, readonly string[]>,
): boolean =>
  keys.some((key) =>
    key.absent === true
      ? !call.has(key.name)
      : key.value === undefined
        ? call.has(key.name)
        : call.get(key.name)?.includes(key.value) === true,
  );

const selectsOtherFields = (
  call: ReadonlyMap<string, readonly string[]>,
  checked: readonly (string | null | undefined)[],
  replayed: readonly (string | null | undefined)[],
): boolean => {
  // Keep only the requested values while scanning the recorded queries.
  const wanted = new Map<string, Set<string>>();
  for (const [name, values] of call)
    if (isProjectionParameter(name) && values.length > 0)
      wanted.set(name, new Set(values));
  for (const line of replayed)
    for (const [name, value] of iterateUrlQueryParameters(line ?? "", wanted))
      if (wanted.get(name)?.has(value)) return true;

  for (const [name, values] of wanted) {
    values.delete("*");
    if (values.size === 0) wanted.delete(name);
  }
  if (wanted.size === 0) return false;
  for (const line of checked) {
    for (const [name, value] of iterateUrlQueryParameters(line ?? "", wanted)) {
      const values = wanted.get(name);
      if (values?.delete(value) && values.size === 0) wanted.delete(name);
    }
    if (wanted.size === 0) return false;
  }
  return true;
};

export const replayReason = (
  view: Pick<
    StateItemView | StateListView,
    | "checked_record_ordinals"
    | "projected_record_ordinals"
    | "projected_query_keys"
  >,
  call: ReadonlyMap<string, readonly string[]>,
  queryOf: (ordinal: number) => string | null | undefined,
): "projection" | "variant" | undefined => {
  if (view.projected_record_ordinals === undefined) return undefined;
  if (
    [...call.keys()].some(isProjectionParameter) &&
    selectsOtherFields(
      call,
      view.checked_record_ordinals.map(queryOf),
      view.projected_record_ordinals.map(queryOf),
    )
  )
    return "projection";
  const matched = (view.projected_query_keys ?? []).filter(
    (key) =>
      (key.absent === true || !isProjectionParameter(key.name)) &&
      matchesReplayKey([key], call),
  );
  if (matched.length === 0) return undefined;
  return matched.some((key) => isProjectionParameter(key.name))
    ? "projection"
    : "variant";
};

const keyedVariants = (
  latest: readonly StateRecordFacts[],
  found: readonly StateRecordFacts[],
): StateRecordFacts[] => {
  if (found.length === 0) return [];
  const variant = new Set(found);
  const base = keyBase(
    latest.filter((record) => !variant.has(record)).map((line) => line.query),
  );
  return found.filter(
    (record) => keysAgainst(base, [record.query], () => undefined).length > 0,
  );
};

export const withoutVariants = (
  plan: StatePlan,
  facts: {
    readonly shapeOf: (record: StateRecordFacts) => LineShape | undefined;
    readonly queryOf: (ordinal: number) => string | null | undefined;
    readonly position: (ordinal: number) => number;
    readonly retain: (bytes: number) => void;
    readonly checkpoint: () => () => void;
  },
):
  | { readonly plan: StatePlan; readonly dropped: ReadonlySet<number> }
  | undefined => {
  const release = facts.checkpoint();
  const found = variantLines(plan.latest, facts.shapeOf, facts.retain);
  release();
  const variants = keyedVariants(plan.latest, found);
  const lines = new Set(variants.map(requestLine));
  const latest = plan.latest.filter(
    (record) => !lines.has(requestLine(record)),
  );
  const projected = [
    ...(plan.projected ?? []),
    ...lateReplays(plan.late ?? [], latest, facts.shapeOf),
  ];
  if (variants.length === 0 && projected.length === 0) return undefined;
  const replayed = [
    ...projected,
    ...variants.map((record) => record.ordinal),
  ].sort((left, right) => facts.position(left) - facts.position(right));
  const dropped = new Set(
    plan.recordings
      .filter((record) => lines.has(requestLine(record)))
      .map((record) => record.ordinal),
  );
  return {
    plan: {
      ...plan,
      recordings: plan.recordings.filter(
        (record) => !dropped.has(record.ordinal),
      ),
      latest,
      projected: replayed,
      projectedKeys: replayKeys(
        latest.map((record) => record.query),
        replayed.map(facts.queryOf),
        facts.retain,
      ),
    },
    dropped,
  };
};

const lateReplays = (
  late: readonly LateLine[],
  base: readonly StateRecordFacts[],
  shapeOf: (record: StateRecordFacts) => LineShape | undefined,
): number[] => {
  if (late.length === 0) return [];
  const totals = noLines();
  for (const record of base)
    addLine(totals, record.query, shapeOf(record) ?? EMPTY);
  return late.flatMap(({ record, members, projecting }) =>
    (projecting ||
      shapingNames(record.query).some(
        (name) => !isProjectionParameter(name) && !totals.names.has(name),
      )) &&
    showsOtherMembers({ carried: members, common: members }, totals)
      ? [record.ordinal]
      : [],
  );
};

export const dropObservations = (
  entities: Map<string, ObservedEntity>,
  dropped: ReadonlySet<number>,
): void => {
  for (const [key, entity] of entities) {
    const kept = entity.observations.filter(
      (observation) => !dropped.has(observation.ordinal),
    );
    if (kept.length === entity.observations.length) continue;
    if (kept.length === 0) {
      entities.delete(key);
      continue;
    }
    const first = kept.reduce((earliest, observation) =>
      observation.position < earliest.position ||
      (observation.position === earliest.position &&
        observation.index < earliest.index)
        ? observation
        : earliest,
    );
    entities.set(key, {
      ...entity,
      order: [first.position, first.index],
      observations: kept,
    });
  }
};

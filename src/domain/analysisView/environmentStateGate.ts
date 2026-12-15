import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import { identifierWords } from "./environmentStateWords.js";
import type { JsonValue } from "../jsonValue.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import {
  ownMember,
  at,
  collectionPathOf,
  isObject,
  lastSegmentValue,
  listItems,
  markedDeleted,
  renderStateEntity,
  renderStateList,
  same,
  scalarText,
  type JsonObject,
  type ListedIds,
  type RecordedViewReason,
  type ReplayKey,
  type StateEntity,
  type StateItemView,
  type StateToolFacts,
  type StateView,
} from "./environmentStateRules.js";
import { counterPath } from "./environmentStateCounters.js";
import {
  evaluateQuery,
  learnQuery,
  lineChoices,
  queryTotalCount,
  renderQueryList,
  type ListQuery,
  type QueryLine,
} from "./environmentStateListQuery.js";
import { singleQueryValues } from "../recordedTransportUrl.js";
import { ClockSpellings } from "./environmentStateViewSpellings.js";
import {
  declaredMembers,
  mintedEnvelope,
  mintedFor,
  type MintedMembers,
} from "./environmentStateResponseMembers.js";
import { itemTotals, listFacts } from "./environmentStateListFacts.js";
import {
  isPostgrestTablePath,
  postgrestObservedType,
  type PostgrestObservedType,
  parsePostgrestFilter,
  parsePostgrestOrder,
} from "./postgrestQuery.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";

/** A successful item read first recorded after the initial reads, with the members its object carries. */
export interface LateLine {
  readonly record: StateRecordFacts;
  readonly members: ReadonlySet<string>;
  /** Whether it asks for some fields (`fields`, `select`, …). */
  readonly projecting: boolean;
}

/** A read tool whose recordings locate entities of one type at one pointer. */
export interface StatePlan {
  readonly tool: StateToolFacts;
  readonly item: boolean;
  readonly type: string;
  readonly pointer: string;
  /** Successful init recordings in timeline order. */
  readonly recordings: readonly StateRecordFacts[];
  /** The latest of them per request line, in timeline order. */
  readonly latest: readonly StateRecordFacts[];
  /** Reads left to replay: item reads that asked for some fields only, and representation variants. */
  readonly projected?: readonly number[];
  /** Item lines first recorded after the initial reads whose identity they show, decided against the lines left once variants are dropped. */
  readonly late?: readonly LateLine[];
  /** The members later plain item reads show of the entity they name. */
  readonly laterFields?: readonly string[];
  /** The member the tool's reads set `true` on an entity the application soft-deleted. */
  readonly deletedFlag?: StateItemView["deleted_flag"];
  /** The query keys that pick calls of the replayed reads out. */
  readonly projectedKeys?: readonly ReplayKey[];
}

/** A view's replayed reads and their keys, when it has any. */
const replayedReads = (
  plan: StatePlan,
): Pick<StateItemView, "projected_record_ordinals" | "projected_query_keys"> =>
  plan.projected === undefined || plan.projected.length === 0
    ? {}
    : {
        projected_record_ordinals: [...plan.projected],
        ...(plan.projectedKeys === undefined || plan.projectedKeys.length === 0
          ? {}
          : { projected_query_keys: [...plan.projectedKeys] }),
      };

/** What the gate reads from an extraction; `withBody` drops each body's temporary work after `use`. */
export interface StateGateContext {
  readonly withBody: <T>(
    ordinal: number,
    use: (body: JsonValue | undefined) => T,
  ) => T;
  readonly retain: (bytes: number) => void;
  readonly entity: (
    type: string,
    collection: string,
    id: string,
  ) => StateEntity | undefined;
  readonly inCollection: (type: string, collection: string) => StateEntity[];
  /** Every field an initial entity of the type holds, from any view. */
  readonly heldFields?: (type: string) => ReadonlySet<string>;
  readonly volatileOf: (type: string) => ReadonlySet<string>;
  readonly idField: (type: string) => string;
  /** Query string for a successful tool recording, used to register PostgREST filters seen on later usable reads. */
  readonly queryOf?: (ordinal: number) => string | undefined;
  /** By path, the top-level members each response there mints; views of other paths keep them. */
  readonly minted: MintedMembers;
}

/** Ordered key union and always-present keys, grown one object at a time. */
class FieldUnion {
  readonly fields: string[] = [];
  /** Membership beside the ordered list, so a wide object is not scanned per key. */
  readonly #seen = new Set<string>();
  #required: Set<string> | undefined;

  add(object: JsonObject): void {
    for (const key of Object.keys(object)) this.note(key);
    const keys = new Set(Object.keys(object));
    this.#required =
      this.#required === undefined
        ? keys
        : new Set([...this.#required].filter((key) => keys.has(key)));
  }

  /** Add a field some object showed without changing which fields every object carries. */
  note(key: string): void {
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.fields.push(key);
  }

  get required(): string[] {
    return this.fields.filter((key) => this.#required?.has(key) === true);
  }

  /** Retained bytes of the field lists a plan keeps. */
  get bytes(): number {
    return this.fields.reduce(
      (sum, name) => sum + ENTRY_BYTES * 2 + textBytes(name.length) * 2,
      ENTRY_BYTES * 2,
    );
  }
}

const recorded = (plan: StatePlan, reason: RecordedViewReason): StateView => ({
  tool: plan.tool.name,
  shape: "recorded",
  reason,
});

/** Why one latest item recording does not render from the shared envelope and the entity's state, if it does not. */
const itemMismatch = (
  context: StateGateContext,
  plan: StatePlan,
  check: {
    readonly view: { readonly tool: string; readonly fields: string[] };
    readonly envelope: { skeleton?: string; members?: string[] };
    readonly spellings: ClockSpellings;
    readonly minted: ReadonlySet<string>;
  },
  record: StateRecordFacts,
): RecordedViewReason | undefined => {
  const { view, envelope } = check;
  const entity = context.entity(
    plan.type,
    collectionPathOf(record, true),
    lastSegmentValue(record.path),
  );
  return context.withBody(record.ordinal, (body) => {
    const object = body === undefined ? undefined : at(body, plan.pointer);
    if (entity === undefined || body === undefined || !isObject(object))
      return "fields-differ";
    const { skeleton, members } = mintedEnvelope(
      body,
      plan.pointer,
      check.minted,
    );
    if (envelope.skeleton === undefined) {
      context.retain(textBytes(skeleton.length));
      envelope.skeleton = skeleton;
      envelope.members = members;
    }
    if (skeleton !== envelope.skeleton) return "envelope-varies";
    check.spellings.note(entity.fields, object);
    const shown = renderStateEntity(
      entity,
      view,
      context.volatileOf(plan.type),
      object,
    );
    return same(shown, object) ? undefined : "fields-differ";
  });
};

/** An item plan must reproduce each latest recording from the first one's envelope and the entity's state. */
export const checkItemPlan = (
  context: StateGateContext,
  plan: StatePlan,
): StateView => {
  const union = new FieldUnion();
  for (const record of plan.latest)
    context.withBody(record.ordinal, (body) => {
      const object = body === undefined ? undefined : at(body, plan.pointer);
      if (isObject(object)) union.add(object);
    });
  // A field only later reads show, which no initial entity holds, is the view's too.
  const held = context.heldFields?.(plan.type);
  if (held !== undefined)
    for (const member of plan.laterFields ?? [])
      if (!held.has(member)) union.note(member);
  context.retain(union.bytes);
  const view = { tool: plan.tool.name, fields: union.fields };
  const envelope: { skeleton?: string; members?: string[] } = {};
  const spellings = new ClockSpellings(context.retain);
  const minted = mintedFor(context.minted, plan.latest);
  for (const record of plan.latest) {
    const reason = itemMismatch(
      context,
      plan,
      { view, envelope, spellings, minted },
      record,
    );
    if (reason !== undefined) return recorded(plan, reason);
  }
  return {
    tool: plan.tool.name,
    shape: "item",
    type: plan.type,
    pointer: plan.pointer,
    fields: union.fields,
    required_fields: union.required,
    envelope_ordinal: plan.latest[0]!.ordinal,
    ...(plan.deletedFlag === undefined
      ? {}
      : { deleted_flag: plan.deletedFlag }),
    ...declaredMembers(envelope.members, context.retain),
    checked_record_ordinals: plan.latest.map((record) => record.ordinal),
    ...replayedReads(plan),
    ...spellings.view,
  };
};

/** Supplement a PostgREST table view's query model with column filters/sort observed on later calls of the same tool; write simulation still verifies every later read against live state. */
const postgrestLaterParameters = (
  context: StateGateContext,
  plan: StatePlan,
  fields: readonly string[],
  existing: Readonly<Record<string, ListQuery["parameters"][string]>>,
): Record<string, ListQuery["parameters"][string]> => {
  if (!isPostgrestTablePath(plan.type) || context.queryOf === undefined)
    return {};
  const fieldSet = new Set(fields);
  const added: Record<string, ListQuery["parameters"][string]> = {};
  for (const ordinal of plan.tool.record_ordinals) {
    if (
      !context.withBody(
        ordinal,
        (body) =>
          body !== undefined && listItems(body, plan.pointer) !== undefined,
      )
    )
      continue;
    const values = singleQueryValues(context.queryOf(ordinal));
    if (values === undefined) continue;
    for (const [name, value] of values) {
      if (Object.hasOwn(existing, name) || Object.hasOwn(added, name)) continue;
      if (name === "select" && value === "*") {
        added[name] = { role: "inert", values: ["*"] };
      } else if (name === "order" && parsePostgrestOrder(value) !== undefined) {
        added[name] = { role: "sort", syntax: "postgrest" };
      } else if (
        fieldSet.has(name) &&
        parsePostgrestFilter(value) !== undefined
      ) {
        added[name] = { role: "filter", field: name, syntax: "postgrest" };
      }
    }
  }
  return added;
};

/** Keep initial type evidence with a query, independent of mutable row membership. */
const retainPostgrestTypes = (
  context: StateGateContext,
  plan: StatePlan,
  parameters: ListQuery["parameters"],
): ListQuery["parameters"] => {
  const fields = new Map<string, Set<PostgrestObservedType>>();
  for (const parameter of Object.values(parameters)) {
    if (parameter.role === "filter" && parameter.syntax === "postgrest")
      fields.set(parameter.field, new Set());
  }
  if (fields.size === 0) return parameters;
  const collections = new Set(
    plan.latest.map((record) => collectionPathOf(record, false)),
  );
  for (const collection of collections)
    for (const entity of context.inCollection(plan.type, collection))
      for (const [field, types] of fields) {
        const type = postgrestObservedType(ownMember(entity.fields, field));
        if (type !== undefined) types.add(type);
      }
  return Object.fromEntries(
    Object.entries(parameters).map(([name, parameter]) => {
      if (parameter.role !== "filter" || parameter.syntax !== "postgrest")
        return [name, parameter];
      const types = [...fields.get(parameter.field)!].sort(compare);
      context.retain(ENTRY_BYTES * (types.length + 1));
      return [name, { ...parameter, observed_types: types }];
    }),
  );
};

/** The query that lines which are not whole follow, with the item totals that count its matches before paging. */
const listQuery = (
  context: StateGateContext,
  plan: StatePlan,
  whole: ReadonlySet<number>,
  fields: readonly string[],
): ListQuery | undefined => {
  const field = context.idField(plan.type);
  const lines: QueryLine[] = [];
  const counts = new Map<number, [string, number][]>();
  for (const record of plan.latest) {
    const values = whole.has(record.ordinal)
      ? undefined
      : singleQueryValues(record.query);
    if (values === undefined || values.size === 0) continue;
    context.withBody(record.ordinal, (body) => {
      const items =
        body === undefined ? undefined : listItems(body, plan.pointer);
      if (body === undefined || items === undefined) return;
      const choices = lineChoices(
        values,
        items,
        isPostgrestTablePath(plan.type),
      );
      context.retain(ENTRY_BYTES * (items.length + choices.length * 4 + 2));
      lines.push({
        ordinal: record.ordinal,
        values,
        choices,
        listed: items.map((item) => scalarText(ownMember(item, field)) ?? ""),
        entities: context.inCollection(
          plan.type,
          collectionPathOf(record, false),
        ),
      });
      const parent = plan.pointer === "" || !isObject(body) ? {} : body;
      counts.set(
        record.ordinal,
        itemTotals(parent, plan.pointer).flatMap(
          ([name, value]): [string, number][] => {
            const count = queryTotalCount(value);
            return count === undefined ? [] : [[name, count]];
          },
        ),
      );
    });
  }
  const learned = learnQuery(lines);
  const postgrestExtras = postgrestLaterParameters(
    context,
    plan,
    fields,
    learned?.parameters ?? {},
  );
  if (learned === undefined) {
    if (Object.keys(postgrestExtras).length === 0) return undefined;
    return {
      parameters: retainPostgrestTypes(context, plan, postgrestExtras),
      record_ordinals: [],
      totals: [],
    };
  }
  // Totals count every match on each line the query answers; a `number`-of-items member counts the page.
  const totals = new Set<string>();
  const contradicted = new Set<string>();
  const answered = new Set(learned.record_ordinals);
  for (const line of lines) {
    if (!answered.has(line.ordinal)) continue;
    const { total } = evaluateQuery(
      learned.parameters,
      line.values,
      line.entities,
    )!;
    // Absence says nothing about another envelope's counter. Only a present
    // count that disagrees invalidates the shared total interpretation.
    for (const [name, count] of counts.get(line.ordinal) ?? []) {
      if (identifierWords(counterPath(name).at(-1)!).includes("number"))
        continue;
      if (count === total) totals.add(name);
      else contradicted.add(name);
    }
  }
  return {
    parameters: retainPostgrestTypes(context, plan, {
      ...postgrestExtras,
      ...learned.parameters,
    }),
    record_ordinals: learned.record_ordinals,
    totals: [...totals].filter((name) => !contradicted.has(name)).sort(compare),
  };
};

/** Whether one latest list recording renders from its own envelope and the state: the whole collection, the query's matches, or the listed entities. */
const listReproduces = (
  context: StateGateContext,
  plan: StatePlan,
  check: {
    readonly view: {
      readonly tool: string;
      readonly fields: string[];
      readonly pointer: string;
      readonly counters: string[];
      readonly listed_ids: ListedIds[];
      readonly whole: ReadonlySet<number>;
      readonly query: ListQuery | undefined;
    };
    readonly queried: ReadonlySet<number>;
    readonly spellings?: ClockSpellings;
  },
  record: StateRecordFacts,
): boolean => {
  const { view, queried, spellings } = check;
  const field = context.idField(plan.type);
  const collection = collectionPathOf(record, false);
  return context.withBody(record.ordinal, (body) => {
    const items =
      body === undefined ? undefined : listItems(body, plan.pointer);
    if (body === undefined || items === undefined) return false;
    const observed = new Map(
      items.map((item) => [scalarText(ownMember(item, field)) ?? "", item]),
    );
    const computed =
      view.query !== undefined && queried.has(record.ordinal)
        ? evaluateQuery(
            view.query.parameters,
            singleQueryValues(record.query) ?? new Map(),
            context.inCollection(plan.type, collection),
          )
        : undefined;
    const members = view.whole.has(record.ordinal)
      ? context.inCollection(plan.type, collection)
      : (computed?.page ??
        items.flatMap((item) => {
          const entity = context.entity(
            plan.type,
            collection,
            scalarText(ownMember(item, field)) ?? "",
          );
          return entity === undefined || markedDeleted(entity.fields)
            ? []
            : [entity];
        }));
    const rendered = members.map((entity) => {
      const item = observed.get(entity.id);
      if (item !== undefined) spellings?.note(entity.fields, item);
      return renderStateEntity(
        entity,
        view,
        context.volatileOf(plan.type),
        item,
      );
    });
    const answer =
      view.query === undefined ||
      (computed === undefined && !view.whole.has(record.ordinal))
        ? renderStateList(view, body, rendered)
        : renderQueryList(
            { ...view, query: view.query },
            body,
            rendered,
            computed?.total ?? rendered.length,
          );
    return same(answer, body);
  });
};

/** A list plan must reproduce each latest recording from its own envelope and the listed entities' state. */
export const checkListPlan = (
  context: StateGateContext,
  plan: StatePlan,
): StateView => {
  const union = new FieldUnion();
  const { whole, counters, minted, listedIds } = listFacts(
    context,
    plan,
    union,
  );
  context.retain(union.bytes);
  const base = {
    tool: plan.tool.name,
    fields: union.fields,
    pointer: plan.pointer,
    counters,
    listed_ids: listedIds,
    whole,
  };
  let query = listQuery(context, plan, whole, union.fields);
  const queried = new Set(query?.record_ordinals);
  // A line the query explains but whose envelope or fields the state does not reproduce keeps its recorded members.
  if (query !== undefined && queried.size > 0) {
    const check = { view: { ...base, query }, queried };
    for (const record of plan.latest)
      if (
        queried.has(record.ordinal) &&
        !listReproduces(context, plan, check, record)
      )
        queried.delete(record.ordinal);
    query =
      queried.size === 0
        ? undefined
        : { ...query, record_ordinals: [...queried] };
  }
  const view = { ...base, query };
  const all = plan.latest.every((record) => whole.has(record.ordinal));
  const spellings = new ClockSpellings(context.retain);
  const check = { view, queried, spellings };
  if (
    !plan.latest.every((record) => listReproduces(context, plan, check, record))
  )
    return recorded(plan, "list-differs");
  return {
    tool: plan.tool.name,
    shape: "list",
    type: plan.type,
    pointer: plan.pointer,
    fields: union.fields,
    required_fields: union.required,
    membership: all ? "all" : "recorded",
    ...(all || whole.size === 0
      ? {}
      : {
          all_record_ordinals: plan.latest
            .map((record) => record.ordinal)
            .filter((ordinal) => whole.has(ordinal)),
        }),
    counters,
    ...(listedIds.length === 0 ? {} : { listed_ids: listedIds }),
    ...(query === undefined ? {} : { query }),
    ...declaredMembers(minted, context.retain),
    checked_record_ordinals: plan.latest.map((record) => record.ordinal),
    ...replayedReads(plan),
    ...spellings.view,
  };
};

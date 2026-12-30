import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import { ServedOrder } from "../environment/environmentStateWriteOrder.js";
import type { JsonValue } from "../jsonValue.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import {
  environmentCollectionKey,
  environmentEntityKey,
} from "../environment/environmentStateIdentity.js";
import {
  succeeded,
  ownMember,
  at,
  decodedSegment,
  deletedFlag,
  isObject,
  listItems,
  listsAll,
  markedDeleted,
  missingRequiredFields,
  pathSegmentMatches,
  renderStateEntity,
  renderStateList,
  replaceAt,
  same,
  scalarText,
  type JsonObject,
  type StateDocument,
  type StateEntity,
  type StateItemView,
  type StateListView,
  type StateView,
  segmentsOf,
} from "./environmentStateRules.js";
import { pageBound } from "./environmentStatePaging.js";
import { answerQuery, renderQueryList } from "./environmentStateListQuery.js";
import { singleQueryValues } from "../recordedTransportUrl.js";
import type { ServedLine } from "./environmentStateCheckedLines.js";
import { insertIndex } from "./environmentStateWriteExplain.js";
import type { InsertRule } from "./environmentStateWriteRules.js";
import { withoutMembers } from "./environmentStateResponseMembers.js";

export const entityTarget = (type: string, collection: string, id: string) =>
  `e${environmentEntityKey(type, collection, id)}`;
export const collectionTarget = (type: string, collection: string) =>
  `c${environmentCollectionKey(type, collection)}`;
export const documentTarget = (tool: string) => `d${compositeKey([tool])}`;

interface RemovedTarget {
  readonly type: string;
  readonly collection: string;
  readonly id: string;
}

export interface PendingWrite {
  readonly target: string;
  readonly before: JsonObject | null;
}

export class SimulatedState {
  readonly #entities = new Map<string, StateEntity>();
  readonly #collections = new Map<string, string[]>();
  readonly #documents = new Map<string, JsonValue>();
  readonly #removed: StateEntity[] = [];
  readonly #served = new ServedOrder();
  readonly #named = new Map<string, Set<string>>();
  #sortOf: (type: string) => InsertRule | undefined = () => undefined;
  readonly #prior = new Map<string, JsonObject | null>();

  constructor(
    entities: readonly StateEntity[],
    documents: readonly StateDocument[],
  ) {
    const keys: string[] = [];
    for (const entity of entities) {
      if (markedDeleted(entity.fields)) this.#removed.push(entity);
      else {
        keys.push(this.#put(entity, undefined, true));
      }
    }
    this.#served.reset(keys);
    for (const document of documents)
      this.#documents.set(document.tool, document.value);
  }

  entity(
    type: string,
    collection: string,
    id: string,
  ): StateEntity | undefined {
    return this.#entities.get(entityTarget(type, collection, id));
  }

  members(type: string, collection: string): StateEntity[] {
    return (
      this.#collections.get(collectionTarget(type, collection)) ?? []
    ).map((key) => this.#entities.get(key)!);
  }

  ofType(type: string): StateEntity[] {
    return this.#served.keys
      .map((key) => this.#entities.get(key)!)
      .filter((entity) => entity.type === type);
  }

  named(id: string): StateEntity[] {
    return [...(this.#named.get(id) ?? [])].map((key) =>
      this.#entities.get(key)!,
    );
  }

  knownCollections(type: string): readonly string[] {
    return this.#served.known(type);
  }

  keepSorted(sortOf: (type: string) => InsertRule | undefined): void {
    this.#sortOf = sortOf;
  }

  put(entity: StateEntity, index?: number): void {
    this.#put(entity, index, false);
  }

  #put(
    entity: StateEntity,
    index: number | undefined,
    initial: boolean,
  ): string {
    const key = entityTarget(entity.type, entity.collection, entity.id);
    const held = this.#entities.get(key);
    if (!this.#prior.has(key)) this.#prior.set(key, held?.fields ?? null);
    this.#entities.set(key, entity);
    if (held !== undefined) {
      this.#resort(held, entity);
      return key;
    }
    this.#named.set(
      entity.id,
      (this.#named.get(entity.id) ?? new Set()).add(key),
    );
    const collection = collectionTarget(entity.type, entity.collection);
    const order = this.#collections.get(collection) ?? [];
    const at = index ?? order.length;
    if (!initial) this.#served.place(key, order, at);
    order.splice(at, 0, key);
    this.#collections.set(collection, order);
    this.#served.remember(entity.type, entity.collection);
    return key;
  }

  track(): void {
    this.#prior.clear();
  }

  priorFields(key: string): JsonObject | null | undefined {
    return this.#prior.get(key);
  }

  replayedOrder(
    type: string,
    collection: string,
    rule: Extract<InsertRule, { rule: "sorted" }>,
    writes: readonly PendingWrite[],
  ): string[] | undefined {
    const before =
      this.#collections.get(collectionTarget(type, collection)) ?? [];
    const held = new Set(before);
    const ours = writes.filter((write) => held.has(write.target));
    const first = new Map<string, JsonObject | null>();
    for (const write of ours)
      if (!first.has(write.target)) first.set(write.target, write.before);
    const order = before
      .filter((key) => first.get(key) !== null)
      .map((key) => ({
        key,
        fields: first.get(key) ?? this.#entities.get(key)!.fields,
      }));
    const nextBefore: (JsonObject | null | undefined)[] = Array(ours.length);
    const seenLater = new Map<string, JsonObject | null>();
    for (let index = ours.length - 1; index >= 0; index -= 1) {
      const write = ours[index]!;
      nextBefore[index] = seenLater.get(write.target);
      seenLater.set(write.target, write.before);
    }
    for (let index = 0; index < ours.length; index += 1) {
      const { target: key, before: prior } = ours[index]!;
      const fields = nextBefore[index] ?? this.#entities.get(key)!.fields;
      const at = order.findIndex((member) => member.key === key);
      if ((prior === null) !== at < 0) continue;
      if (at >= 0) order.splice(at, 1);
      const moved =
        prior === null ||
        !same(ownMember(prior, rule.field), ownMember(fields, rule.field));
      order.splice(
        moved
          ? insertIndex(
              rule,
              order.map((member) => member.fields),
              fields,
            )
          : at,
        0,
        { key, fields },
      );
    }
    return order.length === before.length
      ? order.map((member) => member.key)
      : undefined;
  }

  replay(
    type: string,
    collection: string,
    rule: Extract<InsertRule, { rule: "sorted" }>,
    writes: readonly PendingWrite[],
  ): string[] {
    const before =
      this.#collections.get(collectionTarget(type, collection)) ?? [];
    const order = this.replayedOrder(type, collection, rule, writes);
    if (order !== undefined) this.restore(type, collection, order);
    return before;
  }

  restore(type: string, collection: string, keys: readonly string[]): void {
    this.#served.arrange(keys);
    this.#collections.set(collectionTarget(type, collection), [...keys]);
  }

  #resort(before: StateEntity, after: StateEntity): void {
    const rule = this.#sortOf(after.type);
    if (
      rule?.rule !== "sorted" ||
      same(
        ownMember(before.fields, rule.field),
        ownMember(after.fields, rule.field),
      )
    )
      return;
    const key = entityTarget(after.type, after.collection, after.id);
    const collection = collectionTarget(after.type, after.collection);
    const others = (this.#collections.get(collection) ?? []).filter(
      (member) => member !== key,
    );
    if (others.length === 0) return;
    const at = insertIndex(
      rule,
      others.map((member) => this.#entities.get(member)!.fields),
      after.fields,
    );
    this.#served.remove(key);
    this.#served.place(key, others, at);
    others.splice(at, 0, key);
    this.#collections.set(collection, others);
  }

  remove(entity: StateEntity): void {
    const key = entityTarget(entity.type, entity.collection, entity.id);
    this.#entities.delete(key);
    this.#named.get(entity.id)?.delete(key);
    this.#served.remove(key);
    const collection = collectionTarget(entity.type, entity.collection);
    const order = this.#collections.get(collection) ?? [];
    this.#collections.set(
      collection,
      order.filter((member) => member !== key),
    );
    const index = this.#removed.findIndex(
      (target) =>
        target.type === entity.type &&
        target.collection === entity.collection &&
        target.id === entity.id,
    );
    if (index >= 0) this.#removed.splice(index, 1);
    this.#removed.push(entity);
  }

  deleted(
    type: string,
    collection: string,
    id: string,
  ): StateEntity | undefined {
    return this.#removed.find(
      (entity) =>
        entity.type === type &&
        entity.collection === collection &&
        entity.id === id,
    );
  }

  removedTargets(type: string): readonly RemovedTarget[] {
    return this.#removed.filter(
      (target) =>
        target.type === type &&
        !this.#entities.has(entityTarget(type, target.collection, target.id)),
    );
  }

  reinsert(
    type: string,
    collection: string,
    entities: readonly StateEntity[],
    rule: InsertRule,
  ): void {
    for (const entity of entities) this.remove(entity);
    for (const entity of entities) {
      const order = this.members(type, collection).map(
        (member) => member.fields,
      );
      this.put(entity, insertIndex(rule, order, entity.fields));
    }
  }

  document(tool: string): JsonValue | undefined {
    return this.#documents.get(tool);
  }

  setDocument(tool: string, value: JsonValue): void {
    this.#documents.set(tool, value);
  }
}

export const isAbsence = (status: number | null): boolean =>
  status === 400 || status === 404 || status === 410;

export const withBodies = <T>(
  withBody: <U>(ordinal: number, use: (body: JsonValue | undefined) => U) => U,
  ordinals: { readonly base: number; readonly read: number },
  use: (base: JsonValue | undefined, body: JsonValue | undefined) => T,
): T => {
  const { base, read } = ordinals;
  return base === read
    ? withBody(read, (body) => use(body, body))
    : withBody(base, (served) => withBody(read, (body) => use(served, body)));
};

export interface CheckOutcome {
  readonly pass: boolean;
  readonly positional?: ReadonlySet<string>;
  readonly unordered?: true;
  readonly targets: readonly string[];
  readonly unheld: readonly string[];
  readonly differing?: readonly string[];
  readonly omitted?: readonly string[];
}

export const showsPlacement = (
  view: StateView,
  outcome: Pick<CheckOutcome, "positional" | "unordered">,
  inserted: ReadonlyMap<string, string>,
  tool: string,
): boolean =>
  view.shape === "list" &&
  outcome.unordered !== true &&
  (outcome.positional === undefined ||
    [...inserted].some(
      ([target, create]) => create === tool && outcome.positional!.has(target),
    ));

export interface ReadBodies {
  readonly body: JsonValue | undefined;
  readonly base: JsonValue | undefined;
  readonly volatile: ReadonlySet<string>;
}

const segmentMatch = (
  held: readonly string[],
  read: readonly string[],
): number | undefined => {
  if (held.length !== read.length) return undefined;
  let verbatim = 0;
  for (const [index, segment] of held.entries()) {
    const value = read[index]!;
    if (segment === value) verbatim += 1;
    else if (!pathSegmentMatches(segment, value)) return undefined;
  }
  return verbatim;
};

const matchingTarget = (
  path: {
    readonly read: readonly string[];
    readonly ids: readonly string[];
    readonly written: string;
  },
  collections: () => readonly string[],
  held: (collection: string, id: string) => boolean,
): { readonly collection: string; readonly id: string } | undefined => {
  for (const id of path.ids)
    if (held(path.written, id)) return { collection: path.written, id };
  const ranked = [...new Set(collections())]
    .flatMap((collection) => {
      const verbatim = segmentMatch(segmentsOf(collection), path.read);
      return verbatim === undefined ? [] : [{ collection, verbatim }];
    })
    .sort((left, right) => right.verbatim - left.verbatim);
  for (const { collection } of ranked)
    for (const id of path.ids)
      if (held(collection, id)) return { collection, id };
  return undefined;
};

export const itemTarget = (
  state: SimulatedState,
  type: string,
  record: Pick<StateRecordFacts, "path">,
): { readonly collection: string; readonly id: string } => {
  const read = segmentsOf(record.path);
  const raw = read.pop() ?? "";
  return targetFrom(state, type, {
    read,
    ids: [...new Set([decodedSegment(raw), raw])],
    written: `/${read.join("/")}`,
  });
};

export const bodyTarget = (
  state: SimulatedState,
  type: string,
  read: readonly string[],
  id: string,
): { readonly collection: string; readonly id: string } =>
  targetFrom(state, type, { read, ids: [id], written: `/${read.join("/")}` });

const targetFrom = (
  state: SimulatedState,
  type: string,
  path: {
    readonly read: readonly string[];
    readonly ids: readonly string[];
    readonly written: string;
  },
): { readonly collection: string; readonly id: string } => {
  const live = matchingTarget(
    path,
    () => state.ofType(type).map((entity) => entity.collection),
    (collection, id) => state.entity(type, collection, id) !== undefined,
  );
  if (live !== undefined) return live;
  const removed = state.removedTargets(type);
  return (
    matchingTarget(
      path,
      () => removed.map((target) => target.collection),
      (collection, id) =>
        removed.some(
          (target) => target.collection === collection && target.id === id,
        ),
    ) ?? { collection: path.written, id: path.ids[0]! }
  );
};

export const heldCollection = (
  state: SimulatedState,
  type: string,
  path: string,
): string => {
  const read = segmentsOf(path);
  let held: string | undefined;
  let verbatim = -1;
  for (const collection of new Set(
    state.ofType(type).map((entity) => entity.collection),
  )) {
    const matched = segmentMatch(segmentsOf(collection), read);
    if (matched !== undefined && matched > verbatim) {
      held = collection;
      verbatim = matched;
    }
  }
  return held ?? `/${read.join("/")}`;
};

export const checkItemRead = (
  state: SimulatedState,
  view: StateItemView,
  record: StateRecordFacts,
  check: ReadBodies,
): CheckOutcome | undefined => {
  const { collection, id } = itemTarget(state, view.type, record);
  const entity = state.entity(view.type, collection, id);
  const targets = [entityTarget(view.type, collection, id)];
  if (isAbsence(record.status) || (succeeded(record) && check.body === null))
    return { pass: entity === undefined, targets, unheld: [] };
  if (!succeeded(record) || check.base === undefined) return undefined;
  const object =
    check.body === undefined ? undefined : at(check.body, view.pointer);
  if (!isObject(object))
    return check.body === undefined || entity === undefined
      ? undefined
      : { pass: false, targets, unheld: [] };
  const flag = deletedFlag(object);
  if (flag !== undefined) {
    const removed = state.deleted(view.type, collection, id);
    if (entity !== undefined) return { pass: false, targets, unheld: [] };
    if (removed === undefined) return { pass: true, targets, unheld: [] };
    const deleted = { ...removed, fields: { ...removed.fields, [flag]: true } };
    const shown = renderStateEntity(deleted, view, check.volatile, object);
    return {
      pass: same(replaceAt(check.base, view.pointer, shown), check.body),
      targets,
      unheld: [],
    };
  }
  if (entity === undefined) return { pass: false, targets, unheld: targets };
  if (missingRequiredFields(entity, view, check.volatile).length > 0)
    return { pass: false, targets, unheld: [] };
  const shown = renderStateEntity(entity, view, check.volatile, object);
  return {
    pass: same(replaceAt(check.base, view.pointer, shown), check.body),
    targets,
    unheld: [],
  };
};

interface ListBodies {
  readonly body: JsonValue;
  readonly base: JsonValue;
  readonly items: readonly JsonObject[];
  readonly baseItems: readonly JsonObject[];
  readonly idField: string;
  readonly volatile: ReadonlySet<string>;
  readonly collection: string;
}

const listCheck = (
  view: StateListView,
  check: ListBodies,
  members: readonly StateEntity[],
  total: number | undefined,
): Pick<CheckOutcome, "pass" | "differing"> => {
  if (
    members.some(
      (entity) =>
        missingRequiredFields(entity, view, check.volatile).length > 0,
    )
  )
    return { pass: false };
  const observed = new Map(
    check.items.map((item) => [
      scalarText(ownMember(item, check.idField)) ?? "",
      item,
    ]),
  );
  const rendered = members.map((entity) =>
    renderStateEntity(entity, view, check.volatile, observed.get(entity.id)),
  );
  const render = (items: readonly JsonObject[]): JsonValue =>
    view.query === undefined || total === undefined
      ? renderStateList(view, check.base, items)
      : renderQueryList(
          { ...view, query: view.query },
          check.base,
          items,
          total,
        );
  if (same(render(rendered), check.body)) return { pass: true };
  const differs = members.filter((entity, index) => {
    const item = observed.get(entity.id);
    return item !== undefined && !same(rendered[index], item);
  });
  const patched = rendered.map(
    (item, index) => observed.get(members[index]!.id) ?? item,
  );
  return differs.length > 0 && same(render(patched), check.body)
    ? {
        pass: false,
        differing: differs.map((entity) =>
          entityTarget(view.type, check.collection, entity.id),
        ),
      }
    : { pass: false };
};

const listedTargets = (
  state: SimulatedState,
  view: StateListView,
  check: ListBodies,
): { readonly targets: string[]; readonly unheld: string[] } => {
  const targets: string[] = [];
  const unheld: string[] = [];
  const ids = [...check.baseItems, ...check.items].map(
    (item) => scalarText(ownMember(item, check.idField)) ?? "",
  );
  for (const id of new Set(ids))
    (state.entity(view.type, check.collection, id) === undefined
      ? unheld
      : targets
    ).push(entityTarget(view.type, check.collection, id));
  return { targets, unheld };
};

const checkQueryList = (
  state: SimulatedState,
  view: StateListView,
  check: ListBodies,
  values: ReadonlyMap<string, string>,
): CheckOutcome | undefined => {
  const { collection } = check;
  const result = answerQuery(
    view.query!,
    values,
    state.members(view.type, collection),
  );
  if (result === undefined) return undefined;
  const outcome = listCheck(view, check, result.page, result.total);
  return {
    ...outcome,
    ...(result.positional === "all" && result.total > 1
      ? {}
      : {
          positional: new Set(
            (result.positional === "all" ? [] : result.positional).map(
              (entity) => entityTarget(view.type, collection, entity.id),
            ),
          ),
        }),
    targets: [
      ...new Set([
        ...(result.whole ? [collectionTarget(view.type, collection)] : []),
        ...result.page.map((entity) =>
          entityTarget(view.type, collection, entity.id),
        ),
        ...(outcome.pass
          ? []
          : listedTargets(state, view, { ...check, baseItems: [] }).targets),
      ]),
    ],
    unheld: listedTargets(state, view, check).unheld,
  };
};

const checkAllList = (
  state: SimulatedState,
  view: StateListView,
  check: ListBodies,
): CheckOutcome => {
  const { collection } = check;
  const members = state.members(view.type, collection);
  const held = new Set(members.map((entity) => entity.id));
  return {
    ...listCheck(view, check, members, members.length),
    ...(members.length > 1 ? {} : { unordered: true }),
    targets: [
      collectionTarget(view.type, collection),
      ...members.map((entity) =>
        entityTarget(view.type, collection, entity.id),
      ),
    ],
    unheld: check.items
      .map((item) => scalarText(ownMember(item, check.idField)) ?? "")
      .filter((id) => !held.has(id))
      .map((id) => entityTarget(view.type, collection, id)),
  };
};

const checkRecordedList = (
  state: SimulatedState,
  view: StateListView,
  check: ListBodies,
): CheckOutcome => {
  const { collection } = check;
  const idOf = (item: JsonObject) =>
    scalarText(ownMember(item, check.idField)) ?? "";
  const members = check.baseItems.flatMap((item) => {
    const entity = state.entity(view.type, collection, idOf(item));
    return entity === undefined ? [] : [entity];
  });
  return {
    ...listCheck(view, check, members, undefined),
    ...listedTargets(state, view, check),
  };
};

const evaluatedQuery = (
  view: StateListView,
  record: StateRecordFacts,
  line: ServedLine,
): ReadonlyMap<string, string> | undefined =>
  (
    line.named
      ? view.query?.record_ordinals.includes(line.ordinal) === true
      : line.queried === true
  )
    ? singleQueryValues(record.query)
    : undefined;

export const checkListRead = (
  state: SimulatedState,
  view: StateListView,
  record: StateRecordFacts,
  check: ReadBodies & {
    readonly idField: string;
    readonly collection: string;
    readonly line: ServedLine;
  },
): CheckOutcome | undefined => {
  if (!succeeded(record)) return undefined;
  const { line } = check;
  const query = evaluatedQuery(view, record, line);
  const all = query === undefined && listsAll(view, line.ordinal);
  const { body, base } = check;
  const baseItems =
    base === undefined ? undefined : listItems(base, view.pointer);
  if (body === undefined || base === undefined || baseItems === undefined)
    return undefined;
  const size = pageBound(record.query, baseItems.length);
  if (
    all &&
    size !== undefined &&
    state.members(view.type, check.collection).length > size
  )
    return undefined;
  const items = listItems(body, view.pointer);
  const envelope = line.named || items === undefined ? base : body;
  const bodies = {
    ...check,
    body,
    base: envelope,
    items: items ?? [],
    baseItems: line.named || query === undefined ? baseItems : [],
  };
  const outcome =
    query !== undefined
      ? checkQueryList(state, view, bodies, query)
      : all
        ? checkAllList(state, view, bodies)
        : checkRecordedList(state, view, bodies);
  if (outcome === undefined) return undefined;
  return items === undefined ? { ...outcome, pass: false } : outcome;
};

export const checkDocumentRead = (
  state: SimulatedState,
  view: Extract<StateView, { shape: "document" }>,
  record: StateRecordFacts,
  body: JsonValue | undefined,
): CheckOutcome | undefined => {
  if (!succeeded(record)) return undefined;
  const value = state.document(view.tool);
  if (body === undefined || value === undefined) return undefined;
  const minted = view.per_response_members;
  return {
    pass: same(withoutMembers(value, minted), withoutMembers(body, minted)),
    targets: [documentTarget(view.tool)],
    unheld: [],
  };
};

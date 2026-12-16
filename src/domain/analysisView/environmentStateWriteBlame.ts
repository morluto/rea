import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  at,
  isObject,
  locateItem,
  missingRequiredFields,
  renderStateEntity,
  same,
  scalarText,
  type JsonObject,
  type StateEntity,
  type StateView,
} from "./environmentStateRules.js";
import {
  writtenFieldChecks,
  type PendingTargets,
  type TouchedTargets,
  type WriteEffects,
} from "./environmentStateWriteAttribution.js";
import {
  entityTarget,
  itemTarget,
  type SimulatedState,
} from "./environmentStateWriteChecks.js";
import type { WriteIo, WrittenEntity } from "./environmentStateWriteEffects.js";
import { ENTRY_BYTES } from "./webNetworkRouteTemplates.js";

const EMBED_MATCH_MIN_LENGTH = 3;

const EMBED_SHORT_ID_MATCH_LENGTH = 8;

export interface BlameFacts {
  readonly state: SimulatedState;
  readonly io: Pick<WriteIo, "withBody" | "retain">;
  readonly records: readonly StateRecordFacts[];
  readonly touched: TouchedTargets;
  readonly pending: PendingTargets;
  readonly effects: WriteEffects;
  readonly inserted: ReadonlyMap<string, string>;
  readonly idField: (type: string) => string | undefined;
  readonly volatileOf: (type: string) => ReadonlySet<string>;
}

export interface Blame {
  readonly contradicted: ReadonlySet<string>;
  readonly confirmed: readonly string[];
}

interface FailedItem {
  readonly view: Extract<StateView, { shape: "item" }>;
  readonly target: string;
  readonly entity: StateEntity | undefined;
  readonly object: JsonObject | undefined;
}

interface CreatedEntity extends WrittenEntity {
  readonly tool: string;
}

export class FailedReadBlame {
  readonly #facts: BlameFacts;
  readonly #created: CreatedEntity[] = [];
  readonly #rebased = new Map<string, number>();

  constructor(facts: BlameFacts) {
    this.#facts = facts;
  }

  inserted(entity: WrittenEntity, tool: string): void {
    this.#facts.io.retain(ENTRY_BYTES);
    this.#created.push({ ...entity, tool });
  }

  rebased(target: string, index: number): void {
    if (!this.#rebased.has(target)) this.#facts.io.retain(ENTRY_BYTES);
    this.#rebased.set(target, index);
  }

  of(failed: {
    readonly view: StateView;
    readonly record: StateRecordFacts;
    readonly exercised: ReadonlySet<string>;
    readonly since: number;
  }): Blame {
    const item = this.#item(failed.view, failed.record);
    const contradicted = new Set(this.#embedding(item, failed.exercised));
    if (failed.exercised.size > 0) {
      const blame = this.#fields(item, failed.exercised);
      for (const name of blame?.contradicted ?? failed.exercised)
        contradicted.add(name);
      return { contradicted, confirmed: blame?.confirmed ?? [] };
    }
    const rebased =
      item === undefined ? -1 : (this.#rebased.get(item.target) ?? -1);
    const create =
      rebased > failed.since
        ? this.#facts.inserted.get(item!.target)
        : undefined;
    if (create !== undefined && this.#lacksFields(item!))
      contradicted.add(create);
    return { contradicted, confirmed: [] };
  }

  #item(view: StateView, record: StateRecordFacts): FailedItem | undefined {
    if (view.shape !== "item") return undefined;
    const { state, io } = this.#facts;
    const { collection, id } = itemTarget(state, view.type, record);
    const object = io.withBody(record.ordinal, (body) =>
      body === undefined || body === null ? undefined : at(body, view.pointer),
    );
    return {
      view,
      target: entityTarget(view.type, collection, id),
      entity: state.entity(view.type, collection, id),
      object: isObject(object) ? object : undefined,
    };
  }

  #fields(item: FailedItem | undefined, exercised: ReadonlySet<string>) {
    if (item?.entity === undefined || item.object === undefined)
      return undefined;
    const { touched, pending, effects, records } = this.#facts;
    const partial = new Map<string, readonly string[]>();
    const responses = new Map<string, JsonObject>();
    for (const name of exercised) {
      const sent = touched.get(item.target)?.get(name);
      if (sent === undefined || sent === null) continue;
      const changed = effects.changedOn(item.target, name);
      partial.set(name, Array.isArray(changed) ? changed : sent);
      const call = pending.get(item.target)?.at.get(name);
      const response =
        call === undefined
          ? undefined
          : this.#responseObject(records[call]!, item.entity);
      if (response !== undefined) responses.set(name, response);
    }
    return fieldBlame(
      {
        entity: item.entity,
        view: item.view,
        object: item.object,
        volatile: this.#facts.volatileOf(item.view.type),
      },
      { exercised, partial, responses },
    );
  }

  #responseObject(
    record: StateRecordFacts,
    entity: StateEntity,
  ): JsonObject | undefined {
    return this.#facts.io.withBody(record.ordinal, (body) => {
      const located =
        body === undefined
          ? undefined
          : locateItem(body, entity.id, this.#facts.idField(entity.type));
      const object =
        located === undefined ? undefined : at(body!, located.pointer);
      return isObject(object) ? object : undefined;
    });
  }

  #embedding(
    item: FailedItem | undefined,
    exercised: ReadonlySet<string>,
  ): string[] {
    if (item?.object === undefined) return [];
    const { state, idField } = this.#facts;
    return embeddingCreates(
      { object: item.object, entity: item.entity, type: item.view.type },
      this.#created.filter((created) => !exercised.has(created.tool)),
      (created) => {
        const held = state.entity(created.type, created.collection, created.id);
        const field = idField(created.type);
        return held === undefined || field === undefined
          ? undefined
          : { fields: held.fields, idField: field };
      },
    );
  }

  #lacksFields(item: FailedItem): boolean {
    return (
      item.entity !== undefined &&
      missingRequiredFields(
        item.entity,
        item.view,
        this.#facts.volatileOf(item.view.type),
      ).length > 0
    );
  }
}

const fieldBlame = (
  read: {
    readonly entity: StateEntity;
    readonly view: Extract<StateView, { shape: "item" }>;
    readonly object: JsonObject;
    readonly volatile: ReadonlySet<string>;
  },
  writes: {
    readonly exercised: ReadonlySet<string>;
    readonly partial: ReadonlyMap<string, readonly string[]>;
    readonly responses: ReadonlyMap<string, JsonObject>;
  },
):
  | { readonly contradicted: string[]; readonly confirmed: string[] }
  | undefined => {
  const whole = [...writes.exercised].filter(
    (name) => !writes.partial.has(name),
  );
  if (writes.partial.size === 0 || whole.length === 0) return undefined;
  // A null owner means multiple distinct updates wrote this field.
  const written = new Map<string, string | null>();
  for (const [writer, fields] of writes.partial) {
    for (const field of fields) {
      const previous = written.get(field);
      written.set(
        field,
        previous === undefined || previous === writer ? writer : null,
      );
    }
  }
  const shown = renderStateEntity(read.entity, read.view, read.volatile);
  if (
    Object.keys(read.object).some(
      (field) =>
        Object.hasOwn(shown, field) &&
        !read.volatile.has(field) &&
        !written.has(field) &&
        !same(shown[field], read.object[field]),
    )
  )
    return undefined;
  const outcomes = writtenFieldChecks(read.entity, read.view, read.object, {
    volatile: read.volatile,
    writes: writes.partial,
  });
  const answered = (name: string): boolean => {
    const response = writes.responses.get(name);
    return (
      response === undefined ||
      Object.keys(response).every(
        (field) =>
          !Object.hasOwn(read.object, field) ||
          read.volatile.has(field) ||
          (written.has(field) && written.get(field) !== name) ||
          same(response[field], ownMember(read.object, field)),
      )
    );
  };
  const lacking = lackingFields(read, shown, writes);
  const confirmed = [...writes.partial.keys()].filter(
    (name) =>
      outcomes.get(name) === true &&
      answered(name) &&
      !lacking.unruled.has(name),
  );
  const confirmedNames = new Set(confirmed);
  const owned =
    lacking.fields > 0 &&
    !lacking.unowned &&
    [...writes.partial.keys()].every(
      (name) => confirmedNames.has(name) || lacking.unruled.has(name),
    );
  return {
    contradicted: [...writes.exercised].filter(
      (name) =>
        !confirmedNames.has(name) &&
        !lacking.unruled.has(name) &&
        !(owned && !writes.partial.has(name)),
    ),
    confirmed,
  };
};

const lackingFields = (
  read: { readonly object: JsonObject; readonly volatile: ReadonlySet<string> },
  shown: JsonObject,
  writes: {
    readonly partial: ReadonlyMap<string, readonly string[]>;
    readonly responses: ReadonlyMap<string, JsonObject>;
  },
): {
  readonly fields: number;
  readonly unowned: boolean;
  readonly unruled: Set<string>;
} => {
  const fields = Object.keys(read.object).filter(
    (field) => !Object.hasOwn(shown, field) && !read.volatile.has(field),
  );
  const unruled = new Set<string>();
  let unowned = false;
  for (const field of fields) {
    const value = ownMember(read.object, field) ?? null;
    const owners = [...writes.partial.keys()].filter((name) => {
      const response = writes.responses.get(name);
      return (
        value !== null &&
        response !== undefined &&
        same(ownMember(response, field), value)
      );
    });
    if (owners.length === 0) unowned = true;
    for (const name of owners)
      if (!writes.partial.get(name)!.includes(field)) unruled.add(name);
  }
  return { fields: fields.length, unowned, unruled };
};

const names = (
  item: JsonObject,
  entity: JsonObject,
  idField: string,
  id: string,
): boolean => {
  const length =
    id.length < EMBED_SHORT_ID_MATCH_LENGTH
      ? EMBED_SHORT_ID_MATCH_LENGTH
      : EMBED_MATCH_MIN_LENGTH;
  return (
    scalarText(ownMember(item, idField)) === id &&
    Object.entries(item).some(
      ([key, member]) =>
        key !== idField &&
        typeof member === "string" &&
        member.length >= length &&
        ownMember(entity, key) === member,
    )
  );
};

const eachObject = (
  value: JsonValue | undefined,
  visit: (item: JsonObject) => void,
): void => {
  const pending: JsonValue[] = value === undefined ? [] : [value];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (isObject(item)) visit(item);
    const children = Array.isArray(item)
      ? item
      : isObject(item)
        ? Object.values(item)
        : [];
    for (const child of children) pending.push(child);
  }
};

const embeds = (
  value: JsonValue | undefined,
  entity: JsonObject,
  idField: string,
): boolean => {
  const id = scalarText(ownMember(entity, idField));
  let found = false;
  if (id !== undefined)
    eachObject(value, (item) => {
      found ||= names(item, entity, idField, id);
    });
  return found;
};

const embeddingCreates = (
  read: {
    readonly object: JsonObject;
    readonly entity: StateEntity | undefined;
    readonly type: string;
  },
  created: readonly CreatedEntity[],
  heldOf: (
    created: CreatedEntity,
  ) => { readonly fields: JsonObject; readonly idField: string } | undefined,
): string[] => {
  const byId = new Map<
    string,
    {
      readonly tool: string;
      readonly fields: JsonObject;
      readonly id: string;
    }[]
  >();
  const idFields = new Set<string>();
  for (const entity of created) {
    if (entity.type === read.type && entity.id === read.entity?.id) continue;
    const held = heldOf(entity);
    const id =
      held === undefined
        ? undefined
        : scalarText(ownMember(held.fields, held.idField));
    if (held === undefined || id === undefined) continue;
    idFields.add(held.idField);
    const key = `${held.idField}\u0000${id}`;
    byId.set(key, [
      ...(byId.get(key) ?? []),
      { tool: entity.tool, fields: held.fields, id },
    ]);
  }
  const tools = new Set<string>();
  if (byId.size === 0) return [];
  for (const [field, value] of Object.entries(read.object)) {
    const before = ownMember(read.entity?.fields, field);
    if (same(before, value)) continue;
    eachObject(value, (item) => {
      for (const idField of idFields) {
        const id = scalarText(ownMember(item, idField));
        for (const entity of id === undefined
          ? []
          : (byId.get(`${idField}\u0000${id}`) ?? []))
          if (
            !tools.has(entity.tool) &&
            names(item, entity.fields, idField, entity.id) &&
            !embeds(before, entity.fields, idField)
          )
            tools.add(entity.tool);
      }
    });
  }
  return [...tools];
};

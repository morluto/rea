import type { EffectResult } from "./environmentStateWriteEffects.js";
import {
  ownMember,
  renderStateEntity,
  same,
  type JsonObject,
  type StateEntity,
  type StateItemView,
  type StateView,
} from "./environmentStateRules.js";
import {
  collectionTarget,
  entityTarget,
} from "./environmentStateWriteChecks.js";

export const shownFields = (
  view: StateView,
  volatileOf: (type: string) => ReadonlySet<string>,
): ReadonlySet<string> | "all" => {
  if (view.shape !== "item" && view.shape !== "list") return "all";
  const volatile = volatileOf(view.type);
  return new Set(view.fields.filter((field) => !volatile.has(field)));
};

export type TouchedTargets = Map<string, Map<string, readonly string[] | null>>;

export type PendingTargets = Map<
  string,
  { until: number | undefined; readonly at: Map<string, number> }
>;

export const overlapsWrite = (
  until: number | undefined,
  start: number | undefined,
): boolean => until === undefined || start === undefined || until > start;

export interface WriteHistory {
  readonly touched: TouchedTargets;
  readonly pending: PendingTargets;
  readonly checked: ReadonlyMap<string, number>;
  readonly lastUnmodelledAt: number;
}

export const interference = (
  history: WriteHistory,
  read: {
    readonly targets: readonly string[];
    readonly unheld: readonly string[];
    readonly differing?: readonly string[];
  },
): ((tool: string) => boolean) => {
  const keys = [...read.targets, ...read.unheld];
  const after = (since: number) => history.lastUnmodelledAt > since;
  const explained = (read.differing ?? []).every((key) =>
    after(
      Math.max(
        history.checked.get(key) ?? -1,
        ...(history.pending.get(key)?.at.values() ?? []),
      ),
    ),
  );
  return (tool) =>
    explained &&
    keys.some((key) => {
      if (history.touched.get(key)?.has(tool) !== true) return false;
      const at = history.pending.get(key)?.at.get(tool);
      return at !== undefined && after(at);
    });
};

export const runningAt = (
  pending: PendingTargets,
  key: string,
  start: number | undefined,
): boolean => {
  const held = pending.get(key);
  return held !== undefined && overlapsWrite(held.until, start);
};

export const exercisedBy = (
  touched: TouchedTargets,
  keys: readonly string[],
  borrowers: ReadonlySet<string> | undefined,
): Set<string> => {
  const exercised = new Set<string>();
  for (const key of keys)
    for (const name of touched.get(key)?.keys() ?? [])
      if (!borrowers?.has(name)) exercised.add(name);
  return exercised;
};

export const touchTarget = (
  touched: TouchedTargets,
  pending: PendingTargets,
  target: string,
  write: {
    readonly index: number;
    readonly tool: string;
    readonly end: number | undefined;
    readonly fields: readonly string[] | undefined;
  },
): void => {
  const held = pending.get(target);
  pending.set(target, {
    until:
      write.end === undefined ||
      (held !== undefined && held.until === undefined)
        ? undefined
        : Math.max(held?.until ?? -Infinity, write.end),
    at: (held?.at ?? new Map()).set(write.tool, write.index),
  });
  const tools = touched.get(target) ?? new Map();
  const before = tools.get(write.tool);
  tools.set(
    write.tool,
    write.fields === undefined || before === null
      ? null
      : [...new Set([...(before ?? []), ...write.fields])],
  );
  touched.set(target, tools);
};

type ChangedFields = readonly string[] | null;

interface Overwrite {
  readonly whole: boolean;
  readonly fields: ReadonlySet<string> | "all";
  readonly pointers: boolean;
}

const covers = (write: Overwrite, field: string): boolean => {
  const { fields } = write;
  if (fields === "all" || fields.has(field)) return true;
  return (
    write.pointers && [...fields].some((over) => field.startsWith(`${over}/`))
  );
};

const remaining = (
  claim: ChangedFields,
  write: Overwrite,
): ChangedFields | undefined => {
  if (write.whole) return undefined;
  if (claim === null) return null;
  if (write.fields === "all") return undefined;
  const left = claim.filter((field) => !covers(write, field));
  return left.length > 0 ? left : undefined;
};

const record = (
  map: Map<string, ChangedFields>,
  key: string,
  whole: boolean,
  changed: readonly string[],
): Map<string, ChangedFields> => {
  const before = map.get(key);
  return map.set(
    key,
    whole || before === null
      ? null
      : [...new Set([...(before ?? []), ...changed])],
  );
};

export class WriteEffects {
  readonly #changed = new Map<string, Map<string, ChangedFields>>();
  readonly #members = new Map<
    string,
    Map<string, Map<string, ChangedFields>>
  >();

  checked(key: string, unseen?: ReadonlySet<string>): void {
    for (const byTool of [this.#changed, this.#members])
      if (unseen === undefined) byTool.delete(key);
      else
        for (const tool of byTool.get(key)?.keys() ?? [])
          if (!unseen.has(tool)) byTool.get(key)!.delete(tool);
  }

  removed(
    touched: TouchedTargets,
    gone: {
      readonly type: string;
      readonly collection: string;
      readonly id: string;
    },
  ): void {
    const entity = entityTarget(gone.type, gone.collection, gone.id);
    const collection = collectionTarget(gone.type, gone.collection);
    this.#changed.delete(entity);
    const byTool = this.#members.get(collection);
    if (byTool === undefined) return;
    for (const [tool, entities] of byTool) {
      if (!entities.delete(entity) || entities.size > 0) continue;
      byTool.delete(tool);
      touched.get(collection)?.delete(tool);
    }
  }

  changedOn(key: string, tool: string): readonly string[] | null | undefined {
    return this.#changed.get(key)?.get(tool);
  }

  shows(
    tool: string,
    key: string,
    fields: ReadonlySet<string> | "all",
  ): boolean {
    const visible = (claim: ChangedFields | undefined): boolean =>
      fields === "all" ||
      claim === undefined ||
      claim === null ||
      claim.some((field) => fields.has(field));
    const own = this.#changed.get(key);
    if (own !== undefined) return visible(own.get(tool));
    const members = this.#members.get(key)?.get(tool);
    return members === undefined || [...members.values()].some(visible);
  }

  supersede(
    touched: TouchedTargets,
    writer: string,
    effect: Pick<
      Extract<EffectResult, { kind: "applied" }>,
      "targets" | "fields" | "changed" | "pointers" | "overwrites"
    >,
  ): void {
    const [entity, collection] = effect.targets as [string, string?];
    const changed = effect.changed?.fields ?? effect.fields ?? [];
    const accumulated = new Set(effect.changed?.accumulated);
    const whole = effect.fields === undefined;
    this.#overwrite(
      touched,
      { entity, collection, writer },
      {
        whole,
        fields: new Set(
          (effect.overwrites ?? changed).filter(
            (field) => !accumulated.has(field),
          ),
        ),
        pointers: effect.pointers === true,
      },
    );
    this.#changed.set(
      entity,
      record(this.#changed.get(entity) ?? new Map(), writer, whole, changed),
    );
    if (collection === undefined) return;
    const byTool = this.#members.get(collection) ?? new Map();
    byTool.set(
      writer,
      record(byTool.get(writer) ?? new Map(), entity, whole, changed),
    );
    this.#members.set(collection, byTool);
  }

  observed(touched: TouchedTargets, targets: readonly string[]): void {
    const [entity, collection] = targets as [string, string?];
    this.#overwrite(
      touched,
      { entity, collection, writer: undefined },
      { whole: false, fields: "all", pointers: false },
    );
  }

  #overwrite(
    touched: TouchedTargets,
    at: {
      readonly entity: string;
      readonly collection: string | undefined;
      readonly writer: string | undefined;
    },
    write: Overwrite,
  ): void {
    const own = this.#changed.get(at.entity);
    for (const [tool, claim] of own ?? []) {
      const left = tool === at.writer ? claim : remaining(claim, write);
      if (left !== undefined) {
        own!.set(tool, left);
        if (tool !== at.writer) {
          const tools = touched.get(at.entity);
          const sent = tools?.get(tool);
          if (tools !== undefined && sent !== undefined) {
            if (sent === null || left === null) tools.set(tool, left);
            else {
              const surviving = new Set(left);
              tools.set(
                tool,
                sent.filter((field) => surviving.has(field)),
              );
            }
          }
        }
      } else {
        own!.delete(tool);
        touched.get(at.entity)?.delete(tool);
      }
    }
    if (at.collection === undefined) return;
    const byTool = this.#members.get(at.collection);
    for (const [tool, entities] of byTool ?? []) {
      const claim = entities.get(at.entity);
      if (tool === at.writer || claim === undefined) continue;
      const left = remaining(claim, write);
      if (left !== undefined) entities.set(at.entity, left);
      else entities.delete(at.entity);
      if (entities.size > 0) continue;
      byTool!.delete(tool);
      touched.get(at.collection)?.delete(tool);
    }
  }
}

export const shownWrites = (
  touched: TouchedTargets,
  effects: WriteEffects,
  read: {
    readonly keys: readonly string[];
    readonly exercised: ReadonlySet<string>;
    readonly fields: ReadonlySet<string> | "all";
  },
): {
  readonly confirmed: string[];
  readonly unseen: Map<string, Set<string>>;
} => {
  const confirmed: string[] = [];
  const unseen = new Map<string, Set<string>>();
  for (const name of read.exercised) {
    let showed = false;
    for (const key of read.keys) {
      if (!touched.get(key)?.has(name)) continue;
      if (effects.shows(name, key, read.fields)) {
        showed = true;
      } else {
        let bucket = unseen.get(key);
        if (bucket === undefined) {
          bucket = new Set<string>();
          unseen.set(key, bucket);
        }
        bucket.add(name);
      }
    }
    if (showed) confirmed.push(name);
  }
  return { confirmed, unseen };
};

export const forgetChecked = (
  pending: {
    readonly touched: TouchedTargets;
    readonly since: PendingTargets;
    readonly effects: WriteEffects;
  },
  key: string,
  unseen: ReadonlySet<string> | undefined,
): void => {
  const writes = pending.touched.get(key);
  if (unseen === undefined || writes === undefined) {
    pending.touched.delete(key);
    pending.effects.checked(key);
    pending.since.delete(key);
    return;
  }
  const at = pending.since.get(key)?.at;
  for (const name of writes.keys())
    if (!unseen.has(name)) {
      writes.delete(name);
      at?.delete(name);
    }
  pending.effects.checked(key, unseen);
};

export const writtenFieldChecks = (
  entity: StateEntity,
  view: StateItemView,
  observed: JsonObject,
  check: {
    readonly volatile: ReadonlySet<string>;
    readonly writes: ReadonlyMap<string, readonly string[] | null>;
  },
): Map<string, boolean> => {
  const shown = renderStateEntity(entity, view, check.volatile, observed);
  const outcomes = new Map<string, boolean>();
  for (const [tool, fields] of check.writes) {
    const compared = (fields ?? []).filter(
      (field) =>
        !check.volatile.has(field) &&
        (Object.hasOwn(observed, field) || Object.hasOwn(shown, field)),
    );
    if (fields === null || compared.length === 0) continue;
    outcomes.set(
      tool,
      compared.every((field) =>
        same(ownMember(shown, field), ownMember(observed, field)),
      ),
    );
  }
  return outcomes;
};

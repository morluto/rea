import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import type { JsonValue } from "../jsonValue.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import {
  ownMember,
  setOwnMember,
  at,
  isObject,
  isStringArray,
  listItems,
  replaceAt,
  scalarText,
  type JsonObject,
  type StateEntity,
  type StateItemView,
  type StateListView,
  type StateView,
} from "./environmentStateRules.js";
import {
  entityTarget,
  type CheckOutcome,
  type SimulatedState,
} from "./environmentStateWriteChecks.js";
import type { WriteIo } from "./environmentStateWriteEffects.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";

const inOrder = (values: readonly string[]): boolean =>
  values.every(
    (value, index) => index === 0 || compare(values[index - 1]!, value) <= 0,
  );

const ordered = (value: JsonValue | undefined): value is string[] =>
  value !== undefined && isStringArray(value) && new Set(value).size >= 2;

const listedSorted = (shown: readonly JsonObject[], field: string): boolean =>
  shown.every((object) => {
    const value = ownMember(object, field);
    return !ordered(value) || inOrder(value);
  });

const shownBy = (
  entity: StateEntity,
  own: JsonObject | undefined,
  field: string,
): JsonValue | undefined => {
  return own !== undefined && Object.hasOwn(own, field)
    ? own[field]
    : ownMember(entity.fields, field);
};

export const sortableFields = (
  view: Pick<StateItemView | StateListView, "tool" | "fields">,
  entities: readonly StateEntity[],
): string[] => {
  // Every field visits a prefix of the same entities. Keep misses as well as
  // matches, without resolving entities beyond the longest prefix seen.
  const projections: (JsonObject | undefined)[] = [];
  return view.fields.filter((field) => {
    let distinct = false;
    for (const [index, entity] of entities.entries()) {
      if (index === projections.length) {
        projections.push(
          entity.view_fields.find((candidate) => candidate.tool === view.tool)
            ?.fields,
        );
      }
      const value = shownBy(entity, projections[index], field);
      if (value === undefined || value === null) continue;
      if (!isStringArray(value) || !inOrder(value)) return false;
      distinct ||= new Set(value).size >= 2;
    }
    return distinct;
  });
};

const creationOrderFits = (
  shown: readonly string[],
  written: readonly string[],
  existing: ReadonlySet<string>,
): boolean => {
  const firstNew = shown.findIndex((value) => !existing.has(value));
  const fresh = written.filter((value) => !existing.has(value));
  return (
    firstNew < 0 ||
    (shown.slice(firstNew).every((value) => !existing.has(value)) &&
      shown.slice(firstNew).every((value, index) => value === fresh[index]))
  );
};

interface Candidates {
  readonly type: string;
  readonly fields: string[];
}

export class SortedArrays {
  readonly #candidates = new Map<string, Candidates>();
  readonly #adopted = new Map<string, string[]>();
  readonly #retired = new Map<string, string[]>();
  readonly #existing = new Map<string, Set<string>>();

  constructor(
    views: Iterable<StateView>,
    entities: readonly StateEntity[],
    private readonly facts: {
      readonly state: SimulatedState;
      readonly io: Pick<WriteIo, "withBody" | "retain">;
      readonly idField: (type: string) => string | undefined;
    },
  ) {
    for (const view of views) {
      if (view.shape !== "item" && view.shape !== "list") continue;
      const own = entities.filter((entity) => entity.type === view.type);
      const fields = sortableFields(view, own);
      if (fields.length === 0) continue;
      this.#candidates.set(view.tool, { type: view.type, fields });
      for (const field of fields) this.#noteExisting(view.type, field, own);
      facts.io.retain(
        ENTRY_BYTES +
          fields.reduce((bytes, field) => bytes + textBytes(field.length), 0),
      );
    }
  }

  view(view: StateView): StateView {
    if (view.shape !== "item" && view.shape !== "list") return view;
    if (this.#retired.has(view.tool))
      return {
        tool: view.tool,
        shape: "recorded",
        reason: view.shape === "item" ? "fields-differ" : "list-differs",
      };
    return this.comparisonView(view);
  }

  comparisonView(view: StateView): StateView {
    if (view.shape !== "item" && view.shape !== "list") return view;
    const fields = this.#retired.get(view.tool) ?? this.#adopted.get(view.tool);
    return fields === undefined ? view : { ...view, sorted_arrays: fields };
  }

  retry(
    view: StateView,
    read: { readonly record: StateRecordFacts; readonly outcome: CheckOutcome },
    check: (
      view: StateView,
      comparisonBody?: (body: JsonValue) => JsonValue,
    ) => CheckOutcome | undefined,
    blocked: (targets: readonly string[]) => boolean,
  ): CheckOutcome {
    if (view.shape !== "item" && view.shape !== "list") return read.outcome;
    const retired = this.#retired.get(view.tool);
    if (retired !== undefined)
      return read.outcome.pass
        ? read.outcome
        : (check({ ...view, sorted_arrays: retired }, (body) =>
            this.#comparisonBody(view, retired, body),
          ) ?? read.outcome);
    if (!this.#candidates.has(view.tool) && !this.#adopted.has(view.tool))
      return read.outcome;
    const shown = this.#shown(view, read.record);
    this.#ruleOut(view.tool, shown);
    const adopted = this.#adopted.get(view.tool) ?? [];
    if (this.#unlearn(view.tool, shown))
      return (
        check({ ...view, sorted_arrays: adopted }, (body) =>
          this.#comparisonBody(view, adopted, body),
        ) ?? read.outcome
      );
    const current = view;
    const failed = read.outcome;
    const candidates = this.#candidates.get(view.tool)?.fields;
    if (failed.pass || candidates === undefined) return failed;
    const passing = (fields: readonly string[]) => {
      const outcome = check({
        ...current,
        sorted_arrays: [...(current.sorted_arrays ?? []), ...fields],
      });
      return outcome?.pass === true &&
        !blocked([...outcome.targets, ...outcome.unheld])
        ? outcome
        : undefined;
    };
    let outcome = passing(candidates);
    if (outcome === undefined) return failed;
    let needed = candidates;
    for (const field of candidates) {
      const fewer = needed.filter((name) => name !== field);
      const retried = fewer.length === 0 ? undefined : passing(fewer);
      if (retried !== undefined) [needed, outcome] = [fewer, retried];
    }
    const targets = new Set(outcome.targets);
    if (!needed.every((field) => this.#telling(view, shown, field, targets)))
      return failed;
    this.#adopt(view.type, needed);
    return outcome;
  }

  #comparisonBody(
    view: StateItemView | StateListView,
    fields: readonly string[],
    body: JsonValue,
  ): JsonValue {
    const normalize = (value: JsonValue): JsonValue => {
      if (!isObject(value)) return value;
      const object = { ...value };
      for (const field of fields) {
        const array = ownMember(object, field);
        if (array !== undefined && isStringArray(array))
          setOwnMember(object, field, array.toSorted(compare));
      }
      return object;
    };
    const value = at(body, view.pointer);
    if (value === undefined) return body;
    return replaceAt(
      body,
      view.pointer,
      view.shape === "list" && Array.isArray(value)
        ? value.map(normalize)
        : normalize(value),
    );
  }

  #shown(view: StateItemView | StateListView, record: StateRecordFacts) {
    return this.facts.io.withBody(record.ordinal, (body): JsonObject[] => {
      if (body === undefined || body === null) return [];
      if (view.shape === "list")
        return (listItems(body, view.pointer) ?? []).filter(isObject);
      const object = at(body, view.pointer);
      return isObject(object) ? [object] : [];
    });
  }

  #ruleOut(tool: string, shown: readonly JsonObject[]): void {
    const entry = this.#candidates.get(tool);
    if (entry === undefined) return;
    const left = entry.fields.filter((field) => listedSorted(shown, field));
    if (left.length === 0) this.#candidates.delete(tool);
    else if (left.length < entry.fields.length)
      this.#candidates.set(tool, { ...entry, fields: left });
  }

  #unlearn(tool: string, shown: readonly JsonObject[]): boolean {
    const adopted = this.#adopted.get(tool) ?? [];
    const kept = adopted.filter((field) => listedSorted(shown, field));
    if (kept.length === adopted.length) return false;
    this.#retired.set(tool, adopted);
    this.#adopted.delete(tool);
    this.#candidates.delete(tool);
    return true;
  }

  #telling(
    view: StateItemView | StateListView,
    shown: readonly JsonObject[],
    field: string,
    targets: ReadonlySet<string>,
  ): boolean {
    const idField = this.facts.idField(view.type) ?? "";
    const existing = this.#existing.get(`${view.type}\u0000${field}`)!;
    return shown.some((object) => {
      const value = ownMember(object, field);
      const id = scalarText(ownMember(object, idField));
      if (!ordered(value) || id === undefined) return false;
      return this.facts.state.named(id).some((entity) => {
        const written = ownMember(entity.fields, field);
        return (
          targets.has(
            entityTarget(entity.type, entity.collection, entity.id),
          ) &&
          written !== undefined &&
          isStringArray(written) &&
          written.length === value.length &&
          written.some((item, index) => item !== value[index]) &&
          !creationOrderFits(value, written, existing)
        );
      });
    });
  }

  #adopt(type: string, fields: readonly string[]): void {
    const adopting = new Set(fields);
    for (const [tool, entry] of this.#candidates) {
      if (entry.type !== type) continue;
      const taken: string[] = [];
      const left: string[] = [];
      for (const field of entry.fields)
        (adopting.has(field) ? taken : left).push(field);
      if (taken.length === 0) continue;
      this.#adopted.set(tool, [...(this.#adopted.get(tool) ?? []), ...taken]);
      if (left.length === 0) this.#candidates.delete(tool);
      else this.#candidates.set(tool, { ...entry, fields: left });
    }
  }

  #noteExisting(
    type: string,
    field: string,
    entities: readonly StateEntity[],
  ): void {
    const key = `${type}\u0000${field}`;
    let values = this.#existing.get(key);
    if (values === undefined) this.#existing.set(key, (values = new Set()));
    const held = entities.flatMap((entity) =>
      [
        ownMember(entity.fields, field),
        ...entity.view_fields.map((view) => ownMember(view.fields, field)),
      ].flatMap((value) =>
        value !== undefined && value !== null && isStringArray(value)
          ? value
          : [],
      ),
    );
    for (const item of held)
      if (!values.has(item)) {
        this.facts.io.retain(textBytes(item.length));
        values.add(item);
      }
  }
}

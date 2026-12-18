import type { StateRecordFacts } from "../environment/StateRecordChronology.js";
import { ENTRY_BYTES, textBytes } from "./webNetworkRouteTemplates.js";
import { CapturedWriteCompletion } from "./environmentStateWriteCompletion.js";
import type { JsonValue } from "../jsonValue.js";
import {
  succeeded,
  at,
  changesState,
  collectionPathOf,
  isObject,
  isStateWrite,
  listItems,
  listsAll,
  markedDeleted,
  normalizedPath,
  ownMember,
  same,
  scalarText,
  type JsonObject,
  type ParsedRequestBody,
  type StateEntity,
  type StateToolFacts,
  type StateType,
  type StateView,
} from "./environmentStateRules.js";
import { UnseenEntities } from "./environmentStateWriteAdoption.js";
import { FailedReadBlame } from "./environmentStateWriteBlame.js";
import { addressedWrite } from "./environmentStateWriteAddress.js";
import { withoutMembers } from "./environmentStateResponseMembers.js";
import { linkedTarget } from "./environmentStateWriteLinks.js";
import {
  laterItemFields,
  updatedEntity,
} from "./environmentStateWriteApply.js";
import { projectedRead } from "./environmentStateWriteObserve.js";
import { OmittedFields } from "./environmentStateWriteOmitted.js";
import { SortedArrays } from "./environmentStateWriteSorted.js";

const sortRuleKey = (rule: {
  readonly field: string;
  readonly direction: "ascending" | "descending";
}): string => `${rule.direction === "ascending" ? "a:" : "d:"}${rule.field}`;
import { sameQuery } from "./environmentStateWriteStamps.js";
import {
  checkDocumentRead,
  checkItemRead,
  checkListRead,
  collectionTarget,
  entityTarget,
  isAbsence,
  itemTarget,
  withBodies,
  showsPlacement,
  SimulatedState,
  type CheckOutcome,
  type PendingWrite,
} from "./environmentStateWriteChecks.js";
import {
  checkedLines,
  servedLine,
  type CheckedLines,
  type ServedLine,
} from "./environmentStateCheckedLines.js";
import {
  exercisedBy,
  interference,
  type WriteHistory,
  forgetChecked,
  runningAt,
  shownFields,
  shownWrites,
  touchTarget,
  WriteEffects,
  type PendingTargets,
  type TouchedTargets,
  writtenFieldChecks,
} from "./environmentStateWriteAttribution.js";
import { applyBulk } from "./environmentStateWriteBulk.js";
import { applyCreate } from "./environmentStateWriteCreate.js";
import { applyDocument } from "./environmentStateWriteDocument.js";
import { applyDelete } from "./environmentStateWriteDelete.js";
import {
  applyUpdate,
  built,
  type EffectContext,
  type EffectResult,
  type WriteDraft,
  type WriteSimulationInput,
  type WriteStep,
} from "./environmentStateWriteEffects.js";
import {
  classifyWrite,
  prefixRelated,
  unservedPlan,
  type InsertRule,
  type StateWritePlan,
} from "./environmentStateWriteRules.js";
import { WriteTaint } from "./environmentStateWriteTaint.js";
import { writeVerdict } from "./environmentStateWriteVerdict.js";
import { orderedBy } from "./environmentStateWriteExplain.js";

const listedSorts = (
  items: readonly JsonObject[],
): {
  readonly rule: Extract<InsertRule, { rule: "sorted" }>;
  readonly follows: boolean;
}[] =>
  [...new Set(items.flatMap((item) => Object.keys(item)))]
    .filter((field) =>
      items.every((item) =>
        ["string", "number"].includes(typeof ownMember(item, field)),
      ),
    )
    .flatMap((field) =>
      (["ascending", "descending"] as const).map((direction) => ({
        rule: { rule: "sorted", field, direction } as const,
        follows: orderedBy(items, field, direction),
      })),
    );

const sortedByQuery = (
  view: Extract<StateView, { shape: "list" }>,
  record: StateRecordFacts,
): boolean => {
  const sent = new Set(
    [...new URLSearchParams(record.query ?? "").keys()].map((key) =>
      key.toLowerCase(),
    ),
  );
  return Object.entries(view.query?.parameters ?? {}).some(
    ([parameter, { role }]) =>
      (role === "sort" || role === "direction") &&
      sent.has(parameter.toLowerCase()),
  );
};

const APPLY = {
  create: applyCreate,
  update: applyUpdate,
  delete: applyDelete,
  document: applyDocument,
} as const;

export class EnvironmentStateWriteSimulation {
  readonly #input: WriteSimulationInput;
  readonly #state: SimulatedState;
  readonly #drafts = new Map<string, WriteDraft>();
  readonly #toolOf = new Map<number, StateToolFacts>();
  readonly #types = new Map<string, StateType>();
  readonly #checkedLines: ReadonlyMap<string, CheckedLines>;
  readonly #observations = new Map<number, Set<string>>();
  readonly #taint: WriteTaint;
  readonly #touched: TouchedTargets = new Map();
  readonly #effects = new WriteEffects();
  readonly omitted = new OmittedFields((bytes) => this.#input.io.retain(bytes));
  readonly #sorted: SortedArrays;
  readonly #lastCheck = new Map<string, number>();
  readonly #touchedSince: PendingTargets = new Map();
  readonly #writeCompletion: CapturedWriteCompletion;
  readonly #history = {
    touched: this.#touched,
    pending: this.#touchedSince,
    checked: this.#lastCheck,
    lastUnmodelledAt: -1,
  } satisfies WriteHistory;
  readonly #log: {
    readonly index: number;
    readonly tool: string;
    readonly path: string;
  }[] = [];
  readonly #inserted = new Map<string, string>();
  readonly #moved = new Set<string>();
  #pending: PendingWrite[] = [];
  readonly #refutedSorts = new Map<string, Set<string>>();
  readonly #placed = new Set<string>();
  readonly #settledInserts = new Set<string>();
  readonly #unfollowedSorts = new Map<string, Set<string>>();
  readonly #learnedSorts = new Map<string, InsertRule>();
  readonly #unseen: UnseenEntities;
  readonly #blame: FailedReadBlame;
  readonly #documentsByTool = new Map<
    string,
    WriteSimulationInput["documents"][number]
  >();
  readonly #entitiesByType = new Map<string, StateEntity[]>();
  readonly #laterFieldsByType = new Map<string, ReadonlySet<string>>();
  readonly #checkedCollectionsCache = new Map<
    string,
    readonly [number, number, readonly string[]]
  >();

  constructor(input: WriteSimulationInput) {
    this.#input = input;
    for (const document of input.documents) {
      if (this.#documentsByTool.has(document.tool)) continue;
      input.io.retain(ENTRY_BYTES);
      this.#documentsByTool.set(document.tool, document);
    }
    for (const entity of input.entities) {
      const list = this.#entitiesByType.get(entity.type);
      input.io.retain(ENTRY_BYTES);
      if (list === undefined) {
        input.io.retain(ENTRY_BYTES);
        this.#entitiesByType.set(entity.type, [entity]);
      } else list.push(entity);
    }
    this.#writeCompletion = new CapturedWriteCompletion(input.io.retain);
    this.#state = new SimulatedState(input.entities, input.documents);
    this.#unseen = new UnseenEntities(input.entities, {
      state: this.#state,
      io: input.io,
      lastCheck: this.#lastCheck,
      idField: (type) => this.#types.get(type)?.id_field,
    });
    this.#blame = new FailedReadBlame({
      state: this.#state,
      io: input.io,
      records: input.records,
      touched: this.#touched,
      pending: this.#touchedSince,
      effects: this.#effects,
      inserted: this.#inserted,
      idField: (type) => this.#types.get(type)?.id_field,
      volatileOf: input.volatileOf,
    });
    for (const type of input.types)
      this.#types.set(type.collection_template, type);
    for (const tool of input.tools)
      for (const ordinal of tool.record_ordinals)
        this.#toolOf.set(ordinal, tool);
    this.#checkedLines = checkedLines(input);
    this.#sorted = new SortedArrays(input.views.values(), input.entities, {
      state: this.#state,
      io: input.io,
      idField: (type) => this.#types.get(type)?.id_field,
    });
    this.#taint = new WriteTaint(
      [...this.#types.keys()],
      new Map(
        input.documents.map((document) => [document.tool, document.path]),
      ),
      this.#state,
    );
    this.#state.keepSorted((type) => this.#sortOf(type));
  }

  #sortOf(type: string): InsertRule | undefined {
    const rules = new Map<string, InsertRule>();
    for (const { plan, observed, contradictedBy } of this.#drafts.values())
      if (
        plan.effect === "create" &&
        plan.target === type &&
        observed !== undefined &&
        plan.reason === null &&
        contradictedBy === undefined &&
        plan.insert?.rule === "sorted" &&
        this.#placed.has(plan.tool)
      )
        rules.set(JSON.stringify(plan.insert), plan.insert);
    if (rules.size === 0) return this.#learnedSorts.get(type);
    return rules.size === 1 ? [...rules.values()][0] : undefined;
  }

  run(): StateWritePlan[] {
    const documents = new Map<string, string>();
    for (const tool of this.#input.tools)
      if (this.#input.views.get(tool.name)?.shape === "document")
        documents.set(normalizedPath(tool.path_template), tool.name);
    const types = new Set(this.#types.keys());
    for (const tool of this.#input.tools) {
      if (
        !changesState(tool.method, tool.path_template) ||
        this.#input.readOnly.has(tool.name)
      )
        continue;
      const link = linkedTarget(tool, classifyWrite(tool, types, documents), {
        ...this.#input,
        isWrite: (record) => this.#isWrite(record),
        viewOf: (ordinal) =>
          this.#input.views.get(this.#toolOf.get(ordinal)?.name ?? ""),
      });
      const addressed =
        link.effect === "none"
          ? addressedWrite(tool, {
              ...this.#input,
              types,
              idField: (type) => this.#types.get(type)?.id_field,
              views: this.#input.views.values(),
            })
          : undefined;
      const { effect, target } = addressed ?? link;
      this.#input.io.retain(512);
      this.#drafts.set(tool.name, {
        plan: {
          ...unservedPlan(tool.name, effect, target, "no-state-target"),
          reason: effect === "none" ? "no-state-target" : null,
          ...(effect === "none" && link.detail !== undefined
            ? { reason_detail: link.detail }
            : {}),
          ...(addressed === undefined ? {} : { address: addressed.address }),
        },
        observed: undefined,
        candidates: [],
        confirmed: [],
        contradictedBy: undefined,
        sideEffect: false,
        calls: 0,
        updates: [],
        sequences: new Map(),
        starts: new Map(),
        createCollections: [],
        sentLargest: new Map(),
        steady: new Set(),
        unstamped: new Set(),
        kept: new Set(),
        fixedWidth: new Map(),
        ampersands: new Map(),
        linked: link.collection,
      });
    }
    for (const record of this.#input.records)
      if (this.#isWrite(record))
        this.#writeCompletion.write(
          record.path,
          this.#input.chronology.endMs(record),
          this.#input.chronology.startMs(record),
          record.ordinal,
        );
    this.#input.records.forEach((record, index) => this.#step(record, index));
    const views = new Map(
      this.views([...this.#input.views.values()]).map((view) => [
        view.tool,
        view,
      ]),
    );
    const sorts = new Map(
      [...this.#types.keys()].map((type) => [type, this.#sortOf(type)]),
    );
    return [...this.#drafts.values()].map((draft) => {
      let kept = 0;
      for (const ordinal of draft.confirmed) {
        const tool = this.#toolOf.get(ordinal)?.name;
        if (tool !== undefined && views.get(tool)?.shape !== "recorded")
          draft.confirmed[kept++] = ordinal;
      }
      draft.confirmed.length = kept;
      const sort =
        draft.plan.effect === "update" && draft.plan.target !== null
          ? sorts.get(draft.plan.target)
          : undefined;
      if (
        sort?.rule === "sorted" &&
        draft.plan.rules.some((rule) => rule.field === sort.field)
      )
        draft.plan.insert = sort;
      return writeVerdict(draft, this.#input);
    });
  }

  #step(record: StateRecordFacts, index: number): void {
    const tool = this.#toolOf.get(record.ordinal);
    if (this.#isWrite(record) && !succeeded(record)) {
      this.#unmodelled(record.path, index);
      this.#unseen.unplanned(index);
    } else if (this.#isWrite(record)) this.#write(record, index, tool);
    else if (tool?.method === "GET") this.#read(record, index, tool);
  }

  #isWrite(record: StateRecordFacts): boolean {
    return (
      isStateWrite(record) &&
      !this.#input.readOnly.has(this.#toolOf.get(record.ordinal)?.name ?? "")
    );
  }

  #context(
    writer: string,
    request?: { readonly ordinal: number; readonly body: ParsedRequestBody },
  ): EffectContext {
    return {
      isWrite: (record) => this.#isWrite(record),
      state: this.#state,
      io:
        request === undefined
          ? this.#input.io
          : {
              ...this.#input.io,
              requestBody: (ordinal) =>
                ordinal === request.ordinal
                  ? request.body
                  : this.#input.io.requestBody(ordinal),
            },
      records: this.#input.records,
      chronology: this.#input.chronology,
      overlapsWrite: (record, exclude) => this.#overlapsWrite(record, exclude),
      viewOf: (ordinal) => {
        const view = this.#input.views.get(
          this.#toolOf.get(ordinal)?.name ?? "",
        );
        return view === undefined ? undefined : this.#viewOf(view);
      },
      checkedCollections: (type) => this.#checkedCollections(type),
      idField: (type) => this.#types.get(type)!.id_field,
      volatileOf: this.#input.volatileOf,
      observed: (ordinal) =>
        this.#observations.set(
          ordinal,
          (this.#observations.get(ordinal) ?? new Set()).add(writer),
        ),
      unknown: (type, collection, id) =>
        this.#taint.unknown(type, collection, id),
      initialDocument: (tool) => this.#documentsByTool.get(tool),
      startedWith: (type) => this.#entitiesByType.get(type) ?? [],
      laterFields: (type) => {
        let cached = this.#laterFieldsByType.get(type);
        if (cached === undefined) {
          this.#input.io.retain(ENTRY_BYTES);
          cached = laterItemFields(
            this.#input.views.values(),
            this.#input.entities,
            type,
            this.#input.io.retain,
          );
          this.#laterFieldsByType.set(type, cached);
        }
        return cached;
      },
      pending: (target) => {
        const touched = this.#touched.get(target);
        if (touched === undefined) return false;
        for (const name of touched.keys()) if (name !== writer) return true;
        return false;
      },
    };
  }

  #write(
    record: StateRecordFacts,
    index: number,
    tool: StateToolFacts | undefined,
  ): void {
    const draft = tool === undefined ? undefined : this.#drafts.get(tool.name);
    const effect = draft?.plan.effect;
    if (
      draft === undefined ||
      tool === undefined ||
      effect === undefined ||
      effect === "none"
    ) {
      this.#unmodelled(record.path, index);
      this.#unseen.unplanned(index);
      return;
    }
    const observeOnly = draft.plan.reason !== null;
    if (!observeOnly) draft.calls += 1;
    const pinned =
      !built(draft) ||
      sameQuery(
        this.#input.io.queryOf(draft.plan.exemplar_ordinal ?? -1),
        record.query,
      );
    const step: WriteStep = { record, index, tool, observeOnly, pinned };
    const { address } = draft.plan;
    const bulk = address !== undefined && address.by !== "action";
    const apply = (body?: ParsedRequestBody): void => {
      this.#state.track();
      const context = this.#context(
        tool.name,
        body === undefined ? undefined : { ordinal: record.ordinal, body },
      );
      const results = bulk
        ? applyBulk(context, draft, step)
        : [APPLY[effect](context, draft, step)];
      if (
        results.some((result) => result.kind === "unknown") &&
        (!built(draft) || draft.linked !== undefined)
      )
        this.#unseen.unplanned(index);
      for (const result of results)
        this.#settle(result, {
          index,
          tool: tool.name,
          path: record.path,
          end: this.#input.chronology.endMs(record),
        });
    };
    if (pinned && (effect !== "delete" || bulk))
      this.#input.io.withRequestBody(record.ordinal, apply);
    else apply();
  }

  #settle(
    result: EffectResult,
    write: {
      readonly index: number;
      readonly tool: string;
      readonly path: string;
      readonly end: number | undefined;
    },
  ): void {
    if (result.kind === "unknown") {
      this.#unmodelled(write.path, write.index);
      return;
    }
    if (result.entity !== undefined) {
      this.#unseen.touched(result.entity);
      const { type, collection, id } = result.entity;
      this.#taint.known(type, collection, id);
    }
    if (result.kind === "observed") {
      this.#effects.observed(this.#touched, result.targets);
      this.#blame.rebased(result.targets[0]!, write.index);
      this.#touched.delete(result.targets[0]!);
      return;
    }
    this.#effects.supersede(this.#touched, write.tool, result);
    if (result.entity !== undefined) {
      const { type, collection, id } = result.entity;
      const target = entityTarget(type, collection, id);
      const before = this.#state.priorFields(target);
      if (before !== undefined) this.#pending.push({ target, before });
    }
    for (const target of result.targets) {
      this.#moved.add(target);
      touchTarget(this.#touched, this.#touchedSince, target, {
        ...write,
        fields: result.fields,
      });
    }
    this.#log.push(write);
    if (result.inserted === undefined) return;
    this.#inserted.set(result.inserted, write.tool);
    if (result.entity !== undefined)
      this.#blame.inserted(result.entity, write.tool);
  }

  #resync(
    view: Extract<StateView, { shape: "item" }>,
    record: StateRecordFacts,
    entity: StateEntity,
  ): void {
    const target = entityTarget(entity.type, entity.collection, entity.id);
    const writes = this.#touched.get(target) ?? new Map();
    if (
      isAbsence(record.status) ||
      this.#input.io.withBody(record.ordinal, (body) =>
        markedDeleted(
          body === undefined || body === null
            ? undefined
            : at(body, view.pointer),
        ),
      )
    ) {
      this.#taint.known(entity.type, entity.collection, entity.id);
      this.#touched.delete(target);
      this.#removeEntity(entity);
      return;
    }
    const object = this.#checkFields(view, record, entity, writes);
    if (object === undefined) return;
    this.#taint.known(entity.type, entity.collection, entity.id);
    this.#touched.delete(target);
    this.#state.put(updatedEntity(entity, { ...entity.fields, ...object }));
  }

  #resynced(view: StateView, record: StateRecordFacts, index: number): boolean {
    if (view.shape !== "item") return false;
    const adopted = this.#unseen.adopt(view, { record, index });
    if (adopted !== undefined) {
      this.#taint.known(adopted.type, adopted.collection, adopted.id);
      return true;
    }
    const { collection, id } = itemTarget(this.#state, view.type, record);
    if (!this.#taint.unknown(view.type, collection, id)) return false;
    const target = entityTarget(view.type, collection, id);
    if (
      runningAt(
        this.#touchedSince,
        target,
        this.#input.chronology.startMs(record),
      )
    )
      return true;
    if (!succeeded(record) && !isAbsence(record.status)) return true;
    const entity = this.#state.entity(view.type, collection, id);
    if (entity === undefined) {
      if (isAbsence(record.status)) return false;
      this.#taint.known(view.type, collection, id);
      return true;
    }
    this.#resync(view, record, entity);
    return true;
  }

  #check(
    view: StateView,
    record: StateRecordFacts,
    comparisonBody?: (body: JsonValue) => JsonValue,
  ): CheckOutcome | undefined {
    if (view.shape === "recorded") return undefined;
    const line = this.#line(view, record);
    if (view.shape !== "item" && line === undefined) return undefined;
    if (view.shape === "document")
      return this.#input.io.withBody(record.ordinal, (body) =>
        checkDocumentRead(this.#state, view, record, body),
      );
    const item = view.shape === "item";
    const target = item
      ? itemTarget(this.#state, view.type, record)
      : undefined;
    const collection =
      target === undefined ? line!.collection : target.collection;
    if (this.#taint.under(collection)) return undefined;
    if (!item) {
      const ids = this.#state
        .members(view.type, collection)
        .map((entity) => entity.id);
      if (
        this.#taint.tainted(collectionTarget(view.type, collection)) ||
        this.#taint.blocksList(view.type, collection, ids)
      )
        return undefined;
    }
    const base = item ? view.envelope_ordinal : line!.ordinal;
    const ordinals = { base, read: record.ordinal };
    const minted = view.per_response_members;
    return withBodies(this.#input.io.withBody, ordinals, (served, body) => {
      const check = {
        body:
          body === undefined
            ? body
            : withoutMembers(
                comparisonBody === undefined ? body : comparisonBody(body),
                minted,
              ),
        base: served === undefined ? served : withoutMembers(served, minted),
        idField: this.#types.get(view.type)?.id_field ?? "",
        volatile: this.#input.volatileOf(view.type),
        collection,
        ...(target === undefined ? {} : { itemId: target.id }),
      };
      return this.omitted.check(this.#state, view, record, check, (loosened) =>
        loosened.shape === "item"
          ? checkItemRead(this.#state, loosened, record, check)
          : checkListRead(this.#state, loosened, record, {
              ...check,
              line: line!,
            }),
      );
    });
  }

  #line(view: StateView, record: StateRecordFacts): ServedLine | undefined {
    return servedLine(this.#checkedLines.get(view.tool), record);
  }

  #viewOf(view: StateView): StateView {
    return this.#sorted.view(this.omitted.view(view));
  }

  #checkedCollections(type: string): readonly string[] {
    const omitted = this.omitted.version;
    const sorted = this.#sorted.version;
    const cached = this.#checkedCollectionsCache.get(type);
    if (cached !== undefined && cached[0] === omitted && cached[1] === sorted)
      return cached[2];
    this.#input.io.retain(ENTRY_BYTES * 2);
    const collections: string[] = [];
    const seen = new Set<string>();
    const checked = new Map<readonly number[], Set<number>>();
    for (const record of this.#input.records) {
      const view = this.#input.views.get(
        this.#toolOf.get(record.ordinal)?.name ?? "",
      );
      if (view === undefined) continue;
      const projected = this.#viewOf(view);
      if (projected.shape !== "list" || projected.type !== type) continue;
      const ordinals = projected.checked_record_ordinals;
      let members = checked.get(ordinals);
      if (members === undefined) {
        members = new Set(ordinals);
        checked.set(ordinals, members);
      }
      if (!members.has(record.ordinal)) continue;
      const collection = collectionPathOf(record, false);
      if (seen.has(collection)) continue;
      this.#input.io.retain(ENTRY_BYTES + textBytes(collection.length));
      seen.add(collection);
      collections.push(collection);
    }
    this.#checkedCollectionsCache.set(type, [omitted, sorted, collections]);
    return collections;
  }

  views(views: readonly StateView[]): StateView[] {
    return views.map((view) => this.#viewOf(view));
  }

  #read(record: StateRecordFacts, index: number, tool: StateToolFacts): void {
    const original = this.#input.views.get(tool.name);
    if (original === undefined) return;
    let view = this.#sorted.comparisonView(this.omitted.view(original));
    if (projectedRead(view, record, this.#input.io)) return;
    if (this.#overlapsWrite(record)) return;
    const borrowers = this.#observations.get(record.ordinal);
    if (
      this.#viewOf(original).shape !== "recorded" &&
      !borrowers &&
      this.#resynced(view, record, index)
    )
      return;
    let outcome = this.#check(view, record);
    if (outcome === undefined) return;
    let keys = [...outcome.targets, ...outcome.unheld];
    const blocked = (targets: readonly string[]) =>
      targets.some(
        (key) =>
          this.#taint.tainted(key) ||
          runningAt(
            this.#touchedSince,
            key,
            this.#input.chronology.startMs(record),
          ),
      );
    if (blocked(keys)) return;
    outcome = this.#sorted.retry(
      view,
      { record, outcome },
      (candidate, comparisonBody) =>
        this.#check(candidate, record, comparisonBody),
      blocked,
    );
    view = this.#viewOf(original);
    keys = [...outcome.targets, ...outcome.unheld];
    if (blocked(keys)) return;
    let exercised = exercisedBy(this.#touched, keys, borrowers);
    if (view.shape === "recorded") {
      if (!outcome.pass)
        this.#contradictOthers(
          exercised,
          record,
          interference(this.#history, outcome),
        );
      return;
    }
    if (borrowers !== undefined) {
      this.omitted.keep(view, outcome);
      if (!outcome.pass)
        this.#contradictOthers(
          exercised,
          record,
          interference(this.#history, outcome),
        );
      return;
    }
    if (!outcome.pass && view.shape === "list") {
      const retried =
        this.#retryInsert(view, record, exercised) ??
        this.#retrySort(view, record, exercised);
      if (retried !== undefined) {
        outcome = retried;
        keys = [...outcome.targets, ...outcome.unheld];
        if (blocked(keys)) return;
        exercised = exercisedBy(this.#touched, keys, borrowers);
      }
    }
    this.omitted.keep(view, outcome);
    const unseen = outcome.pass
      ? this.#confirm(view, record, outcome, exercised)
      : undefined;
    if (
      outcome.pass &&
      view.shape === "list" &&
      outcome.positional === undefined
    ) {
      this.#refuteSorts(view, record);
      const shown = new Set(outcome.targets);
      for (const target of shown) this.#moved.delete(target);
      this.#pending = this.#pending.filter((write) => !shown.has(write.target));
    }
    if (!outcome.pass) {
      const interferes = interference(this.#history, outcome);
      const interfered = new Set([...exercised].filter(interferes));
      if (interfered.size === 0)
        this.#mismatch({ record, index, keys, exercised, view });
      else {
        this.#contradictOthers(exercised, record, interferes);
        if (view.shape === "item") this.#checkMembers(view, record, interfered);
        else for (const key of keys) this.#taint.fail(key);
      }
      if (view.shape === "item") this.#adopt(view, record);
    }
    const pending = {
      touched: this.#touched,
      since: this.#touchedSince,
      effects: this.#effects,
    };
    for (const key of keys) {
      this.#lastCheck.set(key, index);
      forgetChecked(pending, key, unseen?.get(key));
    }
  }

  #contradictOthers(
    exercised: ReadonlySet<string>,
    record: StateRecordFacts,
    interferes: (name: string) => boolean,
  ): void {
    for (const name of exercised)
      if (!interferes(name))
        this.#drafts.get(name)!.contradictedBy ??= record.ordinal;
  }

  #confirm(
    view: StateView,
    record: StateRecordFacts,
    outcome: CheckOutcome,
    exercised: ReadonlySet<string>,
  ): Map<string, Set<string>> {
    const shown = shownWrites(this.#touched, this.#effects, {
      keys: [...outcome.targets, ...outcome.unheld],
      exercised,
      fields: shownFields(view, this.#input.volatileOf),
    });
    for (const name of shown.confirmed) {
      this.#drafts.get(name)!.confirmed.push(record.ordinal);
      if (showsPlacement(view, outcome, this.#inserted, name)) {
        this.#placed.add(name);
        if (view.shape !== "list" || !this.#narrowInserts(view, record, name))
          this.#settledInserts.add(name);
      }
    }
    return shown.unseen;
  }

  #overlapsWrite(read: StateRecordFacts, exclude?: number): boolean {
    return this.#writeCompletion.runningAt(
      read.path,
      this.#input.chronology.startMs(read),
      this.#input.chronology.endMs(read),
      exclude,
    );
  }

  #unmodelled(path: string, index: number): void {
    this.#taint.write(path);
    this.#history.lastUnmodelledAt = index;
  }

  #checkMembers(
    view: Extract<StateView, { shape: "item" }>,
    record: StateRecordFacts,
    only: ReadonlySet<string>,
  ): void {
    const { collection, id } = itemTarget(this.#state, view.type, record);
    const entity = this.#state.entity(view.type, collection, id);
    if (entity === undefined) return;
    const target = entityTarget(entity.type, entity.collection, entity.id);
    const writes = [...(this.#touched.get(target) ?? [])];
    const checked = new Map(writes.filter(([name]) => only.has(name)));
    this.#checkFields(view, record, entity, checked);
  }

  #checkFields(
    view: Extract<StateView, { shape: "item" }>,
    record: StateRecordFacts,
    entity: StateEntity,
    writes: ReadonlyMap<string, readonly string[] | null> = new Map(),
  ): JsonObject | undefined {
    const object = this.#input.io.withBody(record.ordinal, (body) =>
      body === undefined || body === null ? undefined : at(body, view.pointer),
    );
    if (!isObject(object)) return undefined;
    for (const [name, pass] of writtenFieldChecks(entity, view, object, {
      volatile: this.#input.volatileOf(view.type),
      writes,
    })) {
      const draft = this.#drafts.get(name)!;
      if (pass) draft.confirmed.push(record.ordinal);
      else draft.contradictedBy ??= record.ordinal;
    }
    return object;
  }

  #adopt(
    view: Extract<StateView, { shape: "item" }>,
    record: StateRecordFacts,
  ): void {
    const { collection, id } = itemTarget(this.#state, view.type, record);
    const entity = this.#state.entity(view.type, collection, id);
    if (entity === undefined) {
      this.#taint.fail(entityTarget(view.type, collection, id));
      return;
    }
    const object = this.#input.io.withBody(record.ordinal, (body) =>
      body === undefined || body === null ? undefined : at(body, view.pointer),
    );
    if (isObject(object) && !markedDeleted(object))
      this.#state.put(updatedEntity(entity, { ...entity.fields, ...object }));
    else this.#removeEntity(entity);
  }

  #removeEntity(entity: StateEntity): void {
    this.#state.remove(entity);
    this.#effects.removed(this.#touched, entity);
  }

  #mismatch(failed: {
    readonly record: StateRecordFacts;
    readonly index: number;
    readonly keys: readonly string[];
    readonly exercised: ReadonlySet<string>;
    readonly view: StateView;
  }): void {
    const ordinal = failed.record.ordinal;
    const since = Math.min(
      ...failed.keys.map((key) => this.#lastCheck.get(key) ?? -1),
    );
    const blame = this.#blame.of({ ...failed, since });
    for (const name of blame.confirmed)
      this.#drafts.get(name)!.confirmed.push(ordinal);
    for (const name of blame.contradicted)
      this.#drafts.get(name)!.contradictedBy ??= ordinal;
    if (failed.exercised.size === 0)
      for (const write of this.#log)
        if (
          write.index > since &&
          prefixRelated(write.path, failed.record.path)
        )
          this.#drafts.get(write.tool)!.sideEffect = true;
    if (failed.view.shape !== "item")
      for (const key of failed.keys) this.#taint.fail(key);
  }

  #wholeListing<T>(
    view: Extract<StateView, { shape: "list" }>,
    record: StateRecordFacts,
    use: (items: readonly JsonObject[]) => T,
  ): T | undefined {
    const line = this.#line(view, record);
    const idField = this.#types.get(view.type)?.id_field;
    if (line === undefined || idField === undefined) return undefined;
    const held = new Set(
      this.#state
        .members(view.type, line.collection)
        .map((entity) => entity.id),
    );
    return this.#input.io.withBody(record.ordinal, (body) => {
      const items =
        body === undefined ? undefined : listItems(body, view.pointer);
      if (
        items === undefined ||
        items.length < 2 ||
        items.length !== held.size ||
        !items.every((item) =>
          held.has(scalarText(ownMember(item, idField)) ?? ""),
        )
      )
        return undefined;
      return use(items);
    });
  }

  #narrowInserts(
    view: Extract<StateView, { shape: "list" }>,
    record: StateRecordFacts,
    name: string,
  ): boolean {
    if (sortedByQuery(view, record)) return false;
    const draft = this.#drafts.get(name)!;
    const kept = this.#wholeListing(view, record, (items) => {
      const followed = draft.candidates.filter(
        (candidate) =>
          candidate.rule !== "sorted" ||
          same(candidate, draft.plan.insert) ||
          orderedBy(items, candidate.field, candidate.direction),
      );
      const sorts = listedSorts(items);
      const unfollowed = this.#unfollowedSorts.get(name) ?? new Set<string>();
      for (const { rule, follows } of sorts)
        if (!follows) unfollowed.add(sortRuleKey(rule));
      this.#unfollowedSorts.set(name, unfollowed);
      const idField = this.#types.get(view.type)?.id_field;
      const learned = sorts
        .map(({ rule }) => rule)
        .filter(
          (rule) =>
            !unfollowed.has(sortRuleKey(rule)) &&
            !followed.some((candidate) => same(candidate, rule)),
        )
        .sort(
          (left, right) =>
            Number(left.field === idField) - Number(right.field === idField),
        );
      return [...followed, ...learned];
    });
    if (kept === undefined) return false;
    draft.candidates = kept;
    return true;
  }

  #retrySort(
    view: Extract<StateView, { shape: "list" }>,
    record: StateRecordFacts,
    exercised: ReadonlySet<string>,
  ): CheckOutcome | undefined {
    const line = this.#line(view, record);
    if (line === undefined || sortedByQuery(view, record)) return undefined;
    const written = new Set(
      [...exercised].flatMap((name) => {
        const { plan } = this.#drafts.get(name)!;
        return plan.effect === "update" && plan.target === view.type
          ? plan.rules.map((rule) => rule.field)
          : [];
      }),
    );
    const current = this.#sortOf(view.type);
    if (current?.rule === "sorted" && written.has(current.field))
      return undefined;
    const creates = [...this.#drafts.values()].filter(
      (draft) =>
        draft.plan.effect === "create" &&
        draft.plan.target === view.type &&
        draft.observed !== undefined,
    );
    const rules =
      this.#wholeListing(view, record, (items) =>
        [...written].flatMap((field) =>
          (["ascending", "descending"] as const).flatMap((direction) =>
            orderedBy(items, field, direction)
              ? [{ rule: "sorted", field, direction } as const]
              : [],
          ),
        ),
      ) ?? [];
    const kept = this.#state
      .members(view.type, line.collection)
      .filter(
        (entity) =>
          !this.#moved.has(
            entityTarget(entity.type, entity.collection, entity.id),
          ),
      )
      .map((entity) => entity.fields);
    const refuted = this.#refutedSorts.get(view.type);
    for (const rule of rules.filter(
      (candidate) =>
        (current === undefined || !same(candidate, current)) &&
        refuted?.has(sortRuleKey(candidate)) !== true &&
        orderedBy(kept, candidate.field, candidate.direction, "allow"),
    )) {
      if (
        creates.some(
          ({ candidates }) =>
            candidates.some((candidate) => candidate.rule === "sorted") &&
            !candidates.some((candidate) => same(candidate, rule)),
        )
      )
        continue;
      const before = this.#state.replay(
        view.type,
        line.collection,
        rule,
        this.#pending,
      );
      const outcome = this.#check(view, record);
      if (outcome?.pass === true) {
        for (const draft of creates) draft.plan.insert = rule;
        this.#learnedSorts.set(view.type, rule);
        return outcome;
      }
      this.#state.restore(view.type, line.collection, before);
    }
    return undefined;
  }

  #refuteSorts(
    view: Extract<StateView, { shape: "list" }>,
    record: StateRecordFacts,
  ): void {
    const line = this.#line(view, record);
    if (
      line === undefined ||
      this.#wholeListing(view, record, () => true) === undefined
    )
      return;
    const members = new Map(
      this.#state
        .members(view.type, line.collection)
        .map((entity) => [
          entityTarget(entity.type, entity.collection, entity.id),
          entity.fields,
        ]),
    );
    const writes = this.#pending.filter((write) => members.has(write.target));
    const fields = new Set<string>();
    const nextBeforeByTarget = new Map<
      string,
      (typeof writes)[number]["before"]
    >();
    for (let index = writes.length - 1; index >= 0; index -= 1) {
      const { target, before } = writes[index]!;
      if (before !== null) {
        const after = nextBeforeByTarget.get(target) ?? members.get(target)!;
        for (const field of Object.keys(after))
          if (!same(ownMember(before, field), ownMember(after, field)))
            fields.add(field);
      }
      nextBeforeByTarget.set(target, before);
    }
    const order = [...members.keys()];
    const refuted = this.#refutedSorts.get(view.type) ?? new Set<string>();
    for (const field of fields)
      for (const direction of ["ascending", "descending"] as const) {
        const rule = { rule: "sorted", field, direction } as const;
        const replayed = this.#state.replayedOrder(
          view.type,
          line.collection,
          rule,
          writes,
        );
        if (replayed !== undefined && !same(replayed, order))
          refuted.add(sortRuleKey(rule));
      }
    if (refuted.size > 0) this.#refutedSorts.set(view.type, refuted);
  }

  #retryInsert(
    view: Extract<StateView, { shape: "list" }>,
    record: StateRecordFacts,
    exercised: ReadonlySet<string>,
  ): CheckOutcome | undefined {
    const line = this.#line(view, record);
    if (line === undefined || !listsAll(view, line.ordinal)) return undefined;
    const members = this.#state.members(view.type, line.collection);
    const key = (entity: StateEntity) =>
      entityTarget(entity.type, entity.collection, entity.id);
    const inserted = members.filter((entity) =>
      this.#inserted.has(key(entity)),
    );
    const creates = new Set(
      inserted.map((entity) => this.#inserted.get(key(entity))!),
    );
    if (creates.size !== 1) return undefined;
    const [name] = creates;
    const draft = this.#drafts.get(name!)!;
    if (!exercised.has(name!) || this.#settledInserts.has(name!))
      return undefined;
    const options = this.#placed.has(name!)
      ? draft.candidates.filter(
          (candidate) =>
            candidate.rule === "sorted" && !same(candidate, draft.plan.insert),
        )
      : draft.candidates.slice(1);
    // A sort an earlier update's whole list ruled out must not become this create's order: serving would move those updates by it.
    const refuted = this.#refutedSorts.get(view.type);
    for (const candidate of options) {
      if (
        candidate.rule === "sorted" &&
        refuted?.has(sortRuleKey(candidate)) === true
      )
        continue;
      this.#state.reinsert(view.type, line.collection, inserted, candidate);
      const outcome = this.#check(view, record);
      if (outcome?.pass === true) {
        draft.plan.insert = candidate;
        return outcome;
      }
    }
    if (draft.plan.insert !== null)
      this.#state.reinsert(
        view.type,
        line.collection,
        inserted,
        draft.plan.insert,
      );
    return undefined;
  }
}

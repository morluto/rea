import type {
  StateRecordChronology,
  StateRecordFacts,
} from "../environment/StateRecordChronology.js";
import { jsonTextCodeUnits } from "../jsonSerialization.js";
import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  isObject,
  locateItem,
  at,
  type JsonObject,
  type ParsedRequestBody,
  requestJson,
  type StateDocument,
  type StateEntity,
  type StateToolFacts,
  type StateType,
  type StateView,
} from "./environmentStateRules.js";
import {
  updatedEntity,
  updatedFields,
  recordedGeneratedValue,
} from "./environmentStateWriteApply.js";
import {
  collectionTarget,
  entityTarget,
  itemTarget,
  type SimulatedState,
} from "./environmentStateWriteChecks.js";
import {
  compareValues,
  explainUpdate,
  responseShapeOf,
} from "./environmentStateWriteExplain.js";
import { otherFields } from "./environmentStateWriteGenerated.js";
import {
  contradictsEarlierCalls,
  defaultsDisagree,
  disagreesWithCall,
  keptFields,
  rememberCall,
  appliedUpdate,
  type UpdateCall,
  conflictsWithPlan,
  refinedBody,
  reconciledUpdateRule,
  toggledRules,
} from "./environmentStateWriteCalls.js";
import {
  laterObservation,
  respelledInstant,
  shownBefore,
  viewFields,
  type Observed,
  type ObservationSearch,
  type ObservedRead,
} from "./environmentStateWriteObserve.js";
import {
  plannedBody,
  readSpellsCoarser,
  readSpelledClocks,
  restampedFields,
} from "./environmentStateWriteStamps.js";
import { readClock } from "../environment/environmentStateWriteValues.js";
import type { CreateEvidence } from "./environmentStateWriteExplain.js";
import {
  noteAmpersands,
  noteHeldAmpersands,
  type AmpersandSpelling,
} from "./environmentStateWriteCreateCalls.js";
import {
  fittedClockFormat,
  matchesClockFormat,
  noteFixedWidths,
} from "../environment/environmentStateWriteClockFormats.js";
import {
  actionItemPath,
  observationNeeds,
} from "./environmentStateWriteAddress.js";
import {
  keptOrders,
  pathValuesOf,
  siblingTrimmedClocks,
  type FieldRule,
  type InsertRule,
  type StateWritePlan,
  type WriteCall,
  type WriteReason,
  type WriteResponse,
} from "./environmentStateWriteRules.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface WriteDraft {
  readonly plan: Mutable<StateWritePlan>;
  observed: JsonObject | undefined;
  candidates: InsertRule[];
  readonly confirmed: number[];
  contradictedBy: number | undefined;
  sideEffect: boolean;
  calls: number;
  numericReceipt?: { first: number; distinct: boolean; mismatch: boolean };
  readonly updates: UpdateCall[];
  readonly sequences: Map<string, number>;
  readonly starts: Map<string, number>;
  readonly createCollections: string[];
  readonly sentLargest: Map<string, number>;
  readonly linked?: string | undefined;
  readonly steady: Set<string>;
  readonly unstamped: Set<string>;
  readonly kept: Set<string>;
  readonly fixedWidth: Map<string, JsonValue>;
  exemplarInput?: CreateEvidence | undefined;
  readonly ampersands: Map<string, AmpersandSpelling>;
}

export const clockEvidence = (
  draft: WriteDraft,
  field: string,
): JsonValue | undefined =>
  draft.fixedWidth.get(field) ?? ownMember(draft.observed, field);

type UpdateObservation = Observed & {
  readonly readFields?: readonly string[];
};

export interface WriteIo {
  readonly withBody: <T>(
    ordinal: number,
    use: (body: JsonValue | undefined) => T,
  ) => T;
  readonly requestBody: (ordinal: number) => ParsedRequestBody;
  readonly withRequestBody: <T>(
    ordinal: number,
    use: (body: ParsedRequestBody) => T,
  ) => T;
  readonly emptyResponse: (ordinal: number) => boolean;
  readonly retain: (bytes: number) => void;
  readonly queryOf: (ordinal: number) => string | null | undefined;
}

export interface WriteSimulationInput {
  readonly tools: readonly StateToolFacts[];
  readonly records: readonly StateRecordFacts[];
  readonly readOnly: ReadonlySet<string>;
  readonly chronology: StateRecordChronology;
  readonly views: ReadonlyMap<string, StateView>;
  readonly types: readonly StateType[];
  readonly entities: readonly StateEntity[];
  readonly documents: readonly StateDocument[];
  readonly volatileOf: (type: string) => ReadonlySet<string>;
  readonly io: WriteIo;
}

export interface EffectContext {
  readonly state: SimulatedState;
  readonly io: WriteIo;
  readonly records: readonly StateRecordFacts[];
  readonly chronology: StateRecordChronology;
  readonly overlapsWrite: (
    record: StateRecordFacts,
    exclude?: number,
  ) => boolean;
  readonly isWrite: (record: StateRecordFacts) => boolean;
  readonly viewOf: (ordinal: number) => StateView | undefined;
  readonly checkedCollections?: (type: string) => Iterable<string>;
  readonly idField: (type: string) => string;
  readonly volatileOf: (type: string) => ReadonlySet<string>;
  readonly observed: (ordinal: number) => void;
  readonly unknown: (type: string, collection: string, id: string) => boolean;
  readonly initialDocument: (tool: string) => StateDocument | undefined;
  readonly startedWith: (type: string) => readonly StateEntity[];
  readonly laterFields: (type: string) => ReadonlySet<string>;
  readonly pending: (target: string) => boolean;
}

export interface WriteStep {
  readonly record: StateRecordFacts;
  readonly index: number;
  readonly tool: StateToolFacts;
  readonly observeOnly: boolean;
  readonly pinned: boolean;
  readonly response?: WriteResponse;
  readonly responseObservation?: Observed | null;
}

export type EffectResult =
  | {
      readonly kind: "applied";
      readonly targets: readonly string[];
      readonly entity?: WrittenEntity;
      readonly fields?: readonly string[];
      readonly pointers?: boolean;
      readonly overwrites?: readonly string[];
      readonly changed?: {
        readonly fields: readonly string[];
        readonly accumulated: readonly string[];
      };
      readonly inserted?: string;
      readonly responseFields?: JsonObject;
    }
  | {
      readonly kind: "observed";
      readonly targets: readonly string[];
      readonly entity?: WrittenEntity;
    }
  | { readonly kind: "unknown" };

export interface WrittenEntity {
  readonly type: string;
  readonly collection: string;
  readonly id: string;
}

export const UNKNOWN: EffectResult = { kind: "unknown" };

export const built = (draft: WriteDraft): boolean =>
  draft.plan.exemplar_ordinal !== null;

export const fail = (
  draft: WriteDraft,
  step: WriteStep,
  reason: WriteReason,
): void => {
  if (!built(draft) && !step.observeOnly) draft.plan.reason = reason;
};

export const refuse = (
  draft: WriteDraft,
  step: WriteStep,
  reason: WriteReason,
): void => {
  if (!step.observeOnly) draft.plan.reason = reason;
};

export const requestBodyPlan = (
  context: EffectContext,
  step: WriteStep,
  draft: WriteDraft,
  observed?: JsonObject,
) =>
  step.pinned
    ? plannedBody(
        requestJson(context.io.requestBody(step.record.ordinal)),
        { built: built(draft), envelope: draft.plan.body?.envelope },
        (member) => observed !== undefined && Object.hasOwn(observed, member),
      )
    : undefined;

export const callOf = (
  step: WriteStep,
  body: JsonObject | undefined,
): WriteCall => ({
  path: step.record.path,
  pathValues:
    pathValuesOf(step.tool.path_template, step.record.path) ?? new Map(),
  body,
});

export const referencedIn =
  (context: EffectContext) =>
  (type: string, id: string): JsonObject[] =>
    context.state
      .ofType(type)
      .flatMap((entity) => (entity.id === id ? [entity.fields] : []));

export const startOf = (
  context: EffectContext,
  step: WriteStep,
): number | undefined =>
  context.chronology.timeline === "recorded-start-time"
    ? step.record.timing.start?.ms
    : undefined;

export const searchFrom = (context: EffectContext, step: WriteStep) => ({
  records: context.records,
  from: step.index,
  chronology: context.chronology,
  overlapsWrite: context.overlapsWrite,
  viewOf: context.viewOf,
  withBody: context.io.withBody,
  queryOf: context.io.queryOf,
});

interface ItemReadTarget extends WrittenEntity {
  readonly idField: string;
}

export const itemReads = (context: EffectContext, entity: ItemReadTarget) => ({
  ...entity,
  held: () => true,
  isWrite: context.isWrite,
  sameItem: (record: StateRecordFacts) => {
    const found = itemTarget(context.state, entity.type, record);
    return found.collection === entity.collection && found.id === entity.id;
  },
});

const updatedObservation = (
  context: EffectContext,
  step: WriteStep,
  entity: ItemReadTarget,
  observing: {
    readonly required: readonly string[];
    readonly borrow: boolean;
  },
): UpdateObservation | undefined => {
  const { required, borrow } = observing;
  const own =
    step.responseObservation === undefined
      ? context.io.withBody(
          step.record.ordinal,
          (body): Observed | undefined => {
            const located =
              body === undefined
                ? undefined
                : locateItem(body, entity.id, entity.idField);
            const object =
              located === undefined ? undefined : at(body!, located.pointer);
            return located !== undefined && isObject(object)
              ? {
                  ordinal: step.record.ordinal,
                  pointer: located.pointer,
                  object,
                  id: entity.id,
                }
              : undefined;
          },
        )
      : (step.responseObservation ?? undefined);
  if (
    own !== undefined &&
    required.every((field) => Object.hasOwn(own.object, field))
  )
    return own;
  if (!borrow) return undefined;
  const later = laterObservation(searchFrom(context, step), {
    ...itemReads(context, entity),
    covers: (view) => {
      let fields: Set<string> | undefined;
      return required.every((field, index) =>
        index < 3
          ? view.fields.includes(field)
          : (fields ??= new Set(view.fields)).has(field),
      );
    },
  });
  if (later === undefined) return own;
  const readFields = viewFields(context.viewOf(later.ordinal));
  context.observed(later.ordinal);
  const object = { ...own?.object, ...later.object };
  for (const field of readFields ?? [])
    if (!Object.hasOwn(later.object, field)) delete object[field];
  return {
    ...later,
    object,
    ...(readFields === undefined ? {} : { readFields }),
  };
};

const refineUpdate = (
  context: EffectContext,
  draft: WriteDraft,
  evidence: {
    readonly after: Observed;
    readonly explained: ReturnType<typeof explainUpdate>;
  },
): void => {
  const { plan } = draft;
  const body = refinedBody(plan.body!, evidence.explained.body, {
    observed: draft.observed!,
    stored: evidence.after.object,
  });
  retainFixed(context.io, body.fixed.slice(plan.body!.fixed.length));
  plan.body = body;
  const ruled = new Set(plan.rules.map((rule) => rule.field));
  const later = new Map(
    evidence.explained.rules.map((rule) => [rule.field, rule]),
  );
  plan.rules = [
    ...plan.rules.map((rule) => {
      const shown = later.get(rule.field);
      return shown === undefined
        ? rule
        : (reconciledUpdateRule(rule, shown, draft.kept, {
            entity: evidence.after.object,
            ampersands: draft.ampersands,
          }) ?? rule);
    }),
    ...evidence.explained.rules.filter((rule) => !ruled.has(rule.field)),
  ];
};

export const retainFixed = (
  io: Pick<WriteIo, "retain">,
  fixed: readonly { readonly sent: JsonValue }[],
): void => {
  if (fixed.length > 0) io.retain(64 + jsonTextCodeUnits(fixed) * 2);
};

export const retainCreateExemplar = (
  io: Pick<WriteIo, "retain">,
  input: CreateEvidence,
  rules: readonly FieldRule[],
): CreateEvidence | undefined => {
  if (
    !Object.entries(input.entity).some(
      ([field, value]) =>
        typeof value === "string" &&
        !rules.some((rule) => rule.field === field),
    )
  )
    return undefined;
  const references = [...new Set([input.collection, input.type])].reduce(
    (count, items) => count + items.length,
    0,
  );
  io.retain(
    192 +
      references * 8 +
      jsonTextCodeUnits(input.call.body) * 2 +
      input.call.path.length * 2 +
      [...input.call.pathValues].reduce(
        (bytes, [key, value]) => bytes + 64 + (key.length + value.length) * 2,
        0,
      ),
  );
  return input;
};

const outcomes = (
  context: EffectContext,
  entity: StateEntity,
  shown: JsonObject,
) => {
  const { type, collection, id } = entity;
  const targets = [
    entityTarget(type, collection, id),
    collectionTarget(type, collection),
  ];
  const target = { type, collection, id };
  const recorded = (): EffectResult => {
    context.state.put(updatedEntity(entity, { ...entity.fields, ...shown }));
    return { kind: "observed", targets, entity: target };
  };
  return { targets, target, recorded };
};

const spelledReadBack = (
  context: EffectContext,
  step: WriteStep,
  target: ItemReadTarget,
  call: { readonly rules: readonly FieldRule[]; readonly after: JsonObject },
): ObservedRead | undefined => {
  const read = laterObservation(
    searchFrom(context, step),
    itemReads(context, target),
  );
  if (read === undefined || context.viewOf(read.ordinal)?.shape !== "item")
    return undefined;
  const respelled = call.rules.some((rule) => {
    if (rule.rule !== "clock") return false;
    const [own, shown] = [
      ownMember(call.after, rule.field),
      ownMember(read.object, rule.field),
    ];
    return respelledInstant(own, shown) && readSpellsCoarser(own, shown);
  });
  return respelled
    ? { ordinal: read.ordinal, pointer: read.pointer, shape: "item" }
    : undefined;
};

const keptRead = (
  search: ObservationSearch,
  read: ObservedRead | undefined,
): JsonObject | undefined =>
  read === undefined
    ? undefined
    : search.withBody(read.ordinal, (body) => {
        const object = body === undefined ? undefined : at(body, read.pointer);
        return isObject(object) ? object : undefined;
      });

const buildUpdate = (
  context: EffectContext,
  draft: WriteDraft,
  step: WriteStep,
  evidence: {
    readonly after: Observed;
    readonly explained: ReturnType<typeof explainUpdate>;
    readonly idField: string;
  },
): void => {
  if (built(draft)) {
    refineUpdate(context, draft, evidence);
    return;
  }
  retainFixed(context.io, evidence.explained.body.fixed);
  const { ordinal } = step.record;
  const envelope = requestBodyPlan(
    context,
    step,
    draft,
    evidence.after.object,
  )?.envelope;
  Object.assign(draft.plan, {
    exemplar_ordinal: ordinal,
    observation: {
      ordinal: evidence.after.ordinal,
      pointer: evidence.after.pointer,
    },
    response:
      step.response ??
      context.io.withBody(ordinal, (response) =>
        responseShapeOf(ordinal, response, context.io.emptyResponse(ordinal), {
          idField: evidence.idField,
          id: evidence.after.id,
        }),
      ),
    body: {
      ...evidence.explained.body,
      ...(envelope === undefined ? {} : { envelope }),
    },
    rules: evidence.explained.rules,
  });
  draft.observed = evidence.after.object;
  const held = context.state.ofType(draft.plan.target!);
  for (const entity of held) noteFixedWidths(draft.fixedWidth, entity.fields);
  noteHeldAmpersands(
    draft.ampersands,
    evidence.explained.rules,
    held.map((entity) => entity.fields),
  );
};

export const applyUpdate = (
  context: EffectContext,
  draft: WriteDraft,
  step: WriteStep,
): EffectResult => {
  const action = draft.plan.address?.by === "action";
  const named = itemTarget(context.state, draft.plan.target!, {
    path: action ? actionItemPath(step.record.path) : step.record.path,
  });
  return updateEntity(context, draft, step, { ...named, request: true });
};

export const updateEntity = (
  context: EffectContext,
  draft: WriteDraft,
  step: WriteStep,
  named: {
    readonly collection: string;
    readonly id: string;
  } & ({ readonly request: true } | { readonly body: JsonObject | undefined }),
): EffectResult => {
  const type = draft.plan.target!;
  const idField = context.idField(type);
  const { collection, id } = named;
  const needs = observationNeeds(
    draft.plan,
    {
      collection,
      id,
      type,
      idField,
      body: "body" in named ? named.body : undefined,
    },
    context.pending,
  );
  const entity = context.state.entity(type, collection, id);
  const after =
    entity === undefined
      ? undefined
      : updatedObservation(
          context,
          step,
          { type, idField, collection, id },
          needs,
        );
  if (entity === undefined || after === undefined) {
    fail(draft, step, "no-observation");
    return UNKNOWN;
  }
  const { targets, target, recorded } = outcomes(context, entity, after.object);
  if (context.unknown(type, collection, id)) return recorded();
  const body =
    "body" in named
      ? named.body
      : draft.plan.address?.by === "action" &&
          step.pinned &&
          context.io.requestBody(step.record.ordinal).kind === "absent"
        ? {}
        : requestBodyPlan(context, step, draft, after.object)?.object;
  if (step.observeOnly || body === undefined) {
    fail(draft, step, "body-unusable");
    return recorded();
  }
  const call = { ...callOf(step, body), body };
  const fitted = fitUpdateClocks(
    draft,
    after.object,
    explainUpdate({
      before: entity.fields,
      after: after.object,
      call,
      method: step.tool.method,
      idField,
      id,
      startMs: startOf(context, step),
      ...(after.readFields === undefined
        ? {}
        : { readFields: after.readFields }),
      others: otherFields(context.state.ofType(type), { collection, id }),
      shown: shownBefore(context.viewOf, entity, after.ordinal),
      named: (named) => context.state.named(named),
      action: needs.action,
      references: draft.plan.rules.filter((rule) => rule.rule === "reference"),
    }),
  );
  const { rules, later } = toggledRules(
    fitted.rules,
    fitted.explained.rules,
    entity.fields,
    draft.steady,
    draft.updates,
  );
  const explained = { ...fitted.explained, rules: later };
  for (const member of keptOrders(call.body, after.object))
    draft.kept.add(member);
  if (explained.unexplained.length > 0) {
    refuse(draft, step, "unexplained-change");
    return recorded();
  }
  const read = laterObservation(
    searchFrom(context, step),
    itemReads(context, { type, idField, collection, id }),
  )?.object;
  if (
    built(draft) &&
    (contradictsPlan(
      { ...draft, plan: { ...draft.plan, rules } },
      entity.fields,
      after.object,
      explained,
    ) ||
      defaultsDisagree(explained.body.defaults, { earlier: draft.updates }, [
        ...rules,
        ...explained.rules,
      ]) ||
      defaultsDisagree(
        draft.plan.body?.defaults,
        { earlier: [], sent: body, after: { ...read, ...after.object } },
        [...rules, ...explained.rules],
      ))
  ) {
    refuse(draft, step, "unexplained-change");
    return recorded();
  }
  draft.plan.rules = rules;
  noteFixedWidths(draft.fixedWidth, after.object);
  buildUpdate(context, draft, step, { after, explained, idField });
  const readBack = spelledReadBack(
    context,
    step,
    { type, idField, collection, id },
    { rules: explained.rules, after: after.object },
  );
  if (
    readBack !== undefined &&
    draft.plan.observation !== null &&
    draft.plan.observation.read === undefined
  )
    Object.assign(draft.plan, {
      observation: { ...draft.plan.observation, read: readBack },
    });
  noteAmpersands(draft.ampersands, explained.rules, after.object);
  const written = updatedFields(
    draft.plan,
    { before: entity.fields, observed: draft.observed! },
    { ...call, id },
    (rule) =>
      recordedGeneratedValue(
        rule,
        ownMember(entity.fields, rule.field),
        ownMember(after.object, rule.field),
      ),
    referencedIn(context),
  );
  const kept = keptFields(entity.fields, after.object);
  const disagrees =
    written.ok &&
    disagreesWithCall(draft.plan.rules, {
      written: written.value,
      after: after.object,
      kept,
    });
  if (!written.ok || disagrees) {
    refuse(draft, step, "unexplained-change");
    return recorded();
  }
  rememberCall(
    context.io.retain,
    draft,
    { before: entity.fields, after: after.object, sent: body, kept, read },
    explained.unstamped,
  );
  const search = searchFrom(context, step);
  const stored = readSpelledClocks(
    draft.plan.rules,
    restampedFields(
      search,
      itemReads(context, { type, idField, collection, id }),
      written.value,
      draft.plan.rules,
    ),
    keptRead(search, draft.plan.observation?.read),
  );
  context.io.retain(
    64 +
      jsonTextCodeUnits(stored) * 2 +
      (stored === written.value ? 0 : jsonTextCodeUnits(written.value) * 2),
  );
  context.state.put(updatedEntity(entity, stored));
  return {
    ...appliedUpdate(draft.plan, { targets, target }, entity.fields, {
      written: stored,
      body,
    }),
    responseFields: written.value,
  };
};

const fitUpdateClocks = (
  draft: WriteDraft,
  after: JsonObject,
  explained: ReturnType<typeof explainUpdate>,
): {
  readonly explained: ReturnType<typeof explainUpdate>;
  readonly rules: FieldRule[];
} => {
  if (!built(draft) || !draft.plan.rules.some(({ rule }) => rule === "clock"))
    return { explained, rules: draft.plan.rules };
  const byField = new Map<string, FieldRule>();
  for (const rule of explained.rules)
    if (!byField.has(rule.field)) byField.set(rule.field, rule);
  const rules = draft.plan.rules.map((rule) => {
    const later = byField.get(rule.field);
    if (
      rule.rule !== "clock" ||
      later?.rule !== "clock" ||
      JSON.stringify(later.format) === JSON.stringify(rule.format)
    )
      return rule;
    const format = fittedClockFormat(
      rule.format,
      ownMember(after, rule.field),
      clockEvidence(draft, rule.field),
    );
    return format === undefined ? rule : { ...rule, format };
  });
  const fitted = siblingTrimmedClocks(
    rules,
    draft.observed,
    after,
    Object.fromEntries(draft.fixedWidth),
  );
  const planned = new Map(fitted.map((rule) => [rule.field, rule]));
  return {
    explained: {
      ...explained,
      rules: explained.rules.map((rule) => {
        const held = planned.get(rule.field);
        return rule.rule === "clock" &&
          held?.rule === "clock" &&
          matchesClockFormat(
            held.format,
            readClock(ownMember(after, rule.field)),
          )
          ? { ...rule, format: held.format }
          : rule;
      }),
    },
    rules: fitted,
  };
};

const contradictsGeneratedClock = (
  before: JsonObject,
  after: JsonObject,
  rules: readonly FieldRule[],
  explained: ReturnType<typeof explainUpdate>,
): boolean =>
  rules.some((rule) => {
    if (
      rule.rule !== "clock" ||
      !Object.hasOwn(after, rule.field) ||
      explained.unstamped.includes(rule.field) ||
      explained.rules.some(
        (candidate) =>
          candidate.field === rule.field && candidate.rule === "held-clock",
      )
    )
      return false;
    const previous = readClock(ownMember(before, rule.field));
    if (previous === undefined) return false;
    const next = readClock(after[rule.field]);
    return (
      !explained.rules.some(
        (candidate) =>
          candidate.field === rule.field && candidate.rule === "clock",
      ) ||
      next === undefined ||
      compareValues(after[rule.field], ownMember(before, rule.field))! <= 0
    );
  });

const contradictsPlan = (
  draft: WriteDraft,
  before: JsonObject,
  after: JsonObject,
  explained: ReturnType<typeof explainUpdate>,
): boolean =>
  contradictsEarlierCalls(draft, explained.rules) ||
  contradictsGeneratedClock(before, after, draft.plan.rules, explained) ||
  conflictsWithPlan(draft.plan, explained, draft.kept, {
    entity: after,
    ampersands: draft.ampersands,
  });

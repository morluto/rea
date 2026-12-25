import { isSuccessfulHttpStatus } from "../../domain/httpResponseStatus.js";
import { hasRepeatedQueryArgument } from "./environmentTools.js";
import { stateBodyJson } from "../../domain/analysisView/EnvironmentStateAccumulator.js";
import {
  isObject,
  ownMember,
  collectionMatch,
  collectionPathOf,
  decodedSegment,
  listItems,
  listsAll,
  missingRequiredFields,
  renderStateEntity,
  renderStateList,
  replaceAt,
  scalarText,
  type JsonObject,
  type RecordedViewReason,
  type StateEntity,
  type SuppliedSegment,
  type StateItemView,
  type StateListView,
  type StateView,
} from "../../domain/analysisView/environmentStateRules.js";
import { pageBound } from "../../domain/analysisView/environmentStatePaging.js";
import { replayReason } from "../../domain/analysisView/environmentStateVariants.js";
import { isAbsence } from "../../domain/analysisView/environmentStateWriteChecks.js";
import { updatedEntity } from "../../domain/analysisView/environmentStateWriteApply.js";
import {
  evaluateQuery,
  renderQueryList,
} from "../../domain/analysisView/environmentStateListQuery.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { jsonByteLength } from "../../domain/jsonSerialization.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  replayAnswer,
  replayEnvironmentTool,
  selectReplayExchange,
  type ObservedQuery,
  type ReplayArguments,
  type ReplayResult,
  type ReplaySelection,
} from "./environmentReplay.js";
import {
  ENVIRONMENT_SERVE_OPERATION,
  REPLAY_BODY_LIMIT_BYTES,
  type EnvironmentManifestTool,
  type EnvironmentSource,
  type RecordedExchange,
} from "./environmentSource.js";
import {
  callQuery,
  callSegments,
  checkedLine,
  fallbackListLine,
} from "./environmentStateCallLines.js";
import type { EnvironmentStateStore } from "./environmentStateStore.js";

export type StateProvenance =
  | {
      readonly source: "recording";
      readonly reason:
        | RecordedViewReason
        | "no-view"
        | "query-multiplicity"
        | "unrecorded-request"
        | "page-exceeded"
        | "projection"
        | "variant";
    }
  | (Pick<StateEntity, "type" | "collection" | "id"> & {
      readonly source: "state";
      readonly view: "item";
    })
  | (Pick<StateEntity, "type" | "collection"> & {
      readonly source: "state";
      readonly view: "list";
      readonly membership: "all" | "query" | "recorded";
      readonly listed: number;
    })
  | {
      readonly source: "state";
      readonly view: "document" | "document-write";
      readonly path: string;
    }
  | (Pick<StateEntity, "type" | "collection" | "id"> & {
      readonly source: "state";
      readonly view: "create" | "update" | "delete" | "missing";
      readonly ids?: readonly string[];
    });

export interface StateAnswer extends ReplayResult {
  readonly state: StateProvenance;
}

export interface StateServing {
  readonly source: EnvironmentSource;
  readonly store: EnvironmentStateStore;
}

export const refused = (
  tool: EnvironmentManifestTool,
  userMessage: string,
): AnalysisError =>
  new AnalysisInputError(ENVIRONMENT_SERVE_OPERATION, { userMessage }, [
    { path: ["tool"], reason: "invalid_value", expected: tool.name },
  ]);

const shownEntity = (
  tool: EnvironmentManifestTool,
  view: StateItemView | StateListView,
  entity: StateEntity,
  volatile: ReadonlySet<string>,
): Result<JsonObject, AnalysisError> => {
  const missing = missingRequiredFields(entity, view, volatile);
  return missing.length === 0
    ? ok(renderStateEntity(entity, view, volatile))
    : err(
        refused(
          tool,
          `The state holds no complete ${view.type} entity ${entity.id} in ${entity.collection}: it lacks fields this tool's responses always carried: ${missing.join(", ")}.`,
        ),
      );
};

const fromRecording = (
  source: EnvironmentSource,
  tool: EnvironmentManifestTool,
  args: ReplayArguments,
  reason: Extract<StateProvenance, { source: "recording" }>["reason"],
  observedQuery?: ObservedQuery,
): Result<StateAnswer, AnalysisError> => {
  const replayed = replayEnvironmentTool(source, tool, args, observedQuery);
  return replayed.ok
    ? ok({ ...replayed.value, state: { source: "recording", reason } })
    : replayed;
};

const replayedCall = (
  source: EnvironmentSource,
  view: StateItemView | StateListView,
  call: ReadonlyMap<string, string>,
): "projection" | "variant" | undefined =>
  replayReason(
    view,
    new Map([...call].map(([name, value]) => [name, [value]])),
    (ordinal) => source.exchanges.get(ordinal)?.query,
  );

export const recordedJson = (
  exchange: RecordedExchange,
): JsonValue | undefined => stateBodyJson(exchange.contentType, exchange);

export const stateAnswer = (
  serving: StateServing,
  base: ReplaySelection,
  body: JsonValue,
  state: StateProvenance,
): Result<StateAnswer, AnalysisError> => {
  const bytes = jsonByteLength(body);
  if (bytes > REPLAY_BODY_LIMIT_BYTES)
    return err(
      new AnalysisResourceConstraintError(
        ENVIRONMENT_SERVE_OPERATION,
        "capacity",
        "The answer rendered from the state exceeds the reply body limit",
        { max_body_bytes: REPLAY_BODY_LIMIT_BYTES, body_bytes: bytes },
        fixedAllowanceOptions("The state answer body allowance", "bytes", {
          limit: REPLAY_BODY_LIMIT_BYTES,
          unit: "bytes",
          narrowing:
            "Load a smaller state with data/add; the state is not cut to fit.",
        }),
      ),
    );
  return ok({
    ...replayAnswer(serving.source, base.exchange, base.exact, {
      body,
      truncated: false,
    }),
    state,
  });
};

export interface ItemCall {
  readonly segments: readonly SuppliedSegment[];
  readonly id: string;
  readonly literal?: boolean;
}

export const itemCall = (
  tool: EnvironmentManifestTool,
  args: ReplayArguments,
  action = false,
): ItemCall | undefined => {
  const segments = callSegments(tool, args);
  if (action && segments?.pop()?.supplied !== false) return undefined;
  const last = segments?.pop();
  return segments !== undefined && last?.supplied === true
    ? { segments, id: last.text }
    : undefined;
};

const startedWithItem = (
  store: EnvironmentStateStore,
  type: string,
  call: ItemCall,
): boolean => {
  const ids = new Set([decodedSegment(call.id), call.id]);
  return store
    .startedWith(type)
    .some(
      (entity) =>
        ids.has(entity.id) &&
        collectionMatch(entity.collection, call.segments) !== undefined,
    );
};

const callNamed = (
  collections: readonly string[],
  call: ItemCall,
  find: (collection: string, id: string) => StateEntity | undefined,
): StateEntity | undefined => {
  const ids =
    call.literal === true
      ? [call.id]
      : [...new Set([decodedSegment(call.id), call.id])];
  const candidates = collections
    .flatMap((collection) => {
      const verbatim = collectionMatch(collection, call.segments);
      return verbatim === undefined ? [] : [{ collection, verbatim }];
    })
    .sort((left, right) => right.verbatim - left.verbatim);
  for (const { collection } of candidates)
    for (const id of ids) {
      const entity = find(collection, id);
      if (entity !== undefined) return entity;
    }
  return undefined;
};

export const namedEntity = (
  store: EnvironmentStateStore,
  type: string,
  call: ItemCall,
): StateEntity | undefined =>
  callNamed(store.collectionsOf(type), call, (collection, id) =>
    store.entity(type, collection, id),
  );

export const softDeleteFlag = (
  serving: StateServing,
  type: string,
): string | undefined => {
  for (const view of serving.store.state.views.values())
    if (
      view.shape === "item" &&
      view.type === type &&
      view.deleted_flag !== undefined
    )
      return view.deleted_flag;
  return undefined;
};

export const deleteAnswerFields = (
  serving: StateServing,
  type: string,
  fields: JsonObject,
  shown: JsonValue | undefined,
): JsonObject => {
  const flag = softDeleteFlag(serving, type);
  const value =
    flag === undefined || !isObject(shown) ? undefined : ownMember(shown, flag);
  return value === undefined ? fields : { ...fields, [flag!]: value };
};

const deletedEntity = (
  serving: StateServing,
  type: string,
  call: ItemCall,
): StateEntity | undefined => {
  const { store } = serving;
  const entity = callNamed(
    store.knownCollectionsOf(type),
    call,
    (collection, id) => store.deleted(type, collection, id),
  );
  if (entity === undefined) return undefined;
  const flag = softDeleteFlag(serving, type);
  return flag === undefined
    ? entity
    : updatedEntity(entity, { ...entity.fields, [flag]: true });
};

export const missingAnswer = (
  serving: StateServing,
  tool: EnvironmentManifestTool,
  type: string,
  call: ItemCall,
): Result<StateAnswer, AnalysisError> => {
  const { id, segments } = call;
  const collection = `/${segments.map(({ text }) => text).join("/")}`;
  const nullAbsence = tool.method === "GET";
  const latestAbsence = (ordinals: readonly number[]) =>
    ordinals
      .map((ordinal) => serving.source.exchanges.get(ordinal))
      .filter(
        (exchange): exchange is RecordedExchange =>
          exchange !== undefined &&
          (isAbsence(exchange.status) ||
            (nullAbsence &&
              isSuccessfulHttpStatus(exchange.status) &&
              recordedJson(exchange) === null)),
      )
      .at(-1);
  const itemTools = new Set(
    [...serving.store.state.views.values()].flatMap((view) =>
      view.shape === "item" && view.type === type ? [view.tool] : [],
    ),
  );
  const recorded =
    latestAbsence(tool.record_ordinals) ??
    latestAbsence(
      serving.source.manifest.tools
        .filter((candidate) => itemTools.has(candidate.name))
        .flatMap((candidate) => candidate.record_ordinals),
    );
  if (recorded === undefined)
    return err(
      refused(
        tool,
        `The state holds no ${type} entity ${id} in ${collection}.`,
      ),
    );
  return ok({
    ...replayAnswer(serving.source, recorded, false),
    state: { source: "state", view: "missing", type, collection, id },
  });
};

const answerItem = (
  serving: StateServing,
  tool: EnvironmentManifestTool,
  view: StateItemView,
  args: ReplayArguments,
  observedQuery?: ObservedQuery,
): Result<StateAnswer, AnalysisError> => {
  const { source, store } = serving;
  const call = itemCall(tool, args);
  if (call === undefined)
    return err(refused(tool, `Tool ${tool.name} needs every path argument.`));
  const held = namedEntity(store, view.type, call);
  const replayed = replayedCall(source, view, callQuery(tool, args));
  const entity =
    held ??
    (replayed === undefined
      ? deletedEntity(serving, view.type, call)
      : undefined);
  if (entity === undefined) {
    if (
      replayed !== undefined &&
      !store.createdInto(view.type) &&
      !startedWithItem(store, view.type, call) &&
      selectReplayExchange(tool, source.exchanges, args, { observedQuery })
        ?.exact === true
    )
      return fromRecording(source, tool, args, replayed, observedQuery);
    return missingAnswer(serving, tool, view.type, call);
  }
  if (replayed !== undefined)
    return fromRecording(source, tool, args, replayed, observedQuery);
  const shown = shownEntity(
    tool,
    view,
    entity,
    new Set(store.type(view.type)?.volatile_fields),
  );
  if (!shown.ok) return shown;
  const base = source.exchanges.get(view.envelope_ordinal);
  const envelope = base === undefined ? undefined : recordedJson(base);
  if (base === undefined || envelope === undefined)
    return err(
      refused(tool, `Tool ${tool.name} has no usable recorded envelope.`),
    );
  const exact =
    selectReplayExchange(tool, source.exchanges, args, {
      observedQuery,
      eligibleOrdinals: new Set([base.ordinal]),
    })?.exact === true;
  return stateAnswer(
    serving,
    { exchange: base, exact },
    replaceAt(envelope, view.pointer, shown.value),
    {
      source: "state",
      view: "item",
      type: view.type,
      collection: entity.collection,
      id: entity.id,
    },
  );
};

type StateDocumentView = Extract<StateView, { shape: "document" }>;

interface ListCall {
  readonly tool: EnvironmentManifestTool;
  readonly args: ReplayArguments;
  readonly observedQuery: ObservedQuery | undefined;
  readonly named: boolean;
}

const listSelection = (
  store: EnvironmentStateStore,
  { tool, args, named }: ListCall,
  view: StateListView,
  line: {
    readonly base: RecordedExchange;
    readonly recorded: readonly JsonObject[];
  },
):
  | {
      readonly members: readonly StateEntity[];
      readonly membership: "all" | "query" | "recorded";
      readonly total: number;
    }
  | undefined => {
  const collection = collectionPathOf(line.base, false);
  const values = callQuery(tool, args);
  const queried =
    view.query !== undefined &&
    (named
      ? view.query.record_ordinals.includes(line.base.ordinal)
      : values.size > 0);
  if (queried) {
    const computed = evaluateQuery(
      view.query!.parameters,
      values,
      store.inCollection(view.type, collection),
    );
    return computed === undefined
      ? undefined
      : { members: computed.page, membership: "query", total: computed.total };
  }
  if (listsAll(view, line.base.ordinal)) {
    const members = store.inCollection(view.type, collection);
    return { members, membership: "all", total: members.length };
  }
  const idField = store.type(view.type)?.id_field ?? "";
  const members = line.recorded.flatMap((item) => {
    const id = scalarText(ownMember(item, idField));
    const entity =
      id === undefined ? undefined : store.entity(view.type, collection, id);
    return entity === undefined ? [] : [entity];
  });
  return { members, membership: "recorded", total: members.length };
};

const answerList = (
  serving: StateServing,
  call: ListCall,
  view: StateListView,
  match: ReplaySelection,
): Result<StateAnswer, AnalysisError> => {
  const { source, store } = serving;
  const { tool, args, named, observedQuery } = call;
  const base = match.exchange;
  const envelope = recordedJson(base);
  const recorded =
    envelope === undefined ? undefined : listItems(envelope, view.pointer);
  if (envelope === undefined || recorded === undefined)
    return fromRecording(source, tool, args, "body-unusable", observedQuery);
  const size = named
    ? pageBound(base.query ?? undefined, recorded.length)
    : undefined;
  if (
    listsAll(view, base.ordinal) &&
    size !== undefined &&
    store.inCollection(view.type, collectionPathOf(base, false)).length > size
  )
    return fromRecording(source, tool, args, "page-exceeded", observedQuery);
  const selection = listSelection(store, call, view, { base, recorded });
  if (selection === undefined)
    return fromRecording(
      source,
      tool,
      args,
      "unrecorded-request",
      observedQuery,
    );
  const volatile = new Set(store.type(view.type)?.volatile_fields);
  const items: JsonObject[] = [];
  for (const entity of selection.members) {
    const shown = shownEntity(tool, view, entity, volatile);
    if (!shown.ok) return shown;
    items.push(shown.value);
  }
  const body =
    view.query === undefined || selection.membership === "recorded"
      ? renderStateList(view, envelope, items)
      : renderQueryList(
          { ...view, query: view.query },
          envelope,
          items,
          selection.total,
        );
  return stateAnswer(serving, match, body, {
    source: "state",
    view: "list",
    type: view.type,
    collection: collectionPathOf(base, false),
    membership: selection.membership,
    listed: items.length,
  });
};

const answerDocument = (
  serving: StateServing,
  tool: EnvironmentManifestTool,
  selection: ReplaySelection,
): Result<StateAnswer, AnalysisError> => {
  const current = serving.store.document(tool.name);
  if (current === undefined)
    return err(refused(tool, `The state holds no document for ${tool.name}.`));
  return stateAnswer(serving, selection, current.value, {
    source: "state",
    view: "document",
    path: current.path,
  });
};

const answerCheckedLine = (
  serving: StateServing,
  tool: EnvironmentManifestTool,
  view: StateListView | StateDocumentView,
  args: ReplayArguments,
  observedQuery?: ObservedQuery,
): Result<StateAnswer, AnalysisError> => {
  const named = checkedLine(
    serving.source,
    tool,
    view.checked_record_ordinals,
    args,
    observedQuery,
  );
  const recorded =
    view.shape === "list" && named === undefined
      ? checkedLine(
          serving.source,
          tool,
          tool.record_ordinals,
          args,
          observedQuery,
        )
      : undefined;
  if (
    recorded !== undefined &&
    recorded.exchange.status !== null &&
    !isSuccessfulHttpStatus(recorded.exchange.status)
  ) {
    return ok({
      ...replayAnswer(serving.source, recorded.exchange, recorded.exact),
      state: { source: "recording", reason: "variant" },
    });
  }
  const replayed =
    view.shape === "list"
      ? replayedCall(serving.source, view, callQuery(tool, args))
      : undefined;
  if (replayed !== undefined)
    return fromRecording(serving.source, tool, args, replayed, observedQuery);
  const base =
    named?.exchange ??
    (view.shape === "list"
      ? fallbackListLine(serving.source, tool, view, args, observedQuery)
      : undefined);
  if (base === undefined)
    return fromRecording(
      serving.source,
      tool,
      args,
      "unrecorded-request",
      observedQuery,
    );
  const selection = named ?? { exchange: base, exact: false };
  return view.shape === "list"
    ? answerList(
        serving,
        { tool, args, observedQuery, named: named !== undefined },
        view,
        selection,
      )
    : answerDocument(serving, tool, selection);
};

export const answerFromState = (
  serving: StateServing,
  tool: EnvironmentManifestTool,
  args: ReplayArguments,
  observedQuery?: ObservedQuery,
): Result<StateAnswer, AnalysisError> => {
  const repeated = hasRepeatedQueryArgument(tool, args);
  const view = repeated ? undefined : serving.store.state.views.get(tool.name);
  if (view === undefined || view.shape === "recorded") {
    const reason = repeated
      ? "query-multiplicity"
      : view === undefined
        ? "no-view"
        : view.reason;
    return fromRecording(serving.source, tool, args, reason, observedQuery);
  }
  switch (view.shape) {
    case "item":
      return answerItem(serving, tool, view, args, observedQuery);
    case "list":
    case "document":
      return answerCheckedLine(serving, tool, view, args, observedQuery);
  }
};

import { setImmediate } from "node:timers/promises";
import {
  at,
  collectionPathOf,
  isObject,
  listItems,
  ownMember,
  same,
  scalarText,
  type StateEntity,
  type StateListView,
  type StateItemView,
  type JsonObject,
} from "../../domain/analysisView/environmentStateRules.js";
import {
  environmentCollectionKey,
  environmentEntityKey,
} from "../../domain/analysisView/environmentStateIdentity.js";
import {
  mergeObservedEntity,
  type ObservedEntity,
} from "../../domain/analysisView/environmentStateMerge.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import type { EnvironmentSeedReport } from "../../domain/environmentBundleExport.js";
import { isSuccessfulHttpStatus } from "../../domain/httpResponseStatus.js";
import {
  isPortableBundleName,
  PORTABLE_BUNDLE_NAME_CONSTRAINT,
} from "../../domain/portableBundleName.js";
import { err, ok, type Result } from "../../domain/result.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  credentialScanWarnings,
  type EnvironmentBuildWarning,
} from "./environmentBuildReport.js";
import {
  bodyTools,
  matchProbeRequest,
  probeInputChecks,
  type InputCheck,
  type ProbeToolCall,
} from "./environmentCompareMatch.js";
import { probeRequests, type ProbeStep } from "./environmentCompareProbe.js";
import {
  inputError,
  parseCaptureEvidence,
  type EnvironmentSource,
  type ParsedEnvironmentCapture,
} from "./environmentSource.js";
import { servedCatalog, type EnvironmentState } from "./environmentState.js";
import { renderedFromState } from "./environmentStateAnswer.js";
import type { HeldDocument } from "./environmentStateDocument.js";
import { EnvironmentStateStore } from "./environmentStateStore.js";
import { environmentToolAnswer } from "./environmentToolAnswer.js";

/** Adapters open one caller-selected capture at a time, after checking all output names. */
export interface SeedInput<Failure> {
  readonly name: string;
  read(): Promise<Result<{ readonly value: unknown }, Failure>>;
}

export interface EnvironmentSeed {
  readonly text: string;
  readonly report: EnvironmentSeedReport;
  readonly warnings: EnvironmentBuildWarning[];
}

interface SeedContext {
  readonly source: EnvironmentSource;
  readonly state: EnvironmentState;
  readonly requiredCollections: readonly string[];
  readonly bodies: ReadonlySet<string>;
  readonly checks: ReadonlyMap<string, InputCheck>;
}

interface SeedCall {
  readonly step: ProbeStep;
  readonly call: ProbeToolCall;
  readonly write: boolean;
}

/** Only a complete, unfiltered read can supply initial values. */
const startingBody = ({ request, live }: ProbeStep) =>
  request.query === null &&
  live?.body.kind === "json" &&
  isSuccessfulHttpStatus(live.status) &&
  live.status !== 206
    ? live.body
    : undefined;

/** Empty collections have no entity keys. Include the paths of the primary
 * list observations as well as the collections known from individual rows. */
const primaryCollections = (
  source: EnvironmentSource,
  state: EnvironmentState,
): readonly string[] => {
  const paths = new Set(
    state.entities.map((entity) =>
      environmentCollectionKey(entity.type, entity.collection),
    ),
  );
  for (const view of state.views.values()) {
    if (view.shape !== "list") continue;
    for (const ordinal of view.checked_record_ordinals) {
      const exchange = source.exchanges.get(ordinal);
      if (exchange !== undefined)
        paths.add(
          environmentCollectionKey(
            view.type,
            collectionPathOf(exchange, false),
          ),
        );
    }
  }
  return [...paths];
};

const observedRows = (
  view: StateItemView | StateListView,
  body: JsonValue,
): JsonObject[] | undefined => {
  if (view.shape === "list") return listItems(body, view.pointer);
  const item = at(body, view.pointer);
  return isObject(item) ? [item] : undefined;
};

/** Collect every view of an identity. List insertion order is independent of
 * the order in which the detail views were opened. */
const observeRows = (
  {
    observed,
    listed,
  }: { observed: Map<string, ObservedEntity>; listed: Set<ObservedEntity> },
  view: StateItemView | StateListView,
  {
    collection,
    step,
    position,
    rows,
    field,
  }: {
    collection: string;
    step: ProbeStep;
    position: number;
    rows: readonly JsonObject[];
    field: string;
  },
): Result<void, string> => {
  const item = view.shape === "item";
  for (const [index, object] of rows.entries()) {
    const id = scalarText(ownMember(object, field));
    if (id === undefined)
      return err(
        `Record ${step.ordinal} has an item without the primary identity field.`,
      );
    const identity = environmentEntityKey(view.type, collection, id);
    let entity = observed.get(identity);
    if (entity === undefined) {
      entity = {
        type: view.type,
        collection,
        id,
        order: [position, index],
        observations: [],
      };
      observed.set(identity, entity);
    }
    entity.observations.push({
      position,
      index,
      ordinal: step.ordinal,
      tool: view.tool,
      item,
      object,
    });
    if (!item) {
      if (listed.has(entity))
        return err(
          `Record ${step.ordinal} repeats an item identity in one list.`,
        );
      listed.add(entity);
    }
  }
  return ok(undefined);
};

/** A seed replaces the whole state. Only a full list establishes membership
 * and order. Item reads may precede that list or supply additional fields. */
const initialContent = (
  context: SeedContext,
  calls: readonly SeedCall[],
): Result<{ entities: StateEntity[]; documents: HeldDocument[] }, string> => {
  const { state, requiredCollections } = context;
  const observed = new Map<string, ObservedEntity>();
  const listed = new Set<ObservedEntity>();
  const documents = new Map<string, HeldDocument>();
  const types = new Map(
    state.types.map((type) => [type.collection_template, type.id_field]),
  );
  const collections = new Set<string>();
  const observedTypes = new Set<string>();
  for (const [position, { step, call, write }] of calls.entries()) {
    if (write) break;
    const view = state.views.get(call.tool.name);
    const body = startingBody(step);
    if (body === undefined)
      return err(
        `Record ${step.ordinal} needs a complete, successful JSON GET without filters or paging before the first write.`,
      );
    if (view?.shape === "document") {
      if (!documents.has(view.tool))
        documents.set(view.tool, {
          tool: view.tool,
          path: step.request.path,
          value: body.value,
        });
      continue;
    }
    if (view?.shape !== "list" && view?.shape !== "item")
      return err(`Record ${step.ordinal} needs a state-backed read.`);
    const item = view.shape === "item";
    const collection = collectionPathOf(step.request, item);
    const key = environmentCollectionKey(view.type, collection);
    // Repeated lists are validated against the initial membership by checkCalls.
    if (!item && collections.has(key)) continue;
    const field = types.get(view.type);
    const rows = observedRows(view, body.value);
    if (field === undefined || rows === undefined)
      return err(
        `Record ${step.ordinal} does not match the primary ${view.shape} shape.`,
      );
    const added = observeRows({ observed, listed }, view, {
      collection,
      step,
      position,
      rows,
      field,
    });
    if (!added.ok) return added;
    if (!item) {
      collections.add(key);
      observedTypes.add(view.type);
    }
  }
  if (
    state.types.some((type) => !observedTypes.has(type.collection_template)) ||
    requiredCollections.some((key) => !collections.has(key)) ||
    state.documents.some((doc) => !documents.has(doc.tool))
  )
    return err(
      "Record a full GET for every state collection and document before writes. Include an empty list for an empty collection.",
    );
  // Seed ordinals belong to another capture. The store restores citations
  // only for values that are identical to the primary Evidence.
  const entities = [...listed].map((entity) => ({
    ...mergeObservedEntity(entity),
    record_ordinals: [],
  }));
  return ok({ entities, documents: [...documents.values()] });
};

/** Use the same manifest routing, advertised arguments and state-backed answers as the served environment. */
const seedCalls = (
  context: SeedContext,
  capture: ParsedEnvironmentCapture,
): Result<SeedCall[], string> => {
  const { origin, steps, unobserved } = probeRequests(capture.records);
  if (origin !== context.source.manifest.origin)
    return err("Record the same origin as the primary environment.");
  if (unobserved.length > 0 || !capture.responseBodies)
    return err(
      "Use a single-origin capture with complete request lines and responses.",
    );
  const calls: SeedCall[] = [];
  for (const step of steps) {
    const call = matchProbeRequest(
      context.source.manifest,
      step.request,
      context.bodies,
    );
    const check =
      call === undefined ? undefined : context.checks.get(call.tool.name);
    if (
      call === undefined ||
      check === undefined ||
      call.ignoredQuery.length > 0 ||
      (step.request.body !== undefined &&
        !context.bodies.has(call.tool.name)) ||
      check(call.args) !== undefined
    )
      return err(
        `Record ${step.ordinal} does not match a served tool and its arguments.`,
      );
    const write = context.state.writes.get(call.tool.name)?.served === true;
    if (write && !capture.requestBodies)
      return err(`Record request bodies for writes (record ${step.ordinal}).`);
    if (!write && step.request.method !== "GET")
      return err(
        `Record ${step.ordinal} must be a GET or a write confirmed by the primary capture.`,
      );
    calls.push({ step, call, write });
  }
  return ok(calls);
};

/** Check exact responses in a disposable store. No recording fallback, status-only match or
 * ID normalization can make a conflicting start look like a successful simulation. */
const checkCalls = (
  serving: SeedContext,
  store: EnvironmentStateStore,
  calls: readonly SeedCall[],
): Result<
  Pick<EnvironmentSeedReport, "checked_reads" | "checked_writes">,
  string
> => {
  const answer = environmentToolAnswer(serving.source, store);
  const writes = new Set<string>();
  let reads = 0;
  for (const { step, call, write } of calls) {
    const result = answer(call.tool, call.args, call.observedQuery);
    const observed = step.live;
    if (!result.ok) {
      const failure = projectAnalysisError(result.error);
      return err(
        `Record ${step.ordinal} (${call.tool.name}) failed with ${failure.code}. ${failure.message} ${failure.remediation.action}`,
      );
    }
    if (
      observed === undefined ||
      observed.unobserved ||
      result.value.status !== observed.status
    )
      return err(
        `Record ${step.ordinal} needs a complete answer matching the served status.`,
      );
    const rendered = renderedFromState(result.value);
    if (
      rendered === undefined ||
      (rendered.view === "list" &&
        (rendered.membership === "recorded" ||
          (writes.size === 0 && rendered.membership !== "all")))
    )
      return err(
        `Record ${step.ordinal} needs a state-backed answer and a complete starting list. A recorded fallback cannot validate a seed.`,
      );
    const body = observed.body;
    if (
      !(body.kind === "json"
        ? same(body.value, result.value.body)
        : body.kind === "none" && result.value.body === null)
    )
      return err(
        `Record ${step.ordinal} disagrees with the served response. Record a consistent starting state and supported actions.`,
      );
    if (write) writes.add(call.tool.name);
    else reads++;
  }
  return ok({ checked_reads: reads, checked_writes: [...writes] });
};

const compileSeed = (
  context: SeedContext,
  capture: ParsedEnvironmentCapture,
  name: string,
): Result<EnvironmentSeed, string> => {
  const calls = seedCalls(context, capture);
  if (!calls.ok) return calls;
  const content = initialContent(context, calls.value);
  if (!content.ok) return content;
  const store = new EnvironmentStateStore(context.state);
  const loaded = store.replace({ rea_state: { version: 1, ...content.value } });
  if (!loaded.ok)
    return err(loaded.error.issues[0]?.message ?? loaded.error.message);
  // Serialize before simulated writes. data/add validates the base identity again on load.
  const snapshot = store.snapshot();
  const text = JSON.stringify(snapshot);
  const checked = checkCalls(context, store, calls.value);
  if (!checked.ok) return checked;
  const path = `seeds/${name}.json`;
  return ok({
    text,
    report: {
      name,
      path,
      capture_evidence_id: capture.evidenceId,
      state_evidence_id: context.state.evidenceId,
      sha256: sha256Hex(text),
      entities: snapshot.rea_state.entities.length,
      documents: snapshot.rea_state.documents.length,
      ...checked.value,
    },
    warnings: credentialScanWarnings(capture, path),
  });
};

export const buildEnvironmentSeeds = async <Failure>(input: {
  readonly operation: string;
  readonly source: EnvironmentSource;
  readonly state: EnvironmentState | undefined;
  readonly name: string;
  readonly seeds: readonly SeedInput<Failure>[];
  readonly signal: AbortSignal | undefined;
}): Promise<Result<EnvironmentSeed[], AnalysisError | Failure>> => {
  const { operation, source, state, seeds, signal } = input;
  const invalid = (index: number, message: string) =>
    err(
      inputError(
        operation,
        [{ path: ["seeds", index], reason: "invalid_value", message }],
        `Cannot build starting state ${index + 1}. ${message}`,
      ),
    );
  if (state === undefined)
    return invalid(
      0,
      "Choose a primary capture that serves state. Replay alone cannot load starting states.",
    );
  if (state.types.length === 0 && state.documents.length === 0)
    return invalid(
      0,
      "The primary capture needs a state collection or document to load.",
    );
  const names = new Set<string>();
  for (const [index, seed] of seeds.entries()) {
    if (!isPortableBundleName(seed.name) || names.has(seed.name))
      return invalid(
        index,
        `Each seed needs a unique name: ${PORTABLE_BUNDLE_NAME_CONSTRAINT}.`,
      );
    names.add(seed.name);
  }
  const catalog = servedCatalog(source, state, input.name, operation);
  if (!catalog.ok) return catalog;
  const context: SeedContext = {
    source,
    state,
    requiredCollections: primaryCollections(source, state),
    bodies: bodyTools(catalog.value.tools),
    checks: probeInputChecks(catalog.value.tools),
  };
  const planned: EnvironmentSeed[] = [];
  for (const [index, seed] of seeds.entries()) {
    await setImmediate();
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    const file = await seed.read();
    if (!file.ok) return file;
    const capture = parseCaptureEvidence(
      operation,
      file.value.value,
      "manifest",
    );
    if (!capture.ok) return invalid(index, capture.error.message);
    const plannedSeed = compileSeed(context, capture.value, seed.name);
    if (!plannedSeed.ok)
      return invalid(index, `Seed "${seed.name}". ${plannedSeed.error}`);
    planned.push(plannedSeed.value);
  }
  return ok(planned);
};

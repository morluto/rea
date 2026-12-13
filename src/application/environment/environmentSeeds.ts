import { setImmediate } from "node:timers/promises";
import {
  collectionPathOf,
  listItems,
  ownMember,
  same,
  scalarText,
  type StateEntity,
} from "../../domain/analysisView/environmentStateRules.js";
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

/** A seed replaces the whole state. Missing collections cannot be inferred empty
 * and mixing the base capture's rows with a new snapshot would invent a state. */
const initialContent = (
  state: EnvironmentState,
  calls: readonly SeedCall[],
): Result<{ entities: StateEntity[]; documents: HeldDocument[] }, string> => {
  const entities: StateEntity[] = [];
  const documents: HeldDocument[] = [];
  const types = new Map(
    state.types.map((type) => [type.collection_template, type]),
  );
  const collections = new Set<string>();
  const observedTypes = new Set<string>();
  const observedDocuments = new Set<string>();
  for (const { step, call, write } of calls) {
    if (write) break;
    const view = state.views.get(call.tool.name);
    const body = startingBody(step);
    if (body === undefined)
      return err(
        `Record ${step.ordinal} needs a complete, successful JSON GET without filters or paging before the first write.`,
      );
    if (view?.shape === "document") {
      if (!observedDocuments.has(view.tool))
        documents.push({
          tool: view.tool,
          path: step.request.path,
          value: body.value,
        });
      observedDocuments.add(view.tool);
    } else if (view?.shape === "list") {
      const collection = collectionPathOf(step.request, false);
      // Repeated observations are checked against the first snapshot below.
      if (collections.has(collection)) continue;
      const type = types.get(view.type);
      const rows = listItems(body.value, view.pointer);
      if (type === undefined || rows === undefined)
        return err(
          `Record ${step.ordinal} does not match the primary list shape.`,
        );
      for (const fields of rows) {
        const id = scalarText(ownMember(fields, type.id_field));
        if (id === undefined)
          return err(
            `Record ${step.ordinal} has an item without the primary identity field.`,
          );
        entities.push({
          type: view.type,
          collection,
          id,
          fields,
          view_fields: [],
          record_ordinals: [],
        });
      }
      collections.add(collection);
      observedTypes.add(view.type);
    }
  }
  if (
    collections.size + documents.length === 0 ||
    state.types.some((type) => !observedTypes.has(type.collection_template)) ||
    state.entities.some((entity) => !collections.has(entity.collection)) ||
    state.documents.some((doc) => !observedDocuments.has(doc.tool))
  )
    return err(
      "Record a full GET for every state collection and document before writes. Include an empty list for an empty collection.",
    );
  return ok({ entities, documents });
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
    if (
      !result.ok ||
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
  const content = initialContent(context.state, calls.value);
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
    if (!plannedSeed.ok) return invalid(index, plannedSeed.error);
    planned.push(plannedSeed.value);
  }
  return ok(planned);
};

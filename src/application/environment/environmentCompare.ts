import { sha256Hex } from "../../kernel/sha256Hex.js";
import { isSuccessfulHttpStatus } from "../../domain/httpResponseStatus.js";
import { boundedList } from "../../domain/boundedList.js";
import {
  ownMember,
  decodedSegment,
  same,
} from "../../domain/analysisView/environmentStateRules.js";
import type { FieldRule } from "../../domain/analysisView/environmentStateWriteRules.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  compareAnswers,
  DIFFERENCE_CATEGORIES,
  STEP_DIFFERENCE_LIMIT,
  type Answer,
  type Difference,
  type DifferenceCategory,
  type Normalised,
} from "./environmentCompareDiff.js";
import {
  environmentArguments,
  IdMap,
  learnIds,
  translatePath,
} from "./environmentCompareIds.js";
import {
  bulkIds,
  collectionScope,
  literalPositions,
  bodyTools,
  matchProbeRequest,
  probeInputChecks,
  type InputCheck,
  probeArguments,
  parameterScopes,
  type ProbeToolCall,
} from "./environmentCompareMatch.js";
import {
  probeRequests,
  requestBody,
  type ProbeStep,
  type UnobservedRecord,
} from "./environmentCompareProbe.js";
import {
  inputError,
  parseCaptureEvidence,
  replayedBody,
  type EnvironmentManifestTool,
  type EnvironmentSource,
  type ReplayedBody,
} from "./environmentSource.js";
import { selectsRecordedLine, type ReplayResult } from "./environmentReplay.js";
import {
  prepareServedState,
  servedCatalog,
  type EnvironmentState,
} from "./environmentState.js";
import {
  renderedFromState,
  type StateAnswer,
} from "./environmentStateAnswer.js";
import { EnvironmentStateStore } from "./environmentStateStore.js";
import {
  environmentToolAnswer,
  type EnvironmentToolAnswer,
} from "./environmentToolAnswer.js";

/** One probe capture file: its label for the report and its parsed JSON. */
export interface CompareProbeInput {
  readonly label: string;
  readonly value: unknown;
}

/** One probe request, how the environment answered it, and how that differs from the application. */
export interface CompareStep {
  readonly ordinal: number;
  readonly method: string;
  readonly path: string;
  readonly tool: string | null;
  readonly live_status: number | null;
  readonly env_status: number | null;
  readonly equal: boolean;
  /** Equal but for item order, which an application that returns sets in no fixed order cannot reproduce either. */
  readonly equal_ignoring_order: boolean;
  readonly categories: DifferenceCategory[];
  readonly differences: Difference[];
  /** All differences computed for this step, before the returned list is capped. */
  readonly differences_total: number;
  readonly differences_omitted: number;
  readonly differences_truncated: boolean;
  readonly ignored_query: string[];
}

export interface CompareProbeReport {
  readonly label: string;
  readonly evidence_id: string;
  readonly steps: number;
  readonly equal: number;
  readonly ids_mapped: number;
  readonly id_conflicts: number;
  readonly normalised: Normalised;
  readonly results: CompareStep[];
  /** Records left uncompared, in probe order, each with its reason. */
  readonly unobserved: UnobservedRecord[];
}

export interface CompareReport {
  readonly status: "complete";
  readonly environment: {
    readonly name: string;
    readonly manifest_evidence_id: string;
    readonly evidence_id: string;
    readonly state: "served" | "replay-only";
    readonly initial_state_sha256?: string;
  };
  readonly summary: {
    readonly probes: number;
    readonly steps: number;
    readonly equal: number;
    readonly agreement: number | null;
    readonly agreement_ignoring_order: number | null;
    /** Probe records left uncompared, outside the steps agreement counts. */
    readonly unobserved: number;
    readonly categories: Record<DifferenceCategory, number>;
    readonly normalised: Normalised;
  };
  readonly tools: { tool: string; steps: number; equal: number }[];
  readonly probes: CompareProbeReport[];
}

const NORMALISED_KEYS = [
  "ids",
  "clocks",
  "generated",
  "large_bodies",
  "unobserved_bodies",
] as const;
const emptyNormalised = (): Normalised => ({
  ids: 0,
  clocks: 0,
  generated: 0,
  large_bodies: 0,
  unobserved_bodies: 0,
});

/** Where a call's answer holds its own entities, and the collection they belong to: a read view's entity or list pointer, a write's response pointer, else the root. A write that answers with only the new id learns that scalar. */
const entityOf = (
  run: ProbeRun,
  tool: EnvironmentManifestTool,
  segments: readonly string[],
  answer: ReplayResult,
): {
  readonly scope: string;
  readonly at: string;
  readonly identity: boolean;
  readonly rules: readonly FieldRule[];
} => {
  const view = run.store?.state.views.get(tool.name);
  const plan = run.store?.state.writes.get(tool.name);
  const response = plan?.response;
  const scope = collectionScope(tool, segments);
  if (view?.shape === "item" || view?.shape === "list")
    return { scope, at: view.pointer, identity: false, rules: [] };
  const identity = response?.shape === "identity";
  const at = identity
    ? (response.pointer ?? "")
    : (response?.pointer ?? plan?.observation?.pointer ?? "");
  const provenance = (answer as Partial<StateAnswer>).state;
  const renderedWrite =
    provenance?.source === "state" &&
    (provenance.view === "create" ||
      provenance.view === "update" ||
      provenance.view === "document-write" ||
      provenance.view === "delete");
  // A missing target replays a recorded absence with state provenance too;
  // only an applied write can render the plan's entity response.
  const rules =
    plan?.served === true && response?.shape === "entity" && renderedWrite
      ? plan.rules
      : [];
  return { scope, at, identity, rules };
};

/** Identity facts come from decoded JSON or text scalars, never binary presentations or truncated bodies. */
const identityValue = (body: ReplayedBody): JsonValue | undefined => {
  if (body.kind === "json") return body.value;
  if (body.kind === "text") return body.text;
  return undefined;
};

/** The environment's body as the application's is read: a replayed recording of empty text, unlike a JSON empty string, is no body. */
const envBody = (run: ProbeRun, answer: ReplayResult): ReplayedBody => {
  if (renderedFromState(answer) !== undefined)
    return { kind: "json", value: answer.body };
  const exchange = run.source.exchanges.get(answer.replay.record_ordinal);
  if (exchange === undefined)
    return answer.body === ""
      ? { kind: "none" }
      : { kind: "json", value: answer.body };
  const body = replayedBody(exchange);
  // Empty replayed text is no body; a JSON empty string remains a JSON value.
  if (body.kind === "text" && body.text === "") return { kind: "none" };
  if (body.kind === "json") return { kind: "json", value: answer.body };
  if (body.kind === "text")
    return {
      kind: "text",
      text: typeof answer.body === "string" ? answer.body : body.text,
    };
  if (body.kind === "base64")
    return {
      ...body,
      encoded: typeof answer.body === "string" ? answer.body : body.encoded,
      whole: body.whole && !answer.replay.truncated,
    };
  if (body.kind === "cut")
    return {
      kind: "cut",
      text: typeof answer.body === "string" ? answer.body : body.text,
    };
  return body;
};

/**
 * Whether the environment answered this call itself: from its state, or from a recording of exactly this call, every
 * recorded query value supplied and the body it sent, rather than replaying another call's recording.
 */
const answersCall = (
  run: ProbeRun,
  call: ProbeToolCall,
  args: Readonly<Record<string, JsonValue>>,
  answer: ReplayResult,
): boolean => {
  if (renderedFromState(answer) !== undefined) return true;
  const exchange = run.source.exchanges.get(answer.replay.record_ordinal);
  if (
    !answer.replay.exact_match ||
    exchange === undefined ||
    !selectsRecordedLine(call.tool, exchange, args)
  )
    return false;
  const body = probeArguments(call.tool, run.bodies).body;
  // A tool with no body parameter matches; one that takes a body matches only the body this call sent, including none.
  if (body === undefined) return true;
  return same(run.recordedBodies.get(exchange.ordinal), ownMember(args, body));
};

interface ProbeRun {
  readonly source: EnvironmentSource;
  /** The request body of each capture record, by ordinal, that a replayed answer's call is compared with. */
  readonly recordedBodies: ReadonlyMap<number, JsonValue | undefined>;
  readonly answer: EnvironmentToolAnswer;
  readonly store: EnvironmentStateStore | undefined;
  /** The tools the environment offers, by name, with their input checks. */
  readonly served: ReadonlyMap<string, InputCheck>;
  /** The served tools that take a body their method does not, as a bulk delete names its entities. */
  readonly bodies: ReadonlySet<string>;
  readonly requestBodies: boolean;
  readonly map: IdMap;
  readonly normalised: Normalised;
}

const EMPTY_HELD_IDS: ReadonlySet<string> = new Set();

const heldIds = (
  store: EnvironmentStateStore | undefined,
): ReadonlySet<string> => store?.entityIds() ?? EMPTY_HELD_IDS;

const stepOf = (
  base: Pick<CompareStep, "ordinal" | "method" | "path" | "live_status">,
  call: ProbeToolCall | undefined,
  outcome: { env_status: number | null; differences: Difference[] },
): CompareStep => {
  const categories = [...new Set(outcome.differences.map((d) => d.category))];
  const { items: differences, omitted } = boundedList(
    outcome.differences,
    STEP_DIFFERENCE_LIMIT,
  );
  return {
    ...base,
    tool: call?.tool.name ?? null,
    env_status: outcome.env_status,
    equal: outcome.differences.length === 0,
    equal_ignoring_order: outcome.differences.every(
      (difference) => difference.category === "order",
    ),
    categories,
    differences: [...differences],
    differences_total: outcome.differences.length,
    differences_omitted: omitted,
    differences_truncated: omitted > 0,
    // optional-fact-default: with no matched call (tool null) no query was mapped.
    ignored_query: [...(call?.ignoredQuery ?? [])],
  };
};

const PROBE_BODY_REQUIRED =
  "a browser probe that makes POST, PUT or PATCH calls, or calls a served tool with a body argument, needs capture.network.request_body selected, or those calls would be made without their bodies.";

/** Answer one probe request as the environment would and compare it with the application's answer; one without an answer is only made. */
const compareStep = (
  run: ProbeRun,
  manifest: EnvironmentSource["manifest"],
  probe: ProbeStep,
): Result<CompareStep | undefined, string> => {
  const { request, live } = probe;
  if (!run.requestBodies && ["POST", "PUT", "PATCH"].includes(request.method))
    return err(PROBE_BODY_REQUIRED);
  const base = {
    ordinal: probe.ordinal,
    method: request.method,
    path: request.path,
    live_status: live?.status ?? null,
  };
  const report = (
    call: ProbeToolCall | undefined,
    outcome: { env_status: number | null; differences: Difference[] },
  ): Result<CompareStep | undefined, string> =>
    ok(live === undefined ? undefined : stepOf(base, call, outcome));
  // Matched in the environment's terms, so a tool whose path holds a seeded id literally still matches. Scopes and
  // literals come from the live path: translating a parent id first would name a different collection than learning did.
  const liveSegments = request.path.slice(1).split("/");
  const fitted = matchProbeRequest(manifest, request, run.bodies);
  const scopes =
    fitted === undefined
      ? undefined
      : parameterScopes(fitted.tool, liveSegments);
  const literals =
    fitted === undefined ? undefined : literalPositions(fitted.tool);
  const path = translatePath(
    request.path,
    run.map,
    (index) => scopes?.get(index),
    (index) => literals?.has(index) === true,
  );
  const call = matchProbeRequest(manifest, { ...request, path }, run.bodies);
  if (call === undefined)
    return report(call, {
      env_status: null,
      differences: [{ category: "no-tool", pointer: "" }],
    });
  const check = run.served.get(call.tool.name);
  if (check === undefined)
    return report(call, {
      env_status: null,
      differences: [{ category: "not-served", pointer: "" }],
    });
  // The translated route selects the served tool whose schema owns the body.
  if (!run.requestBodies && run.bodies.has(call.tool.name))
    return err(PROBE_BODY_REQUIRED);
  const held = heldIds(run.store);
  const unknownPath = call.pathArguments.some((name) => {
    const value = ownMember(call.args, name);
    if (typeof value !== "string") return false;
    const id = decodedSegment(value);
    return !run.map.hasEnv(id) && !held.has(id);
  });
  const refusedWith = (message: string) =>
    report(call, {
      env_status: null,
      differences: [
        { category: "refused", pointer: "", env: message.slice(0, 200) },
      ],
    });
  const bulk = bulkIds(run, call, liveSegments);
  const args = environmentArguments(call, run.map, bulk);
  const problem = check(args);
  if (problem !== undefined)
    return refusedWith(`Invalid arguments: ${problem}`);
  const answered = run.answer(call.tool, args, call.observedQuery);
  if (!answered.ok) return refusedWith(answered.error.message);
  if (live === undefined) return ok(undefined);
  const env: Answer = {
    status: answered.value.status,
    body: envBody(run, answered.value),
  };
  const entity = entityOf(run, call.tool, liveSegments, answered.value);
  // Another call's recording holds other entities, whose ids would map wrongly and, the first pairing winning, for good.
  if (answersCall(run, call, args, answered.value))
    learnIds(identityValue(live.body), identityValue(env.body), run.map, {
      heldIds: heldIds(run.store),
      scope: entity.scope,
      entityAt: entity.at,
      identity: entity.identity,
    });
  const compared = compareAnswers(live, env, run.map, entity);
  for (const key of NORMALISED_KEYS)
    run.normalised[key] += compared.normalised[key];
  const differences = [...compared.differences];
  if (
    unknownPath &&
    isSuccessfulHttpStatus(live.status) &&
    !isSuccessfulHttpStatus(env.status)
  )
    differences.unshift({ category: "unmapped-id", pointer: "" });
  return ok(stepOf(base, call, { env_status: env.status, differences }));
};

const probeReport = (
  probe: { readonly label: string; readonly evidenceId: string },
  run: ProbeRun,
  results: CompareStep[],
  unobserved: UnobservedRecord[],
): CompareProbeReport => ({
  label: probe.label,
  evidence_id: probe.evidenceId,
  steps: results.length,
  equal: results.filter((step) => step.equal).length,
  ids_mapped: run.map.size,
  id_conflicts: run.map.conflicts,
  normalised: run.normalised,
  results,
  unobserved,
});

const reportFacts = (
  probes: readonly CompareProbeReport[],
): Pick<CompareReport, "summary" | "tools"> => {
  const categories = Object.fromEntries(
    DIFFERENCE_CATEGORIES.map((category) => [category, 0]),
  ) as Record<DifferenceCategory, number>;
  const normalised = emptyNormalised();
  const tools = new Map<string, CompareReport["tools"][number]>();
  let steps = 0;
  let equal = 0;
  let ignoringOrder = 0;
  let unobserved = 0;
  for (const probe of probes) {
    steps += probe.steps;
    equal += probe.equal;
    unobserved += probe.unobserved.length;
    for (const key of NORMALISED_KEYS) normalised[key] += probe.normalised[key];
    for (const step of probe.results) {
      for (const category of step.categories) categories[category] += 1;
      if (step.equal_ignoring_order) ignoringOrder += 1;
      if (step.tool === null) continue;
      const entry = tools.get(step.tool) ?? {
        tool: step.tool,
        steps: 0,
        equal: 0,
      };
      entry.steps += 1;
      if (step.equal) entry.equal += 1;
      tools.set(step.tool, entry);
    }
  }
  const ratio = (count: number): number | null =>
    steps === 0 ? null : Math.round((count / steps) * 1000) / 1000;
  return {
    summary: {
      probes: probes.length,
      steps,
      equal,
      agreement: ratio(equal),
      agreement_ignoring_order: ratio(ignoringOrder),
      unobserved,
      categories,
      normalised,
    },
    tools: [...tools.values()].sort(
      (left, right) =>
        left.equal / left.steps - right.equal / right.steps ||
        (left.tool < right.tool ? -1 : 1),
    ),
  };
};

/** Each probe owns its state and counters, including when several probes share a starting document. */
const probeStore = (
  state: EnvironmentState | undefined,
  initialState: unknown,
  operation: string,
): Result<EnvironmentStateStore | undefined, AnalysisError> => {
  const store =
    state === undefined ? undefined : new EnvironmentStateStore(state);
  if (initialState !== undefined) {
    if (store === undefined)
      return err(
        inputError(
          operation,
          [
            {
              path: ["initial_state"],
              reason: "invalid_value",
              message:
                "A replay-only environment cannot load an initial state.",
            },
          ],
          "Choose an environment that serves state.",
        ),
      );
    const loaded = store.replace(initialState);
    if (!loaded.ok)
      return err(
        inputError(
          operation,
          loaded.error.issues.map((issue) => ({
            ...issue,
            path: ["initial_state", ...issue.path],
          })),
          "Cannot load this initial state for the selected environment.",
        ),
      );
  }
  return ok(store);
};

/** Compare an environment with probe captures of the application: each probe from a reset state, every request answered and compared. */
export const compareEnvironment = (input: {
  readonly source: EnvironmentSource;
  readonly captureValue: unknown;
  readonly probes: readonly CompareProbeInput[];
  readonly initialState?: unknown;
  readonly operation: string;
}): Result<CompareReport, AnalysisError> => {
  const { source, operation } = input;
  const state = prepareServedState(source, input.captureValue, {
    operation,
  }).state;
  const catalog = servedCatalog(source, state, source.manifest.name, operation);
  if (!catalog.ok) return catalog;
  const served = probeInputChecks(catalog.value.tools);
  const bodies = bodyTools(catalog.value.tools);
  const recorded = parseCaptureEvidence(
    operation,
    input.captureValue,
    "manifest",
  );
  const recordedBodies = new Map(
    recorded.ok
      ? recorded.value.records.map((record) => [
          record.ordinal,
          requestBody(record),
        ])
      : [],
  );
  let initialDigest: string | undefined;
  const probes: CompareProbeReport[] = [];
  for (const [index, probe] of input.probes.entries()) {
    const probeError = (message: string) =>
      err(
        inputError(
          operation,
          [
            {
              path: ["probe", index],
              reason: "invalid_value",
              message: `${probe.label}: ${message}`,
            },
          ],
          "A probe file cannot be compared.",
        ),
      );
    const capture = parseCaptureEvidence(operation, probe.value, "manifest");
    if (!capture.ok) return probeError(capture.error.message);
    if (!capture.value.responseBodies)
      return probeError(
        "a browser probe needs capture.network.response_body selected, or only statuses would compare.",
      );
    const initialized = probeStore(state, input.initialState, operation);
    if (!initialized.ok) return initialized;
    const store = initialized.value;
    if (input.initialState !== undefined && store !== undefined)
      initialDigest ??= sha256Hex(JSON.stringify(store.snapshot()));
    const run: ProbeRun = {
      source,
      recordedBodies,
      answer: environmentToolAnswer(source, store),
      store,
      served,
      bodies,
      requestBodies: capture.value.requestBodies,
      map: new IdMap(),
      normalised: emptyNormalised(),
    };
    const { steps, unobserved } = probeRequests(capture.value.records);
    const results: CompareStep[] = [];
    for (const step of steps) {
      const compared = compareStep(run, source.manifest, step);
      if (!compared.ok) return probeError(compared.error);
      if (compared.value !== undefined) results.push(compared.value);
    }
    probes.push(
      probeReport(
        { label: probe.label, evidenceId: capture.value.evidenceId },
        run,
        results,
        unobserved,
      ),
    );
  }
  return ok({
    status: "complete",
    environment: {
      name: source.manifest.name,
      manifest_evidence_id: source.manifestEvidenceId,
      evidence_id: source.evidenceId,
      state: state === undefined ? "replay-only" : "served",
      ...(initialDigest === undefined
        ? {}
        : { initial_state_sha256: initialDigest }),
    },
    ...reportFacts(probes),
    probes,
  });
};

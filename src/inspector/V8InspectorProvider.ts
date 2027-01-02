import { selectCdpDiscoveryTarget } from "../browser/CdpDiscoveryTargets.js";
import {
  DEFAULT_ASAR_HEADER_ADMISSION,
  type AsarHeaderAdmission,
} from "../config/asarHeaderAdmission.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import type { JavaScriptRuntimeObservationPort } from "../ports/javascript/JavaScriptRuntimeObservationPort.js";
import {
  javascriptRuntimeObservationSchema,
  javascriptRuntimeTargetListSchema,
  type JavaScriptRuntimeObservation,
  type JavaScriptRuntimeTargetList,
  type ListJavaScriptRuntimeTargetsInput,
  type ObserveJavaScriptRuntimeInput,
} from "../domain/javascript/javascriptRuntimeObservation.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
  isAborted,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import {
  analysisErrorWithCleanupFailure,
  providerCleanupErrorFromFailures,
} from "../domain/analysisErrorCleanup.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import { delayWithCancellation } from "../browser/CdpCaptureValues.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import type { CdpScriptParsedFacts } from "../browser/CdpScriptContextFacts.js";
import type { CdpRegisteredEventOf } from "../browser/protocol/CdpEvents.js";
import type {
  CdpConnection,
  CdpReceivedEvent,
} from "../browser/CdpConnection.js";
import {
  ElectronFileScope,
  mapElectronFileAuthorizationFailure,
} from "../browser/ElectronFileScope.js";
import {
  CdpTargetSessionOwner,
  bindCdpTransportCleanup,
} from "../browser/CdpTargetSessionOwner.js";
import {
  authorizeRuntimeLocation,
  authorizeRuntimeTargetLocation,
  inspectorExclusionKey,
  throwIfRuntimeObservationCancelled,
} from "./JavaScriptRuntimeScope.js";
import {
  createInspectorExclusionCounts,
  describeInspectorTargetLimitations,
  finalizeInspectorCapture,
} from "./V8InspectorCaptureProjection.js";
import {
  discoverV8Inspector,
  type AuthorizedV8InspectorTarget,
  type V8InspectorDiscovery,
} from "./V8InspectorEndpoint.js";

import { V8_INSPECTOR_PROVIDER_IDENTITY } from "./providerIdentity.js";

export class V8InspectorAdmission {
  readonly files = new ElectronFileScope();
  readonly connections = new CdpTargetSessionOwner();
  #activeOperations = 0;
  #closing: Promise<void> | undefined;
  #resolveIdle: (() => void) | undefined;

  async run<Value>(work: () => Promise<Value>): Promise<Value> {
    while (this.#closing !== undefined) await this.#closing;
    this.#activeOperations += 1;
    try {
      return await work();
    } finally {
      this.#activeOperations -= 1;
      if (this.#activeOperations === 0) {
        this.#resolveIdle?.();
        this.#resolveIdle = undefined;
      }
    }
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    const idle =
      this.#activeOperations === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            this.#resolveIdle = resolve;
          });
    this.#closing = idle
      .then(() => this.#closeResources())
      .finally(() => {
        this.#closing = undefined;
      });
    return this.#closing;
  }

  async #closeResources(): Promise<void> {
    const failures: AnalysisError[] = [];
    try {
      await this.connections.retryPending();
    } catch (cause: unknown) {
      failures.push(providerError(cause, "observe_javascript_runtime"));
    }
    try {
      await this.files.retryCleanup();
    } catch (cause: unknown) {
      failures.push(providerError(cause, "observe_javascript_runtime"));
    }
    const [failure] = failures;
    if (failure === undefined) return;
    if (failures.length === 1) throw failure;
    throw providerCleanupErrorFromFailures(
      V8_INSPECTOR_PROVIDER_IDENTITY.id,
      failures,
      "Inspector provider cleanup remains incomplete.",
      {
        operation: "observe_javascript_runtime",
        message: "Inspector provider cleanup owners remain unresolved.",
      },
    );
  }
}

export const INSPECTOR_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const INSPECTOR_MAX_RETAINED_METADATA_BYTES = 8 * 1024 * 1024;
const RETAINED_OBJECT_OVERHEAD_BYTES = 512;

export interface ScriptDraft {
  readonly rawUrl: string;
  readonly executionContextKey: string | null;
  readonly executionContextId: number | null;
  readonly cdpHash: string | null;
  readonly length: number | null;
  readonly isModule: boolean | null;
}

export interface ContextDraft {
  readonly contextKey: string;
  readonly executionContextId: number;
  state: "created" | "destroyed" | "cleared";
  readonly name: string | null;
  readonly origin: string | null;
}

export interface CaptureState {
  readonly scripts: ScriptDraft[];
  readonly contexts: Map<string, ContextDraft>;
  readonly latestContexts: Map<string, ContextDraft>;
  eventsObserved: number;
  eventsRetained: number;
  eventsDropped: number;
  metadataBytes: number;
  scriptsObserved: number;
  invalidScripts: number;
  parseFailedScripts: number;
  invalidContexts: number;
  truncated: boolean;
  readonly truncationReasons: Set<string>;
}

export class V8InspectorProvider implements JavaScriptRuntimeObservationPort {
  readonly #asarHeaderAdmission: AsarHeaderAdmission;
  readonly #admission: V8InspectorAdmission;

  constructor(
    asarHeaderAdmission: AsarHeaderAdmission = DEFAULT_ASAR_HEADER_ADMISSION,
    admission: V8InspectorAdmission = new V8InspectorAdmission(),
  ) {
    this.#asarHeaderAdmission = asarHeaderAdmission;
    this.#admission = admission;
  }

  identity(): ProviderIdentity {
    return V8_INSPECTOR_PROVIDER_IDENTITY;
  }

  async close(): Promise<void> {
    await this.#admission.close();
  }

  async listTargets(
    input: ListJavaScriptRuntimeTargetsInput,
    options: ExecutionOptions = {},
  ): Promise<Result<JavaScriptRuntimeTargetList, AnalysisError>> {
    try {
      return await this.#admission.run(() => this.#listTargets(input, options));
    } catch (cause: unknown) {
      return err(providerError(cause, "list_javascript_runtime_targets"));
    }
  }

  async #listTargets(
    input: ListJavaScriptRuntimeTargetsInput,
    options: ExecutionOptions,
  ): Promise<Result<JavaScriptRuntimeTargetList, AnalysisError>> {
    let discovery: Awaited<ReturnType<typeof discoverV8Inspector>> | undefined;
    const allowed: AuthorizedV8InspectorTarget[] = [];
    const excluded = createInspectorExclusionCounts();
    let unconnectable = 0;
    let targetsExamined = 0;
    try {
      throwIfRuntimeObservationCancelled(
        options.signal,
        "list_javascript_runtime_targets",
      );
      const files = await waitForAbortable(
        this.#admission.files.retryCleanup(),
        options.signal,
      );
      if (files instanceof AbortedWait)
        throw cancelledBy("list_javascript_runtime_targets", files);
      discovery = await discoverV8Inspector(
        input.inspector_endpoint,
        "list_javascript_runtime_targets",
        options.signal,
      );
      for (const target of discovery.targets) {
        throwIfRuntimeObservationCancelled(
          options.signal,
          "list_javascript_runtime_targets",
        );
        const decision = await authorizeRuntimeTargetLocation(
          target.url,
          { type: target.type, product: discovery.runtime.product },
          options.signal,
          "list_javascript_runtime_targets",
          this.#asarHeaderAdmission,
          this.#admission.files,
        );
        if (!decision.allowed) {
          excluded[inspectorExclusionKey(decision.reason)] += 1;
          targetsExamined += 1;
          continue;
        }
        if (decision.location.kind === "builtin") {
          excluded.unsupported_location += 1;
          targetsExamined += 1;
          continue;
        }
        if (target.webSocketUrl === null) {
          unconnectable += 1;
          targetsExamined += 1;
          continue;
        }
        allowed.push({
          id: target.id,
          type: target.type,
          url: target.url,
          attached: target.attached,
          webSocketUrl: target.webSocketUrl,
          location: decision.location,
        });
        targetsExamined += 1;
      }
      allowed.sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      );
      throwIfRuntimeObservationCancelled(
        options.signal,
        "list_javascript_runtime_targets",
      );
      return ok(
        javascriptRuntimeTargetListSchema.parse({
          runtime: discovery.runtime,
          targets: allowed.map(projectTarget),
          excluded: { ...excluded, unconnectable },
          limitations: [
            ...discovery.limitations,
            ...describeInspectorTargetLimitations(
              allowed.some((target) => target.attached === null),
            ),
          ],
        }),
      );
    } catch (cause: unknown) {
      if (cause instanceof AnalysisCancelledError && discovery !== undefined) {
        const complete = targetsExamined === discovery.targets.length;
        const limitations = [
          ...discovery.limitations,
          ...describeInspectorTargetLimitations(
            allowed.some((target) => target.attached === null),
          ),
        ];
        return err(
          cancelledBy(
            "list_javascript_runtime_targets",
            carriedReason(cause.cause),
            {
              diagnostics: {
                completed_target_inventory: {
                  runtime: discovery.runtime,
                  targets: allowed
                    .sort((left, right) =>
                      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
                    )
                    .map(projectTarget),
                  excluded: { ...excluded, unconnectable },
                  targets_examined: targetsExamined,
                  targets_discovered: discovery.targets.length,
                  complete,
                  limitations: complete
                    ? limitations
                    : [
                        ...limitations,
                        "Cancellation stopped target authorization; unexamined targets are unknown, not excluded.",
                      ],
                },
              },
            },
          ),
        );
      }
      return err(providerError(cause, "list_javascript_runtime_targets"));
    }
  }

  async observe(
    input: ObserveJavaScriptRuntimeInput,
    options: ExecutionOptions = {},
  ): Promise<Result<JavaScriptRuntimeObservation, AnalysisError>> {
    try {
      return await this.#admission.run(() => this.#observe(input, options));
    } catch (cause: unknown) {
      return err(providerError(cause, "observe_javascript_runtime"));
    }
  }

  async #observe(
    input: ObserveJavaScriptRuntimeInput,
    options: ExecutionOptions,
  ): Promise<Result<JavaScriptRuntimeObservation, AnalysisError>> {
    let connection: CdpConnection | undefined;
    let discovery: Awaited<ReturnType<typeof discoverV8Inspector>> | undefined;
    let target: AuthorizedV8InspectorTarget | undefined;
    let state: CaptureState | undefined;
    let cleanupFailure: unknown;
    let cleanupFailed = false;
    let connectionClosePromise: Promise<void> | undefined;
    let outcome:
      | Result<JavaScriptRuntimeObservation, AnalysisError>
      | undefined;
    const closeConnection = (): Promise<void> => {
      if (connection === undefined) return Promise.resolve();
      const ownedConnection = connection;
      connectionClosePromise ??=
        this.#admission.connections.finish(ownedConnection);
      return connectionClosePromise;
    };
    try {
      throwIfRuntimeObservationCancelled(options.signal);
      const transports = await waitForAbortable(
        this.#admission.connections.retryPending(),
        options.signal,
      );
      if (transports instanceof AbortedWait)
        throw cancelledBy("observe_javascript_runtime", transports);
      const files = await waitForAbortable(
        this.#admission.files.retryCleanup(),
        options.signal,
      );
      if (files instanceof AbortedWait)
        throw cancelledBy("observe_javascript_runtime", files);
      discovery = await discoverV8Inspector(
        input.inspector_endpoint,
        "observe_javascript_runtime",
        options.signal,
      );
      target = await authorizedTarget(
        discovery,
        input,
        this.#asarHeaderAdmission,
        options.signal,
        this.#admission.files,
      );
      if (input.runtime_kind !== undefined)
        assertRuntimeKind(target, input.runtime_kind);
      throwIfRuntimeObservationCancelled(options.signal);
      connection = await this.#admission.connections.connect(
        target.webSocketUrl,
        "observe_javascript_runtime",
        options,
        "browser_transport",
        { maxPayloadBytes: INSPECTOR_MAX_PAYLOAD_BYTES },
      );
      const captureState = emptyCaptureState();
      state = captureState;
      const removeListener = connection.onEvent((event) =>
        ingestEvent(event, captureState),
      );
      try {
        await connection.send("Runtime.enable", {}, undefined, options.signal);
        await connection.send("Debugger.enable", {}, undefined, options.signal);
        await waitForCapture(connection, input.observation_ms, options.signal);
      } finally {
        removeListener();
      }
      const result = await finalizeInspectorCapture({
        input,
        runtime: discovery.runtime,
        discoveryLimitations: discovery.limitations,
        target,
        state: captureState,
        authorizeLocation: (rawUrl, signal) =>
          authorizeRuntimeLocation(
            rawUrl,
            signal,
            "observe_javascript_runtime",
            this.#asarHeaderAdmission,
            this.#admission.files,
          ),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      outcome = ok(javascriptRuntimeObservationSchema.parse(result));
    } catch (cause: unknown) {
      const error = providerError(cause, "observe_javascript_runtime");
      if (
        state !== undefined &&
        discovery !== undefined &&
        target !== undefined
      ) {
        try {
          const partialObservation = await finalizeInspectorCapture({
            input,
            runtime: discovery.runtime,
            discoveryLimitations: discovery.limitations,
            target,
            state,
            locationMode: "reported",
          });
          error.retainPartialObservation(partialObservation);
        } catch (projectionFailure: unknown) {
          error.retainSecondaryFailure(
            new ProviderAdapterError(
              V8_INSPECTOR_PROVIDER_IDENTITY.id,
              "observe_javascript_runtime",
              {
                cause: projectionFailure,
                userMessage:
                  "Inspector partial observations could not be projected.",
              },
            ),
          );
        }
      }
      outcome = err(error);
    } finally {
      if (connection !== undefined)
        try {
          await closeConnection();
        } catch (cause: unknown) {
          cleanupFailed = true;
          cleanupFailure = cause;
        }
    }
    if (isAborted(options.signal) && outcome?.ok === true) {
      const cancellation = cancelledBy(
        "observe_javascript_runtime",
        options.signal,
        { partialObservation: outcome.value },
      );
      outcome = err(cancellation);
    }
    if (cleanupFailed) {
      const cleanup =
        cleanupFailure instanceof AnalysisError
          ? cleanupFailure
          : providerError(cleanupFailure, "observe_javascript_runtime");
      const primary = outcome?.ok === false ? outcome.error : undefined;
      const partialObservation =
        outcome?.ok === true
          ? outcome.value
          : outcome?.ok === false
            ? outcome.error.partialObservation
            : undefined;
      if (primary === undefined) {
        if (partialObservation !== undefined)
          cleanup.retainPartialObservation(partialObservation);
        return err(bindCdpTransportCleanup(cleanupFailure, cleanup));
      }
      const composed = analysisErrorWithCleanupFailure(
        primary,
        cleanup,
        "observe_javascript_runtime",
      );
      return err(bindCdpTransportCleanup(cleanupFailure, composed));
    }
    return (
      outcome ??
      err(
        new BrowserObservationError(
          "observe_javascript_runtime",
          "protocol_error",
        ),
      )
    );
  }
}

const projectTarget = (target: AuthorizedV8InspectorTarget) => ({
  target_id: target.id,
  protocol_type: target.type,
  attached: target.attached,
  location: target.location,
});

const authorizedTarget = async (
  discovery: V8InspectorDiscovery,
  input: ObserveJavaScriptRuntimeInput,
  asarHeaderAdmission: AsarHeaderAdmission,
  signal?: AbortSignal,
  files?: ElectronFileScope,
): Promise<AuthorizedV8InspectorTarget> => {
  throwIfRuntimeObservationCancelled(signal);
  const target = selectCdpDiscoveryTarget(
    discovery.targets,
    input.target_id,
    "observe_javascript_runtime",
    discovery.ambiguousTargetIds,
  );
  if (target === undefined)
    throw new BrowserObservationError(
      "observe_javascript_runtime",
      "target_not_found",
    );
  const decision = await authorizeRuntimeTargetLocation(
    target.url,
    { type: target.type, product: discovery.runtime.product },
    signal,
    "observe_javascript_runtime",
    asarHeaderAdmission,
    files,
  );
  throwIfRuntimeObservationCancelled(signal);
  if (target.attached === true)
    throw new BrowserObservationError(
      "observe_javascript_runtime",
      "target_not_allowed",
      {
        detail: `Inspector target ${target.id} reports attached: true; REA will not displace its debugger.`,
        diagnostics: { target_id: target.id, attached: true },
        remediationAction:
          "Disconnect the other debugger or select an unattached target, refresh list_javascript_runtime_targets, and retry with its exact target ID.",
      },
    );
  if (!decision.allowed || decision.location.kind === "builtin")
    throw new BrowserObservationError(
      "observe_javascript_runtime",
      "target_not_allowed",
      {
        detail: `Inspector target ${target.id} has no supported observable target location.`,
        remediationAction:
          "Select a target with a supported file or HTTP(S) location from list_javascript_runtime_targets.",
      },
    );
  if (target.webSocketUrl === null)
    throw new BrowserObservationError(
      "observe_javascript_runtime",
      "invalid_endpoint_response",
      {
        detail:
          "The selected Inspector target has no validated direct WebSocket endpoint.",
      },
    );
  return {
    id: target.id,
    type: target.type,
    url: target.url,
    attached: target.attached,
    webSocketUrl: target.webSocketUrl,
    location: decision.location,
  };
};

const assertRuntimeKind = (
  target: AuthorizedV8InspectorTarget,
  kind: ObserveJavaScriptRuntimeInput["runtime_kind"],
): void => {
  const accepted =
    kind === "electron-preload" || kind === "electron-renderer"
      ? target.type === "page"
      : target.type === "node";
  if (!accepted)
    throw new BrowserObservationError(
      "observe_javascript_runtime",
      "target_not_allowed",
      {
        detail: `Declared runtime_kind ${String(kind)} is incompatible with Inspector target ${target.id} protocol type ${target.type}.`,
        diagnostics: {
          target_id: target.id,
          protocol_type: target.type,
          runtime_kind: kind ?? null,
        },
        remediationAction:
          "Correct runtime_kind to match the selected target's protocol type (node for Node or Electron main, page for Electron renderer or preload), or omit runtime_kind to retain an unknown role. The declared role is not authenticated by Inspector.",
      },
    );
};

const emptyCaptureState = (): CaptureState => ({
  scripts: [],
  contexts: new Map(),
  latestContexts: new Map(),
  eventsObserved: 0,
  eventsRetained: 0,
  eventsDropped: 0,
  metadataBytes: 0,
  scriptsObserved: 0,
  invalidScripts: 0,
  parseFailedScripts: 0,
  invalidContexts: 0,
  truncated: false,
  truncationReasons: new Set(),
});

const ingestEvent = (event: CdpReceivedEvent, state: CaptureState): void => {
  const registered = event.registered;
  switch (registered?.method) {
    case "Debugger.scriptParsed":
      state.eventsObserved += 1;
      ingestScript(registered.payload.facts, state);
      return;
    case "Debugger.scriptFailedToParse": {
      state.eventsObserved += 1;
      const { facts } = registered.payload;
      if (facts.scriptId === undefined || facts.url === undefined)
        state.invalidScripts += 1;
      else state.parseFailedScripts += 1;
      retainEvent(state, 0);
      return;
    }
    case "Runtime.executionContextCreated":
    case "Runtime.executionContextDestroyed":
    case "Runtime.executionContextsCleared":
      state.eventsObserved += 1;
      ingestContext(registered, state);
      return;
    default:
      return;
  }
};

const ingestScript = (
  facts: CdpScriptParsedFacts,
  state: CaptureState,
): void => {
  state.scriptsObserved += 1;
  const rawUrl = facts.url;
  if (rawUrl === undefined) {
    state.invalidScripts += 1;
    retainEvent(state, 0);
    return;
  }
  const { metadata } = facts;
  const context =
    facts.contextKey === null
      ? undefined
      : state.latestContexts.get(facts.contextKey);
  const draft: ScriptDraft = {
    rawUrl,
    executionContextKey:
      context?.state === "created" ? context.contextKey : null,
    executionContextId:
      facts.contextKey === null ? null : (facts.contextId ?? null),
    cdpHash: metadata.hash,
    length: metadata.length,
    isModule: metadata.isModule,
  };
  const bytes = retainedMetadataBytes(draft);
  if (!retainEvent(state, bytes)) return;
  state.scripts.push(draft);
};

const ingestContext = (
  registered: CdpRegisteredEventOf<
    | "Runtime.executionContextCreated"
    | "Runtime.executionContextDestroyed"
    | "Runtime.executionContextsCleared"
  >,
  state: CaptureState,
): void => {
  if (registered.method === "Runtime.executionContextsCleared") {
    for (const context of state.latestContexts.values()) {
      if (context.state === "created") context.state = "cleared";
    }
    state.latestContexts.clear();
    retainEvent(state, 0);
    return;
  }
  const createdContext =
    registered.method === "Runtime.executionContextCreated"
      ? registered.payload.facts
      : undefined;
  const identity =
    registered.method === "Runtime.executionContextCreated"
      ? registered.payload.facts
      : registered.payload;
  const created = createdContext !== undefined;
  const key = identity.contextKey;
  if (key === null || identity.id === undefined) {
    state.invalidContexts += 1;
    retainEvent(state, 0);
    return;
  }
  const previous = state.latestContexts.get(key);
  state.latestContexts.delete(key);
  if (!created && previous !== undefined) {
    previous.state = "destroyed";
    state.latestContexts.set(key, previous);
    retainEvent(state, 0);
    return;
  }
  const draft: ContextDraft = {
    contextKey: `context_${String(state.contexts.size)}`,
    executionContextId: identity.id,
    state: created ? "created" : "destroyed",
    name: createdContext?.name ?? null,
    origin: createdContext?.origin ?? null,
  };
  if (!retainEvent(state, retainedMetadataBytes(draft))) return;
  state.contexts.set(draft.contextKey, draft);
  state.latestContexts.set(key, draft);
};

const retainEvent = (state: CaptureState, bytes: number): boolean => {
  if (!replaceRetainedMetadata(state, bytes)) return false;
  state.eventsRetained += 1;
  return true;
};

const replaceRetainedMetadata = (
  state: CaptureState,
  byteDelta: number,
): boolean => {
  if (state.metadataBytes + byteDelta > INSPECTOR_MAX_RETAINED_METADATA_BYTES) {
    state.eventsDropped += 1;
    state.truncated = true;
    state.truncationReasons.add("retained_metadata_budget_exceeded");
    return false;
  }
  state.metadataBytes += byteDelta;
  return true;
};

const waitForCapture = async (
  connection: CdpConnection,
  observationMs: number,
  signal?: AbortSignal,
): Promise<void> => {
  let removeDisconnect = (): void => undefined;
  let removeProtocolFailure = (): void => undefined;
  const disconnected = new Promise<never>((_resolve, reject) => {
    removeDisconnect = connection.onDisconnect((error) => reject(error));
  });
  const protocolFailure = new Promise<never>((_resolve, reject) => {
    removeProtocolFailure = connection.onProtocolFailure((error) =>
      reject(error),
    );
  });
  const timerOwner = new AbortController();
  const timerSignal =
    signal === undefined
      ? timerOwner.signal
      : AbortSignal.any([signal, timerOwner.signal]);
  try {
    await Promise.race([
      delayWithCancellation(
        observationMs,
        "observe_javascript_runtime",
        timerSignal,
      ),
      disconnected,
      protocolFailure,
    ]);
  } finally {
    timerOwner.abort(OwnerCancellation.noLongerNeeded);
    removeDisconnect();
    removeProtocolFailure();
  }
};

const retainedMetadataBytes = (value: ScriptDraft | ContextDraft): number => {
  const strings =
    "rawUrl" in value
      ? [value.rawUrl, value.rawUrl, value.executionContextKey, value.cdpHash]
      : [value.contextKey, value.name, value.origin];
  return (
    RETAINED_OBJECT_OVERHEAD_BYTES +
    strings.reduce((total, text) => total + (text?.length ?? 0) * 2, 0)
  );
};

const providerError = (
  cause: unknown,
  operation: BrowserObservationOperation,
): AnalysisError => {
  const fileFailure =
    operation === "observe_javascript_runtime" ||
    operation === "list_javascript_runtime_targets"
      ? mapElectronFileAuthorizationFailure(
          cause,
          V8_INSPECTOR_PROVIDER_IDENTITY.id,
          operation,
        )
      : undefined;
  if (fileFailure !== undefined) return fileFailure;
  if (cause instanceof AnalysisError) return cause;
  return new ProviderAdapterError(
    V8_INSPECTOR_PROVIDER_IDENTITY.id,
    operation,
    {
      cause,
    },
  );
};

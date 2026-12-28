import { layoutProperties } from "../domain/webElementLayout.js";
import type { InspectWebPageInput } from "../domain/browserObservation.js";
import type { WebPageInspection } from "../domain/browserObservationSchemas.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  isAborted,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { stableWebResources } from "../domain/webInventory.js";
import type { CdpEndpointDiscovery, CdpEndpointTarget } from "./CdpEndpoint.js";
import { CdpConnection } from "./CdpConnection.js";
import { onCdpTargetEvent } from "./CdpTargetEvents.js";
import { CdpCaptureEvents } from "./CdpCaptureEvents.js";
import { authorizedMainFrame } from "./CdpAuthorizedMainFrame.js";
import { cdpOriginScopeRefusal } from "./CdpOriginScopeError.js";
import { captureStorage } from "./CdpCaptureStorage.js";
import { CdpTargetDocument } from "./CdpTargetDocument.js";
import {
  cdpRootDocument,
  unverifiedDocumentLimitation,
} from "./CdpTargetSession.js";
import { optionalCdpCommand } from "./CdpOptionalCommand.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import {
  captureAccessibility,
  captureDom,
  captureFrames,
  captureResources,
  emptyDomCapture,
  excludeDocumentEvidence,
  type CapturedResource,
  type DomCapture,
} from "./CdpCaptureDocuments.js";
import { observedFrameUrl } from "./protocol/CdpFrameTree.js";
import {
  CdpMalformedReply,
  type CdpCommandResult,
} from "./protocol/CdpCommands.js";
import { capturedSvgNodeKind } from "./CdpCaptureDomNamespaces.js";
import {
  allowedSanitizedUrl,
  delayWithCancellation,
  browserObservationReadyPhase,
  reportCapture,
} from "./CdpCaptureValues.js";
import {
  captureScripts,
  finalizeScriptInventory,
} from "./CdpPageCaptureScripts.js";
import { CdpWorkerCapture } from "./CdpWorkerCapture.js";
import {
  observeCdpFrameTargetCoverage,
  webPageFrameSections,
} from "./CdpFrameTargetCoverage.js";
import { captureWorkers } from "./CdpPageCaptureWorkers.js";
import type { WebSourceMapRequest } from "./WebSourceMapFetcher.js";

export interface CaptureContext {
  readonly connection: CdpConnection;
  readonly sessionId: string | undefined;
  readonly operation: Extract<
    BrowserObservationOperation,
    "inspect_web_page" | "analyze_web_bundle"
  >;
  readonly discovery: CdpEndpointDiscovery;
  readonly target: CdpEndpointTarget;
  readonly input: InspectWebPageInput;
  readonly signal?: AbortSignal;
  readonly progress?: ProgressReporter;
}

interface CaptureState {
  readonly workers: CdpWorkerCapture | undefined;
  readonly context: CaptureContext;
  readonly events: CdpCaptureEvents;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly limitations: string[];
  readonly startedAt: string;
}

interface CapturedSections {
  readonly attachedUrl: string;
  readonly frames: WebPageInspection["frames"];
  readonly dom: DomCapture;
  readonly accessibility: ReturnType<typeof captureAccessibility>;
  readonly scripts: WebPageInspection["scripts"];
  readonly resources: WebPageInspection["resources"];
  readonly workers: WebPageInspection["workers"];
  readonly storage: WebPageInspection["storage"];
}

export interface CapturedPage {
  readonly inspection: WebPageInspection;
  readonly sourceMapRequests: readonly WebSourceMapRequest[];
}

export const capturePage = async (
  context: CaptureContext,
  requireTransportClose: () => void,
): Promise<CapturedPage> => {
  const allowedOrigins = new Set(context.input.allowed_origins);
  const events = new CdpCaptureEvents(context.input, allowedOrigins);
  const removeListener = onCdpTargetEvent(
    context.connection,
    context.sessionId,
    (event) => events.ingest(event),
  );
  const state: CaptureState = {
    workers:
      context.operation === "inspect_web_page"
        ? new CdpWorkerCapture(
            context,
            allowedOrigins,
            [],
            events,
            requireTransportClose,
          )
        : undefined,
    context,
    events,
    allowedOrigins,
    limitations: [
      ...(context.discovery.limitations ?? []),
      "Observation starts when REA attaches; prior network and console activity is unavailable.",
      "Worker attachment flags describe any debugging client. Worker observations require proven page ownership or explicit selection and cover only events after attachment; short-lived workers may be absent from the inventory.",
      "Raw network headers, bodies, cookies, storage values, console objects, and WebSocket payloads are never retained; explicitly requested primitive console text is retained verbatim, while payload captures retain value-free shapes.",
      "Source maps are reported only as declarative URLs and are not fetched.",
      "URL-less scripts and console events without an allowed source URL are excluded because their origin cannot be proven.",
      ...(context.target.attached === null
        ? [
            "CDP discovery could not establish the target's debugger attachment state.",
          ]
        : []),
    ],
    startedAt: new Date().toISOString(),
  };
  try {
    return await captureAuthorizedPage(state);
  } catch (cause: unknown) {
    if (
      !isAborted(context.signal) &&
      !(cause instanceof AnalysisCancelledError) &&
      !(cause instanceof AnalysisError && cause.userCategory === "cancelled")
    )
      assertObservedCaptureValid(state, cause);
    state.workers?.check();
    throw cause;
  } finally {
    removeListener();
    events.document?.close();
    await state.workers?.close();
  }
};

const assertObservedCaptureValid = (
  state: CaptureState,
  cause?: unknown,
): void => {
  const reason =
    state.events.document?.changed === true
      ? "target_changed"
      : state.events.unknownRootIdentity
        ? "protocol_error"
        : state.events.originViolation
          ? "target_not_allowed"
          : undefined;
  if (reason === "target_not_allowed")
    throw cdpOriginScopeRefusal(state.context.operation, { cause });
  if (reason !== undefined) {
    if (cause instanceof BrowserObservationError && cause.reason === reason)
      throw cause;
    throw new BrowserObservationError(state.context.operation, reason, {
      cause,
    });
  }
};

const captureAuthorizedPage = async (
  state: CaptureState,
): Promise<CapturedPage> => {
  const { context, allowedOrigins, limitations } = state;
  const { input } = context;
  await authorizeObservationWindow(state);
  await captureJsonResponseBodies(state);
  const frameResult = await authorizedMainFrame({
    connection: context.connection,
    sessionId: context.sessionId,
    signal: context.signal,
    allowedOrigins,
    operation: context.operation,
    document: state.events.document,
  });
  const attachedUrl = observedFrameUrl(frameResult.root.url) ?? "";
  const frameCapture = captureFrames(
    frameResult,
    allowedOrigins,
    undefined,
    state.events.completeness,
  );
  const frames = frameCapture.items;
  const captureDocument = cdpRootDocument(frameResult);
  if (frameCapture.root === undefined || captureDocument === undefined)
    throw new BrowserObservationError("inspect_web_page", "protocol_error");
  assertObservedCaptureValid(state);
  const frameIds = new Set(frames.map((frame) => frame.frame_id));
  if (state.workers === undefined)
    await observeCdpFrameTargetCoverage(
      context,
      context.target.id,
      frameIds,
      state.events.completeness,
      limitations,
      webPageFrameSections,
    );
  const resourceCapture = await capturePageResources(state);
  const resources = stableWebResources(
    resourceCapture.items.map(publicResource),
  );
  const dom = await capturePageDom(state, frameCapture.root);
  const accessibility = await accessibilityForFrames(state, frames);
  const scripts = await captureScripts({
    context,
    events: state.events,
    rawResources: resourceCapture.items,
    resources,
    frameIds,
  });
  const snapshotWorkers =
    state.workers === undefined
      ? await captureWorkers(
          { context, allowedOrigins, limitations, events: state.events },
          frameIds,
        )
      : undefined;
  const storageCapture = await captureStorage(
    context,
    attachedUrl,
    limitations,
  );
  if (!input.include_storage_keys)
    state.events.completeness.exclude("storage_keys", "not_approved", null);
  else if (storageCapture.keysExclusion !== undefined)
    state.events.completeness.exclude(
      "storage_keys",
      storageCapture.keysExclusion,
      null,
    );
  await reportCapture(context.progress, 3, "Normalizing browser evidence");
  await state.workers?.drain(frameIds);
  assertObservedCaptureValid(state);
  await assertCompletedDocument(state);
  const workers = snapshotWorkers ?? state.workers?.finish(frameIds) ?? [];
  limitations.push(...(state.workers?.limitations ?? []));
  state.events.settleUnexaminedResponseBodies();
  const scriptInventory = finalizeScriptInventory(scripts, state.events);
  state.events.recordScriptMetadataBudgetExclusions();
  return {
    inspection: normalizedInspection(state, {
      attachedUrl,
      frames,
      dom,
      accessibility,
      scripts: scriptInventory,
      resources,
      workers,
      storage: storageCapture.value,
    }),
    sourceMapRequests: scripts.sourceMapRequests,
  };
};

const assertCompletedDocument = async (state: CaptureState): Promise<void> => {
  const { context, allowedOrigins, events } = state;
  const completed = await context.connection.send(
    "Page.getFrameTree",
    {},
    context.sessionId,
    context.signal,
  );
  const comparison = events.document?.observeTree(completed);
  assertObservedCaptureValid(state);
  if (comparison === undefined)
    throw new BrowserObservationError("inspect_web_page", "protocol_error");
  await authorizedMainFrame({
    connection: context.connection,
    sessionId: context.sessionId,
    signal: context.signal,
    allowedOrigins,
    operation: context.operation,
    initial: completed,
    document: events.document,
  });
  assertObservedCaptureValid(state);
  if (events.document?.unknown === true) {
    events.completeness.attachLimited("frames");
    if (context.input.max_layout_elements !== undefined)
      events.completeness.attachLimited("layout");
    state.limitations.push(
      unverifiedDocumentLimitation(events.document.selected),
    );
  }
};

const capturePageResources = async (
  state: CaptureState,
): Promise<ReturnType<typeof captureResources>> => {
  const { connection, sessionId, signal } = state.context;
  try {
    return captureResources(
      await connection.send("Page.getResourceTree", {}, sessionId, signal),
      state.allowedOrigins,
      state.events.completeness,
    );
  } catch (cause: unknown) {
    if (!(cause instanceof CdpMalformedReply)) throw cause;
    state.events.completeness.exclude(
      "resources",
      "invalid_protocol_value",
      null,
    );
    return { items: [] };
  }
};

const captureJsonResponseBodies = async (
  state: CaptureState,
): Promise<void> => {
  const requests = state.events.responseBodyRequests();
  for (let index = 0; index < requests.length; index += 1) {
    const candidate = requests[index];
    if (candidate === undefined) continue;
    const current = state.events.currentResponseBodyRequest(candidate);
    if (current === undefined) continue;
    if (current.encoded_data_length === null) {
      state.events.responseBodyUnavailable(candidate);
      continue;
    }
    let reply: Awaited<
      ReturnType<typeof optionalCdpCommand<"Network.getResponseBody">>
    >;
    try {
      reply = await optionalCdpCommand(
        state.context,
        "Network.getResponseBody",
        { requestId: candidate.requestId },
        state.limitations,
      );
    } catch (cause: unknown) {
      if (
        !(cause instanceof CdpCommandRejection) ||
        cause.command !== "Network.getResponseBody" ||
        cause.code !== -32_000 ||
        cause.reportedMessage === null
      )
        throw cause;
      state.events.responseBodyUnavailable(candidate);
      state.limitations.push(
        `Response body unavailable for request ${candidate.requestId}: ${cause.userMessage}`,
      );
      continue;
    }
    if (reply.ok || reply.error._tag === "CdpMalformedReply") {
      state.events.ingestResponseBody(
        candidate,
        reply.ok ? reply.value : "malformed",
      );
      continue;
    }
    for (const remaining of requests.slice(index))
      state.events.responseBodyUnavailable(remaining);
    return;
  }
};

const authorizeObservationWindow = async (
  state: CaptureState,
): Promise<void> => {
  const { context, allowedOrigins, events } = state;
  const { connection, sessionId, signal } = context;
  await reportCapture(
    context.progress,
    1,
    "Enabling passive CDP domains",
    "browser_observation_setup",
  );
  await connection.send("Page.enable", {}, sessionId, signal);
  const initialFrameResult = await authorizedMainFrame({
    connection: context.connection,
    sessionId: context.sessionId,
    signal: context.signal,
    allowedOrigins,
    operation: context.operation,
  });
  const initialFrames = captureFrames(initialFrameResult, allowedOrigins);
  const document = cdpRootDocument(initialFrameResult);
  if (initialFrames.root === undefined || document === undefined)
    throw new BrowserObservationError("inspect_web_page", "protocol_error");
  events.beginAuthorizedFrame(CdpTargetDocument.watch(context, document));
  await enableObservationDomains(state);
  await state.workers?.start(
    new Set(initialFrames.items.map((frame) => frame.frame_id)),
  );
  await reportCapture(
    context.progress,
    2,
    "Observing page events",
    browserObservationReadyPhase,
  );
  await delayWithCancellation(
    context.input.observation_ms,
    context.operation,
    state.workers?.signal ?? signal,
  );
  assertObservedCaptureValid(state);
};

const readLayoutViewport = async (state: CaptureState) => {
  assertObservedCaptureValid(state);
  const metrics = await optionalCdpCommand(
    state.context,
    "Page.getLayoutMetrics",
    {},
    state.limitations,
  );
  assertObservedCaptureValid(state);
  state.limitations.push(
    "Bounds are raw CDP main-document coordinates affected by device scaling. Viewport metrics are sampled separately. Device pixel ratio, visibility and authored declarations are unknown.",
  );
  if (
    !metrics.ok ||
    metrics.value.visualViewport.scale !== metrics.value.cssVisualViewport.scale
  ) {
    state.events.completeness.unavailable(
      "layout",
      metrics.ok || metrics.error._tag === "CdpMalformedReply"
        ? "invalid_protocol_value"
        : "provider_unavailable",
    );
    return null;
  }
  const { cssVisualViewport: css, visualViewport: device } = metrics.value;
  return {
    width: css.clientWidth,
    height: css.clientHeight,
    page_x: css.pageX,
    page_y: css.pageY,
    scale: css.scale,
    device_width: device.clientWidth,
    device_height: device.clientHeight,
  };
};

const capturePageDom = async (
  state: CaptureState,
  frame: WebPageInspection["frames"][number],
): Promise<DomCapture> => {
  const { context, allowedOrigins } = state;
  const limit = context.input.max_layout_elements;
  const completeness = state.events.completeness;
  const viewport = limit === undefined ? null : await readLayoutViewport(state);
  let result: CdpCommandResult<"DOMSnapshot.captureSnapshot">;
  try {
    result = await context.connection.send(
      "DOMSnapshot.captureSnapshot",
      {
        computedStyles:
          limit === undefined ? [] : [...layoutProperties.options],
        includePaintOrder: false,
        includeDOMRects: false,
      },
      context.sessionId,
      context.signal,
    );
  } catch (cause: unknown) {
    if (!(cause instanceof CdpMalformedReply)) throw cause;
    excludeDocumentEvidence(
      state.events.completeness,
      "invalid_protocol_value",
      null,
    );
    if (limit === undefined) return emptyDomCapture;
    completeness.unavailable("layout", "invalid_protocol_value");
    return { ...emptyDomCapture, layout: null };
  }
  const capture = captureDom(
    result,
    allowedOrigins,
    completeness,
    limit === undefined ? undefined : { frame, limit, viewport, completeness },
  );
  let step = capture.next();
  let descriptionUnavailable = false;
  const pendingController = new AbortController();
  const signal =
    context.signal === undefined
      ? pendingController.signal
      : AbortSignal.any([context.signal, pendingController.signal]);
  while (!step.done) {
    const pending = step.value.map(async (query) => {
      if (descriptionUnavailable) return undefined;
      try {
        return capturedSvgNodeKind(
          query,
          await context.connection.send(
            "DOM.describeNode",
            { backendNodeId: query.backendNodeId, depth: 0 },
            context.sessionId,
            signal,
          ),
        );
      } catch (cause: unknown) {
        if (cause instanceof CdpMalformedReply) return undefined;
        if (!(cause instanceof CdpCommandRejection)) throw cause;
        if (cause.code === -32_601) descriptionUnavailable = true;
        else if (cause.code !== -32_000) throw cause;
        return undefined;
      }
    });
    try {
      step = capture.next(await Promise.all(pending));
    } catch (cause: unknown) {
      pendingController.abort(OwnerCancellation.noLongerNeeded);
      await Promise.allSettled(pending);
      throw cause;
    }
  }
  if (step.value.unresolvedSvgNodes > 0)
    state.limitations.push(
      `SVG identity was unavailable for ${String(step.value.unresolvedSvgNodes)} snapshotted XLink candidate nodes; their URL destinations remain unknown.`,
    );
  return step.value;
};

const normalizedInspection = (
  state: CaptureState,
  captured: CapturedSections,
): WebPageInspection => ({
  browser: state.context.discovery.version,
  target: normalizedTarget(
    state.context.target,
    captured.attachedUrl,
    state.allowedOrigins,
  ),
  capture_window: {
    started_at: state.startedAt,
    ended_at: new Date().toISOString(),
    observation_ms: state.context.input.observation_ms,
  },
  completeness: state.events.completeness.snapshot(),
  frames: [...captured.frames],
  dom: {
    ...(captured.dom.layout === undefined
      ? {}
      : { layout: captured.dom.layout }),
    total_nodes: captured.dom.total,
    node_value_length_unit: captured.dom.nodeValueLengthUnit,
    nodes: [...captured.dom.nodes],
  },
  accessibility: {
    total_nodes: captured.accessibility.total,
    text_capture: captured.accessibility.textCapture,
    nodes: [...captured.accessibility.nodes],
  },
  scripts: captured.scripts,
  resources: [...captured.resources],
  network: {
    requests: [...state.events.network.values()],
    websocket_connections: [...state.events.webSocketConnectionsById.values()],
    coverage_started_at: state.events.coverageStartedAt("Network"),
    prior_activity_available: false,
  },
  console: {
    events: [...state.events.console],
    coverage_started_at: state.events.coverageStartedAt("Runtime"),
    prior_activity_available: false,
  },
  workers: [...captured.workers],
  metadata: {
    responses: [...state.events.responseMetadata],
    dom_urls: [...captured.dom.urls],
    agent_hints: deduplicatedAgentHints([
      ...state.events.agentHints,
      ...captured.dom.agentHints,
    ]),
    excluded_dom_urls: captured.dom.excludedUrls,
    headers_allowlisted: true,
  },
  storage: captured.storage,
  limitations: state.limitations,
});

const enableObservationDomains = async (state: CaptureState): Promise<void> => {
  const { connection, sessionId, signal } = state.context;
  await connection.send("Runtime.enable", {}, sessionId, signal);
  state.events.markDomainEnabled("Runtime");
  await connection.send("Debugger.enable", {}, sessionId, signal);
  await connection.send("Network.enable", {}, sessionId, signal);
  state.events.markDomainEnabled("Network");
};

const accessibilityForFrames = async (
  state: CaptureState,
  frames: readonly { readonly frame_id: string }[],
): Promise<ReturnType<typeof captureAccessibility>> => {
  const { context, limitations, events } = state;
  const results: CdpCommandResult<"Accessibility.getFullAXTree">[] = [];
  let unavailable = false;
  for (const frame of frames) {
    const reply = await optionalCdpCommand(
      context,
      "Accessibility.getFullAXTree",
      { frameId: frame.frame_id },
      limitations,
    );
    if (reply.ok) results.push(reply.value);
    else if (reply.error._tag === "CdpCommandUnavailable") {
      unavailable = true;
      break;
    } else
      events.completeness.exclude(
        "accessibility",
        "invalid_protocol_value",
        null,
      );
  }
  if (unavailable) events.completeness.unavailable("accessibility");
  const capture = captureAccessibility(results, {
    includeText: context.input.include_accessibility_text,
    ...(results.length === 0 && unavailable ? { unavailable: true } : {}),
    completeness: events.completeness,
  });
  if (!context.input.include_accessibility_text)
    events.completeness.exclude(
      "accessibility",
      "not_approved",
      capture.textCapture.excluded_fields,
    );
  if (capture.hasUnobservedChildren)
    events.completeness.truncate("accessibility");
  return capture;
};

const publicResource = ({ rawUrl: _rawUrl, ...resource }: CapturedResource) =>
  resource;

const deduplicatedAgentHints = (
  hints: WebPageInspection["metadata"]["agent_hints"],
): WebPageInspection["metadata"]["agent_hints"] => {
  const seen = new Set<string>();
  return hints.filter((hint) => {
    const key = `${hint.mechanism}\0${hint.declaration}\0${hint.url ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const normalizedTarget = (
  target: CdpEndpointTarget,
  currentUrl: string,
  allowedOrigins: ReadonlySet<string>,
): WebPageInspection["target"] => {
  const url = allowedSanitizedUrl(currentUrl, allowedOrigins);
  return {
    target_id: target.id,
    type: target.type,
    title: target.title,
    url: url?.url ?? "[unsupported-url]",
    origin: url?.origin ?? "",
    attached: target.attached,
  };
};

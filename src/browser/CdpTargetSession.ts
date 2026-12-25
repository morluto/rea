import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  CDP_DISCOVERY_RESPONSE_TIMEOUT_MS,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
} from "../domain/browserDeadline.js";
import type { BrowserObservationEndpoint } from "../domain/browserObservation.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisCancelledError,
  isAborted,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { isCdpSessionGoneRejection } from "./CdpCommandRejection.js";
import { CdpConnection } from "./CdpConnection.js";
import type { CdpDomainDisableCommand } from "./protocol/CdpCommands.js";
import {
  observedFrameUrl,
  type CdpFrameTree,
} from "./protocol/CdpFrameTree.js";
import {
  CdpTargetSessionOwner,
  bindCdpTransportCleanup,
} from "./CdpTargetSessionOwner.js";
import {
  cdpTargetWebSocket,
  discoverCdpBrowserSocket,
  discoverCdpEndpoint,
  withCdpDiscoveryDeadline,
  type CdpEndpointDiscovery,
  type CdpEndpointTarget,
} from "./CdpEndpoint.js";

export interface CdpTargetSession {
  readonly connection: CdpConnection;
  readonly sessionId: string | undefined;
  readonly domainCleanup: ReadonlySet<CdpDomainDisableCommand>;
}

const createCdpTargetSession = (
  connection: CdpConnection,
  sessionId: string | undefined,
): CdpTargetSession => ({
  connection,
  sessionId,
  domainCleanup: connection.trackTargetDomains(sessionId),
});

export interface CdpDocumentIdentity {
  readonly frameId: string;
  readonly loaderId?: string | undefined;
  readonly url?: string | undefined;
}

export type CdpDocumentComparison =
  | "same"
  | "same_document_navigation"
  | "changed"
  | "unknown";

const knownLoader = (loaderId: string | undefined): string | undefined =>
  loaderId === "" ? undefined : loaderId;

export const compareCdpDocuments = (
  selected: CdpDocumentIdentity,
  observed: CdpDocumentIdentity,
): CdpDocumentComparison => {
  if (selected.frameId !== observed.frameId) return "changed";
  const before = knownLoader(selected.loaderId);
  const after = knownLoader(observed.loaderId);
  if (before === undefined || after === undefined) return "unknown";
  if (before !== after) return "changed";
  return selected.url === observed.url ? "same" : "same_document_navigation";
};

export const cdpRootDocument = (
  tree: CdpFrameTree,
): CdpDocumentIdentity | undefined => {
  const { frameId, identityIssue, parentRelation, loaderId, loaderIssue } =
    tree.root.facts;
  if (
    frameId === null ||
    identityIssue !== null ||
    parentRelation !== "root" ||
    loaderIssue !== null
  )
    return undefined;
  return { frameId, loaderId, url: observedFrameUrl(tree.root.url) };
};

export const unverifiedDocumentLimitation = (
  selected: CdpDocumentIdentity,
): string =>
  `The ${knownLoader(selected.loaderId) === undefined ? "initial" : "final"} document loader identity was unavailable, so document stability could not be verified. Retry after the page finishes loading.`;

export class CdpDocumentTracker {
  readonly selected: CdpDocumentIdentity;
  #current: CdpDocumentIdentity;
  #changed = false;
  #unknown = false;

  constructor(selected: CdpDocumentIdentity) {
    this.selected = selected;
    this.#current = selected;
  }

  get current(): CdpDocumentIdentity {
    return this.#current;
  }

  get changed(): boolean {
    return this.#changed;
  }

  get unknown(): boolean {
    return this.#unknown;
  }

  observe(observed: CdpDocumentIdentity): CdpDocumentComparison {
    const comparison = compareCdpDocuments(this.#current, observed);
    if (comparison === "changed") this.#changed = true;
    if (comparison === "unknown") this.#unknown = true;
    this.#current = {
      ...observed,
      loaderId:
        knownLoader(observed.loaderId) ??
        (comparison === "changed" ? undefined : this.#current.loaderId),
    };
    return comparison;
  }
}

export interface CdpOpenedEndpoint {
  readonly discovery: CdpEndpointDiscovery;
  readonly connection: CdpConnection | undefined;
  readonly reusableBrowserSocket?: boolean;
}

interface CdpEndpointOptions {
  readonly signal?: AbortSignal | undefined;
  readonly discoveryTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly owner?: CdpTargetSessionOwner;
  readonly reuseBrowserSocket?: boolean;
}

export const openCdpEndpoint = async (
  endpoint: BrowserObservationEndpoint,
  operation: BrowserObservationOperation,
  {
    signal,
    discoveryTimeoutMs = CDP_DISCOVERY_RESPONSE_TIMEOUT_MS,
    commandTimeoutMs,
    owner,
    reuseBrowserSocket: requestReuse,
  }: CdpEndpointOptions = {},
): Promise<CdpOpenedEndpoint> => {
  if (endpoint.transport === "http_discovery")
    return {
      discovery: await discoverCdpEndpoint(
        endpoint.url,
        operation,
        signal,
        discoveryTimeoutMs,
      ),
      connection: undefined,
    };
  const reuseBrowserSocket = owner !== undefined && requestReuse === true;
  const discoveryGuardTimeoutMs = Math.min(
    MAX_NODE_TIMER_DELAY_MS,
    discoveryTimeoutMs + 1_000,
  );
  const discoveryLimits = {
    commandTimeoutMs: discoveryGuardTimeoutMs,
    handshakeTimeoutMs: discoveryGuardTimeoutMs,
  };
  return await withCdpDiscoveryDeadline(
    operation,
    signal,
    async (deadlineSignal) => {
      const acquired = reuseBrowserSocket
        ? await owner.acquireBrowserSocket(
            endpoint.url,
            operation,
            { signal: deadlineSignal },
            discoveryLimits,
          )
        : {
            connection:
              owner === undefined
                ? await CdpConnection.connect(
                    endpoint.url,
                    operation,
                    deadlineSignal,
                    discoveryLimits,
                  )
                : await owner.connect(
                    endpoint.url,
                    operation,
                    { signal: deadlineSignal },
                    "browser-endpoint",
                    discoveryLimits,
                  ),
            reused: false,
          };
      try {
        const discovery = await discoverCdpBrowserSocket(
          acquired.connection,
          endpoint.url,
          operation,
          deadlineSignal,
        );
        const selectedTimeout =
          commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
        if (reuseBrowserSocket) {
          owner.admitBrowserSocket(endpoint.url, acquired.connection);
          return {
            discovery,
            connection: acquired.connection.withOperation(
              operation,
              selectedTimeout,
            ),
            reusableBrowserSocket: true,
          };
        }
        acquired.connection.selectCommandTimeout(selectedTimeout);
        return {
          discovery,
          connection: acquired.connection,
        };
      } catch (cause: unknown) {
        const releaseLeaseOnly =
          reuseBrowserSocket &&
          isAborted(deadlineSignal) &&
          cause instanceof AnalysisCancelledError &&
          acquired.connection.isReusable();
        return await failCdpOpenAfterCleanup(
          acquired.connection,
          cause,
          operation,
          owner,
          reuseBrowserSocket
            ? releaseLeaseOnly
              ? "release"
              : "evict"
            : "finish",
        );
      }
    },
    discoveryTimeoutMs,
  );
};

export const openCdpTargetSession = async (
  endpoint: CdpOpenedEndpoint,
  target: CdpEndpointTarget,
  operation: BrowserObservationOperation,
  {
    signal,
    owner,
    ...limits
  }: {
    readonly signal: AbortSignal | undefined;
    readonly owner: CdpTargetSessionOwner;
    readonly commandTimeoutMs: number;
    readonly maxPayloadBytes?: number;
  },
): Promise<CdpTargetSession> => {
  const borrowed = endpoint.connection;
  if (borrowed !== undefined)
    return attachCdpTargetSession(borrowed, target, operation, signal, owner);
  const webSocket = cdpTargetWebSocket(endpoint.discovery, target, operation);
  const connection = await owner.connect(
    webSocket.url,
    operation,
    signal === undefined ? {} : { signal },
    target.id,
    limits,
  );
  if (webSocket.scope === "page")
    return createCdpTargetSession(connection, undefined);
  try {
    return await attachCdpTargetSession(
      connection,
      target,
      operation,
      signal,
      owner,
    );
  } catch (cause: unknown) {
    return await failCdpOpenAfterCleanup(connection, cause, operation, owner);
  }
};

export const attachCdpTargetSession = async (
  connection: CdpConnection,
  target: CdpEndpointTarget,
  operation: BrowserObservationOperation,
  signal?: AbortSignal,
  owner?: CdpTargetSessionOwner,
): Promise<CdpTargetSession> => {
  try {
    const { sessionId } = await connection.send(
      "Target.attachToTarget",
      { targetId: target.id, flatten: true },
      undefined,
      signal,
    );
    return createCdpTargetSession(connection, sessionId);
  } catch (cause: unknown) {
    if (owner === undefined)
      return await failCdpOpenAfterCleanup(connection, cause, operation);
    throw cause;
  }
};

export const failCdpOpenAfterCleanup = async (
  connection: CdpConnection,
  primary: unknown,
  operation: BrowserObservationOperation,
  owner?: CdpTargetSessionOwner,
  ownerDisposition: "finish" | "evict" | "release" = "finish",
): Promise<never> => {
  try {
    if (owner === undefined) await connection.close();
    else if (ownerDisposition === "release")
      await owner.releaseBrowserSocket(connection);
    else if (ownerDisposition === "evict")
      await owner.evictBrowserSocket(connection);
    else await owner.finish(connection);
  } catch (cleanup: unknown) {
    throw combineOpenFailure(primary, cleanup, operation);
  }
  throw primary;
};

const combineOpenFailure = (
  primary: unknown,
  cleanup: unknown,
  operation: BrowserObservationOperation,
): unknown =>
  primary instanceof AnalysisError && cleanup instanceof AnalysisError
    ? bindCdpTransportCleanup(
        cleanup,
        analysisErrorWithCleanupFailure(primary, cleanup, operation),
      )
    : new AggregateError(
        [primary, cleanup],
        `CDP operation ${operation} failed and its transport cleanup is incomplete.`,
        { cause: primary },
      );

export const closeCdpTargetSession = async (
  targetSession: CdpTargetSession,
  signal?: AbortSignal,
  owner?: CdpTargetSessionOwner,
  reuseBrowserSocket = false,
  childCleanupConfirmed = true,
): Promise<void> => {
  if (owner !== undefined) {
    if (reuseBrowserSocket) {
      await owner.releaseBrowserSocket(targetSession.connection, async () => {
        const pageDetached = await cleanupCdpTargetCommands(
          targetSession,
          signal,
        );
        return pageDetached && childCleanupConfirmed;
      });
      return;
    }
    await owner.finish(targetSession.connection, async () => {
      await cleanupCdpTargetCommands(targetSession, signal);
    });
    return;
  }
  await cleanupCdpTargetCommands(targetSession, signal);
  await targetSession.connection.close();
};

const cleanupCdpTargetCommands = async (
  targetSession: CdpTargetSession,
  signal?: AbortSignal,
): Promise<boolean> => {
  const { connection, sessionId } = targetSession;
  const cleanup = new AbortController();
  const domainSignal =
    signal === undefined
      ? cleanup.signal
      : AbortSignal.any([cleanup.signal, signal]);
  const timeout = setTimeout(
    () => cleanup.abort(OwnerCancellation.deadlineElapsed),
    1_000,
  );
  timeout.unref();
  try {
    if (!isAborted(signal)) {
      for (const command of [...targetSession.domainCleanup].reverse()) {
        if (isAborted(domainSignal)) break;
        try {
          await connection.send(command, {}, sessionId, domainSignal);
        } catch {
          // Best-effort domain cleanup; session detachment or transport close follows.
        }
      }
    }
    if (sessionId === undefined) return true;
    if (isAborted(cleanup.signal)) return false;
    try {
      await connection.send(
        "Target.detachFromTarget",
        { sessionId },
        undefined,
        cleanup.signal,
      );
      return true;
    } catch (cause: unknown) {
      if (isCdpSessionGoneRejection(cause)) return true;
      return false;
    }
  } finally {
    clearTimeout(timeout);
    cleanup.abort(OwnerCancellation.noLongerNeeded);
  }
};

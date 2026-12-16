import {
  AnalysisCleanupLease,
  ArtifactResourceScope,
} from "../resources/index.js";
import { randomUUID } from "node:crypto";

import { z } from "zod";
import {
  registeredCdpEvent,
  type CdpEventPayload,
  type CdpRegisteredEvent,
} from "./protocol/CdpEvents.js";
import type { BrowserContext, Page } from "playwright-core";

import type { BrowserScenario } from "../domain/browserScenario.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserScenarioSecrets } from "./BrowserScenarioSecrets.js";
import { isCdpSessionGoneRejection } from "./CdpCommandRejection.js";
import { CdpConnection, type CdpReceivedEvent } from "./CdpConnection.js";
import { withPlaywrightExecutionBoundary } from "./PlaywrightExecutionBoundary.js";
import {
  admitCdpReply,
  type CdpCommand,
  type CdpCommandParams,
  type CdpCommandResult,
} from "./protocol/CdpCommands.js";
import {
  newPlaywrightCdpSession,
  type PlaywrightCdpSession,
} from "./PlaywrightCdpSession.js";
import {
  releaseLateScenarioCommand,
  scenarioCommandPending,
  scenarioCommandTimeoutMs,
  withScenarioCommandDeadline,
} from "./ScenarioCommandDeadline.js";
import { isRecord } from "../kernel/isRecord.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { BrowserStartupCoordinator } from "./PlaywrightScenarioStartupProxy.js";

type StorageEventMethod =
  | "Runtime.executionContextCreated"
  | "Runtime.executionContextDestroyed"
  | "Runtime.executionContextsCleared"
  | "Debugger.scriptParsed"
  | "Debugger.paused"
  | "Target.attachedToTarget"
  | "Target.detachedFromTarget"
  | "Target.receivedMessageFromTarget";
const STORAGE_EVENT_METHODS = [
  "Runtime.executionContextCreated",
  "Runtime.executionContextDestroyed",
  "Runtime.executionContextsCleared",
  "Debugger.scriptParsed",
  "Debugger.paused",
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.receivedMessageFromTarget",
] as const satisfies readonly StorageEventMethod[];
type StorageEvent = Extract<CdpRegisteredEvent, { method: StorageEventMethod }>;
const isStorageEvent = (
  event: CdpRegisteredEvent | undefined,
): event is StorageEvent =>
  event !== undefined &&
  (STORAGE_EVENT_METHODS as readonly string[]).includes(event.method);

/** The nested transport's envelope: a command reply or an event message. */
const nestedProtocolMessage = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
type PausedCallFrames = Extract<
  CdpEventPayload<"Debugger.paused">,
  { success: true }
>["data"];

/** Private seeding needs every identity member a registered payload may leave unknown. */
const required = <T>(value: T | undefined, method: string): T => {
  if (value === undefined)
    throw new TypeError(`${method} declared a malformed payload.`);
  return value;
};

interface StorageContext {
  readonly id: number;
  readonly origin: string;
  readonly name: string;
  readonly frameId: string | undefined;
}

const storageContext = (
  facts: CdpEventPayload<"Runtime.executionContextCreated">["facts"],
): StorageContext => {
  const method = "Runtime.executionContextCreated";
  // A supplied frame claim must be a string; the empty spelling stays as reported.
  if (
    facts.frameClaim.state === "invalid" &&
    facts.frameClaim.frameId === undefined
  )
    required(undefined, method);
  return {
    id: required(facts.id, method),
    origin: required(facts.origin, method),
    name: required(facts.name, method),
    frameId: facts.frameClaim.frameId,
  };
};
const STORAGE_CLEANUP_TIMEOUT_MS = 1_000;

type StorageSeed = {
  local: [string, string][];
  session: [string, string][];
};

interface StorageTarget {
  readonly parentId: string | undefined;
  readonly topLevelTargetId: string;
  /** Replies of registered commands are admitted by their result schemas. */
  readonly send: <M extends CdpCommand>(
    method: M,
    params?: CdpCommandParams<M>,
    timeoutMs?: number,
  ) => Promise<CdpCommandResult<M>>;
  readonly contexts: Map<number, StorageContext>;
  readonly mainContexts: Map<number, StorageContext>;
  readonly scripts: Map<string, number>;
  ready: Promise<void>;
  waitingForDebugger: boolean;
}

type PendingReply = {
  readonly sessionId: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
};
export interface StorageBrowserConnection {
  send<M extends CdpCommand>(
    method: M,
    params?: CdpCommandParams<M>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CdpCommandResult<M>>;
  onEvent(listener: (event: CdpReceivedEvent) => void): () => void;
  onDisconnect(listener: (error: BrowserObservationError) => void): () => void;
  onProtocolFailure(
    listener: (error: BrowserObservationError) => void,
  ): () => void;
  beginCleanupGrace(timeoutMs: number): void;
  close(): Promise<void>;
}
type BrowserCdpConnector = (
  endpoint: string,
  commandTimeoutMs: number,
  signal: AbortSignal | undefined,
  onConnected: (connection: StorageBrowserConnection) => void,
) => Promise<StorageBrowserConnection>;
type StorageInstallationOptions = {
  readonly signal?: AbortSignal;
  readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
  readonly connectBrowserCdp?: BrowserCdpConnector;
};
type StoragePage = {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly storageCdpEndpoint?: string | undefined;
  readonly storageStartupCoordinator?: BrowserStartupCoordinator | undefined;
};
type StorageTransport =
  | { readonly kind: "page"; readonly cdp: PlaywrightCdpSession }
  | { readonly kind: "browser"; readonly connection: StorageBrowserConnection };
export type PlaywrightScenarioStorageCleanup = {
  readonly loadingStopped: boolean;
};

const defaultConnectBrowserCdp: BrowserCdpConnector = (
  endpoint,
  commandTimeoutMs,
  signal,
  onConnected,
) =>
  CdpConnection.connect(
    endpoint,
    "capture_browser_scenario",
    signal,
    { commandTimeoutMs, handshakeTimeoutMs: commandTimeoutMs },
    onConnected,
  );

/** Owns pre-script storage seeding and its CDP instrumentation for one scenario. */
type StorageFailureContext = Readonly<
  Record<string, string | number | boolean | null>
>;

/** Add only protocol identities, preserving typed rejection and deadline ownership. */
const withStorageFailureContext = (
  cause: unknown,
  context: StorageFailureContext,
): BrowserObservationError => {
  const primary = cause instanceof AggregateError ? cause.cause : cause;
  const previous =
    primary instanceof BrowserObservationError
      ? primary.diagnostics?.browser_storage
      : undefined;
  const inherited = isRecord(previous) ? previous : {};
  const failure =
    cause instanceof BrowserObservationError
      ? cause
      : new BrowserObservationError(
          "capture_browser_scenario",
          "protocol_error",
          { cause },
        );
  return failure.retainDiagnostics({
    browser_storage: { ...inherited, ...context },
  });
};

export class PlaywrightScenarioStorage {
  readonly #seeds = new Map<string, StorageSeed>();
  readonly #initializedLocal = new Set<string>();
  readonly #initializedSession = new Set<string>();
  readonly #targets = new Map<string, StorageTarget>();
  readonly #replies = new Map<number, PendingReply>();
  readonly #sourceUrl = `rea-storage-${randomUUID()}`;
  readonly #seededDocumentKey = `__reaStorageSeededDocument_${randomUUID().replaceAll("-", "")}`;
  readonly #unsubscribers: (() => void)[] = [];
  readonly #instrumentedPopupTargetIds = new Set<string>();
  readonly #discoveredPopups = new WeakSet<Page>();
  #sequence = 0;
  #generation = 0;
  #closed = false;
  #cleanupCompleted = false;
  #loadingStopped = false;
  #popupSeedCoverageUnknown = false;
  readonly #discoveredPopupTargetIds = new Set<string>();
  readonly #popupIdentityProbes = new Set<Promise<void>>();
  readonly #popupIdentityResources = new ArtifactResourceScope();
  #rootSessionId: string | undefined;
  #rootTargetId: string | undefined;
  #rootBrowserContextId: string | undefined;
  #rootPage: Page | undefined;
  #context: BrowserContext | undefined;
  #failure: BrowserObservationError | undefined;
  #closePromise: Promise<PlaywrightScenarioStorageCleanup> | undefined;
  #detachPromise: Promise<void> | undefined;
  #rootInitialization: Promise<void> | undefined;
  #work: Promise<void> = Promise.resolve();
  #removeListeners: () => void = () => undefined;

  private constructor(
    private readonly transport: StorageTransport,
    private readonly signal: AbortSignal | undefined,
    private readonly commandTimeoutMs: number,
    private readonly ownsContext: boolean,
    private readonly coordinator:
      | BrowserStartupCoordinator
      | undefined = undefined,
  ) {}

  static async create(
    storagePage: StoragePage,
    scenario: BrowserScenario,
    secrets: BrowserScenarioSecrets,
    options: StorageInstallationOptions = {},
  ): Promise<PlaywrightScenarioStorage | undefined> {
    const { signal, retainCleanup } = options;
    const { context, page } = storagePage;
    if (
      scenario.storage.local_storage.length === 0 &&
      scenario.storage.session_storage.length === 0
    )
      return undefined;

    const commandTimeoutMs = scenarioCommandTimeoutMs(scenario);
    if (scenario.browser.mode === "launch") {
      const endpoint = storagePage.storageCdpEndpoint;
      if (endpoint === undefined)
        throw new BrowserObservationError(
          "capture_browser_scenario",
          "protocol_error",
          {
            detail:
              "Launch-mode storage seeding requires a browser CDP endpoint.",
          },
        );
      let connected: StorageBrowserConnection | undefined;
      let connectionSettled = false;
      const connect = options.connectBrowserCdp ?? defaultConnectBrowserCdp;
      const connecting = connect(endpoint, commandTimeoutMs, signal, (conn) => {
        connected = conn;
      });
      void connecting.then(
        () => {
          connectionSettled = true;
        },
        () => {
          connectionSettled = true;
        },
      );
      let connection: StorageBrowserConnection;
      try {
        connection = await withPlaywrightExecutionBoundary(
          () => connecting,
          undefined,
          signal,
        );
      } catch (cause: unknown) {
        if (connected !== undefined || !connectionSettled) {
          let closed = false;
          const lateCleanup = async (): Promise<void> => {
            if (closed) return;
            const instance =
              connected ?? (await connecting.catch(() => undefined));
            if (instance !== undefined) {
              instance.beginCleanupGrace(STORAGE_CLEANUP_TIMEOUT_MS);
              await instance.close();
            }
            closed = true;
          };
          const cleanup = new AnalysisCleanupLease(lateCleanup, [
            "browser_storage_transport",
          ]);
          retainCleanup?.(cleanup);
          const releasing = withPlaywrightExecutionBoundary(
            () => cleanup.release(),
            STORAGE_CLEANUP_TIMEOUT_MS,
          ).catch(() => undefined);
          if (connectionSettled && signal?.aborted !== true) await releasing;
        }
        throw cause;
      }
      const owner = new PlaywrightScenarioStorage(
        { kind: "browser", connection },
        signal,
        commandTimeoutMs,
        true,
        storagePage.storageStartupCoordinator,
      );
      owner.addSeeds(scenario.storage.local_storage, "local", secrets);
      owner.addSeeds(scenario.storage.session_storage, "session", secrets);
      return owner;
    }

    const connection = newPlaywrightCdpSession(
      context,
      page,
      "capture_browser_scenario",
    );
    let cdp: PlaywrightCdpSession;
    try {
      cdp = await withPlaywrightExecutionBoundary(
        () =>
          withScenarioCommandDeadline(
            () => connection,
            commandTimeoutMs,
            "command",
            "Target.attachToTarget",
          ),
        undefined,
        signal,
      );
    } catch (cause: unknown) {
      if (signal?.aborted === true) {
        let detached = false;
        const lateCleanup = async (): Promise<void> => {
          let session: PlaywrightCdpSession;
          try {
            session = await connection;
          } catch {
            return;
          }
          if (!detached) {
            await session.detach();
            detached = true;
          }
        };
        const cleanup = new AnalysisCleanupLease(lateCleanup, [
          "browser_storage_transport",
        ]);
        retainCleanup?.(cleanup);
        void withPlaywrightExecutionBoundary(
          () => cleanup.release(),
          STORAGE_CLEANUP_TIMEOUT_MS,
        ).catch(() => undefined);
      } else if (scenarioCommandPending(cause) !== undefined) {
        const cleanup = new AnalysisCleanupLease(
          () => releaseLateScenarioCommand(cause),
          ["browser_storage_transport"],
        );
        retainCleanup?.(cleanup);
        void withPlaywrightExecutionBoundary(
          () => cleanup.release(),
          STORAGE_CLEANUP_TIMEOUT_MS,
        ).catch(() => undefined);
      }
      throw cause;
    }
    const owner = new PlaywrightScenarioStorage(
      { kind: "page", cdp },
      signal,
      commandTimeoutMs,
      false,
    );
    owner.addSeeds(scenario.storage.local_storage, "local", secrets);
    owner.addSeeds(scenario.storage.session_storage, "session", secrets);
    return owner;
  }

  async initialize(page: Page, context: BrowserContext): Promise<void> {
    this.#rootPage = page;
    this.#context = context;
    const initialization =
      this.transport.kind === "browser"
        ? this.initializeBrowser(page, context, this.transport.connection)
        : this.initializeRoot(page, context, this.transport.cdp);
    this.#rootInitialization = initialization;
    await withPlaywrightExecutionBoundary(
      () => initialization,
      undefined,
      this.signal,
    );
  }

  private async initializeBrowser(
    page: Page,
    context: BrowserContext,
    connection: StorageBrowserConnection,
  ): Promise<void> {
    this.listen(page, context);
    await withScenarioCommandDeadline(
      () =>
        connection.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "page", exclude: false }, { exclude: true }],
        }),
      this.commandTimeoutMs,
      "command",
      "Target.setAutoAttach",
    );
    if (this.#closed) return;
    this.coordinator?.enable();
    if (this.#rootSessionId === undefined)
      throw new BrowserObservationError(
        "capture_browser_scenario",
        "protocol_error",
        {
          detail:
            "Browser storage instrumentation did not attach to the launched page target.",
        },
      );
    await Promise.all(
      [...this.#targets.values()].map((target) => target.ready),
    );
    if (this.#failure !== undefined) throw this.#failure;
  }

  private async initializeRoot(
    page: Page,
    context: BrowserContext,
    cdp: PlaywrightCdpSession,
  ): Promise<void> {
    const rootInfo = await withScenarioCommandDeadline(
      () => cdp.send("Target.getTargetInfo"),
      this.commandTimeoutMs,
      "command",
      "Target.getTargetInfo",
    );
    if (this.#closed) return;
    this.#rootSessionId = "";
    this.#rootTargetId = rootInfo.targetInfo.targetId;
    const root = this.createTarget(
      undefined,
      rootInfo.targetInfo.targetId,
      (method, params, timeoutMs = this.commandTimeoutMs) =>
        withScenarioCommandDeadline(
          () => cdp.send(method, params),
          timeoutMs,
          "command",
          method,
        ),
    );
    this.#targets.set("", root);
    this.listen(page, context);
    const ready = this.initializeTarget(root);
    root.ready = ready;
    await ready;
  }

  private addSeeds(
    blocks: BrowserScenario["storage"]["local_storage"],
    kind: "local" | "session",
    secrets: BrowserScenarioSecrets,
  ): void {
    for (const { origin, entries } of blocks) {
      const seed = this.#seeds.get(origin) ?? { local: [], session: [] };
      seed[kind].push(
        ...entries.map(({ name, value }): [string, string] => [
          name,
          secrets.value(value),
        ]),
      );
      this.#seeds.set(origin, seed);
    }
  }

  private listen(page: Page, context: BrowserContext): void {
    const browser = context.browser();
    const detached = (): void => {
      if (this.transport.kind === "browser") {
        this.detachAllTargets();
      } else {
        this.targetDetached("");
      }
    };
    const pageClosed = (): void => {
      if (this.#rootSessionId !== undefined)
        this.targetDetached(this.#rootSessionId);
    };
    page.on("close", pageClosed);
    context.on("close", detached);
    browser?.on("disconnected", detached);
    // In connect mode, discovery is later than the first popup script and
    // cannot establish that root-session instrumentation controlled it.
    // In launch mode, browser-level auto-attach intercepts popups before
    // script execution; discovery cross-checks that none bypassed it.
    const popup = (opened: Page): void => this.recordDiscoveredPopup(opened);
    if (this.ownsContext) context.on("page", popup);
    else page.on("popup", popup);
    this.#removeListeners = () => {
      page.off("close", pageClosed);
      context.off("close", detached);
      browser?.off("disconnected", detached);
      if (this.ownsContext) context.off("page", popup);
      else page.off("popup", popup);
    };
    if (this.transport.kind === "browser") {
      const connection = this.transport.connection;
      this.#unsubscribers.push(
        connection.onEvent(({ sessionId, registered }) => {
          if (isStorageEvent(registered))
            this.event(sessionId ?? "", registered);
        }),
        connection.onDisconnect((error) => {
          if (!this.#closed) this.fail(error);
          this.detachAllTargets();
        }),
        connection.onProtocolFailure((error) => {
          if (!this.#closed) this.fail(error);
        }),
      );
      return;
    }
    const cdp = this.transport.cdp;
    for (const method of STORAGE_EVENT_METHODS)
      this.#unsubscribers.push(
        cdp.on(method, (event) => this.event("", event)),
      );
  }

  /** Record a popup page observed by either storage or event capture through finalization. */
  recordDiscoveredPopup(opened: Page): void {
    if (this.#rootPage !== undefined && opened === this.#rootPage) return;
    if (!this.ownsContext) {
      this.#popupSeedCoverageUnknown = true;
      return;
    }
    if (this.#discoveredPopups.has(opened)) return;
    this.#discoveredPopups.add(opened);
    if (this.#closed) {
      this.#popupSeedCoverageUnknown = true;
      return;
    }
    if (this.#context !== undefined) this.identifyPopup(this.#context, opened);
  }

  private identifyPopup(context: BrowserContext, page: Page): void {
    this.#generation += 1;
    const probe = this.#popupIdentityResources.track(async () => {
      if (this.#closed) {
        this.#popupSeedCoverageUnknown = true;
        return;
      }
      const acquisition = newPlaywrightCdpSession(
        context,
        page,
        "capture_browser_scenario",
      );
      const lease = new AnalysisCleanupLease(async () => {
        let session: PlaywrightCdpSession;
        try {
          session = await acquisition;
        } catch {
          return;
        }
        await session.detach();
      }, ["browser_popup_identity"]);
      const owner = {
        kind: "lease" as const,
        resource: "browser_popup_identity",
        lease,
      };
      this.#popupIdentityResources.retain(owner);
      try {
        const session = await withPlaywrightExecutionBoundary(
          () =>
            withScenarioCommandDeadline(
              () => acquisition,
              this.commandTimeoutMs,
              "command",
              "Target.attachToTarget",
            ),
          undefined,
          this.signal,
        );
        const { targetInfo } = await withPlaywrightExecutionBoundary(
          () =>
            withScenarioCommandDeadline(
              () => session.send("Target.getTargetInfo"),
              this.commandTimeoutMs,
              "command",
              "Target.getTargetInfo",
            ),
          undefined,
          this.signal,
        );
        this.#discoveredPopupTargetIds.add(targetInfo.targetId);
      } catch {
        this.#popupSeedCoverageUnknown = true;
      } finally {
        await withPlaywrightExecutionBoundary(
          () => this.#popupIdentityResources.release(owner),
          STORAGE_CLEANUP_TIMEOUT_MS,
        ).catch(() => undefined);
      }
    });
    this.#popupIdentityProbes.add(probe);
    const settled = () => {
      this.#popupIdentityProbes.delete(probe);
      this.#generation += 1;
    };
    void probe.then(settled, () => {
      this.#popupSeedCoverageUnknown = true;
      settled();
    });
  }

  limitations(): readonly string[] {
    const popupUnknown =
      this.#popupSeedCoverageUnknown ||
      (this.ownsContext &&
        (this.#popupIdentityProbes.size > 0 ||
          [...this.#discoveredPopupTargetIds].some(
            (targetId) => !this.#instrumentedPopupTargetIds.has(targetId),
          )));
    if (!popupUnknown) return [];
    return this.ownsContext
      ? [
          "Declared non-cookie storage seeds were controlled for browser-intercepted pages and frames; initialization before the first script is unknown for at least one discovered popup top-level context.",
        ]
      : [
          "Declared non-cookie storage seeds were controlled for the selected page's instrumented frames; initialization before the first script is unknown for discovered popup top-level contexts in connect mode. Use launch mode when popup pre-script seeding is required.",
        ];
  }

  private createTarget(
    parentId: string | undefined,
    topLevelTargetId: string,
    send: StorageTarget["send"],
  ): StorageTarget {
    return {
      parentId,
      topLevelTargetId,
      send,
      contexts: new Map(),
      mainContexts: new Map(),
      scripts: new Map(),
      ready: Promise.resolve(),
      waitingForDebugger: false,
    };
  }

  private async initializeTarget(target: StorageTarget): Promise<void> {
    if (this.#closed) return;
    await target.send("Page.enable");
    if (this.#closed) return;
    await target.send("Runtime.enable");
    if (this.#closed) return;
    await target.send("Debugger.enable");
    if (this.#closed) return;
    await target.send("Debugger.setBreakpointByUrl", {
      url: this.#sourceUrl,
      lineNumber: 1,
    });
    if (this.#closed) return;
    await target.send("Page.addScriptToEvaluateOnNewDocument", {
      worldName: this.#sourceUrl,
      source: `(() => {\n  void 0;\n})()\n//# sourceURL=${this.#sourceUrl}`,
    });
    if (this.#closed) return;
    await target.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
    });
  }

  private seedScriptSource(): string {
    return `(() => {\n  if (globalThis[${JSON.stringify(this.#seededDocumentKey)}] === document) return;\n  debugger;\n})()\n//# sourceURL=${this.#sourceUrl}`;
  }

  private async initializeFlatTarget(
    target: StorageTarget,
    waitingForDebugger: boolean,
    canAccessOpener: boolean,
    targetId: string,
    sessionId: string,
  ): Promise<void> {
    if (this.#closed) return;
    if (!waitingForDebugger || !canAccessOpener) {
      // Non-opener targets block renderer startup until runIfWaitingForDebugger,
      // so pipeline setup and resume together; navigation runs our new-document script.
      await Promise.all([
        target.send("Page.enable"),
        target.send("Runtime.enable"),
        target.send("Debugger.enable"),
        target.send("Page.addScriptToEvaluateOnNewDocument", {
          worldName: this.#sourceUrl,
          source: this.seedScriptSource(),
        }),
        target.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "iframe", exclude: false }, { exclude: true }],
        }),
        ...(waitingForDebugger
          ? [target.send("Runtime.runIfWaitingForDebugger")]
          : []),
      ]);
      return;
    }

    // Opener-accessible popups share Chromium's renderer debugger latch across
    // CDP clients. Seed their initial document in an isolated world while the
    // startup proxy holds Playwright's resume, then install the document-guarded
    // new-document script for subsequent navigations before resuming startup.
    await Promise.all([
      target.send("Page.enable"),
      target.send("Runtime.enable"),
      target.send("Debugger.enable"),
      target.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "iframe", exclude: false }, { exclude: true }],
      }),
    ]);

    let primaryFailure: unknown;
    let hasPrimaryFailure = false;
    try {
      if (!this.#closed) {
        await this.seedInitialOpenerContexts(target, sessionId);
        if (!this.#closed) {
          await target.send("Page.addScriptToEvaluateOnNewDocument", {
            worldName: this.#sourceUrl,
            source: this.seedScriptSource(),
          });
        }
      }
    } catch (cause: unknown) {
      primaryFailure = cause;
      hasPrimaryFailure = true;
    }

    this.coordinator?.releaseTarget(targetId);
    let resumeFailure: unknown;
    try {
      await withPlaywrightExecutionBoundary(
        () =>
          target.send(
            "Runtime.runIfWaitingForDebugger",
            undefined,
            STORAGE_CLEANUP_TIMEOUT_MS,
          ),
        STORAGE_CLEANUP_TIMEOUT_MS,
      );
    } catch (cause: unknown) {
      resumeFailure = cause;
    }
    if (hasPrimaryFailure && resumeFailure !== undefined)
      throw new AggregateError(
        [primaryFailure, resumeFailure],
        "Storage initialization and target resume both failed",
        { cause: primaryFailure },
      );
    if (this.signal?.aborted === true && resumeFailure === undefined) return;
    if (hasPrimaryFailure) throw primaryFailure;
    if (resumeFailure !== undefined) throw resumeFailure;
  }

  private seedInitialOpenerContexts(
    target: StorageTarget,
    sessionId: string,
  ): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#generation += 1;
    const step = this.#work.then(async () => {
      if (this.#closed) return;
      const fromEvents = [...target.mainContexts.values()]
        .filter(
          (context): context is StorageContext & { readonly frameId: string } =>
            context.frameId !== undefined,
        )
        .map((context) => ({
          frameId: context.frameId,
          origin: context.origin,
        }));
      const frames =
        fromEvents.length > 0
          ? fromEvents
          : (await this.sendObserved(target, "Page.getFrameTree")).frames
              .filter(
                (
                  frame,
                ): frame is typeof frame & {
                  readonly facts: { readonly frameId: string };
                } => frame.facts.frameId !== null,
              )
              .map((frame) => ({
                frameId: frame.facts.frameId,
                origin: frame.securityOrigin ?? "",
              }));
      for (const frame of frames) {
        if (this.#closed) return;
        let executionContextId: number | undefined;
        try {
          const world = await this.sendObserved(
            target,
            "Page.createIsolatedWorld",
            { frameId: frame.frameId, worldName: this.#sourceUrl },
          );
          executionContextId = world.executionContextId;
          await this.sendObserved(target, "Runtime.evaluate", {
            contextId: executionContextId,
            expression: `globalThis[${JSON.stringify(this.#seededDocumentKey)}] = document;`,
            returnByValue: true,
          });
          const isolatedContext: StorageContext = {
            id: executionContextId,
            origin: frame.origin,
            name: this.#sourceUrl,
            frameId: frame.frameId,
          };
          await this.seedContext(target, isolatedContext, (expression) =>
            this.sendObserved(target, "Runtime.evaluate", {
              contextId: executionContextId!,
              expression,
              returnByValue: true,
            }),
          );
        } catch (cause: unknown) {
          throw withStorageFailureContext(cause, {
            stage: "initial_opener_seed",
            session_id: sessionId,
            execution_context_id: executionContextId ?? null,
            frame_id: frame.frameId,
          });
        }
      }
    });
    this.#work = step.catch(() => undefined);
    return step;
  }

  private sendObserved<M extends CdpCommand>(
    target: StorageTarget,
    method: M,
    params?: CdpCommandParams<M>,
  ): Promise<CdpCommandResult<M>> {
    return withPlaywrightExecutionBoundary(
      () => target.send(method, params),
      undefined,
      this.signal,
    );
  }

  private event(sessionId: string, event: StorageEvent): void {
    if (this.#closed) return;
    if (this.transport.kind === "browser" && sessionId === "") {
      try {
        if (event.method === "Target.attachedToTarget") {
          this.#generation += 1;
          this.attachFlatTarget("", {
            sessionId: required(event.payload.sessionId, event.method),
            targetId: required(event.payload.targetId, event.method),
            targetType: required(event.payload.targetType, event.method),
            waitingForDebugger: event.payload.waitingForDebugger === true,
            browserContextId: event.payload.browserContextId,
            canAccessOpener: event.payload.canAccessOpener === true,
          });
        } else if (event.method === "Target.detachedFromTarget") {
          this.#generation += 1;
          this.targetDetached(required(event.payload.sessionId, event.method));
        }
      } catch (cause: unknown) {
        this.fail(cause);
      }
      return;
    }
    const target = this.#targets.get(sessionId);
    if (target === undefined) return;
    try {
      switch (event.method) {
        case "Runtime.executionContextCreated": {
          const context = storageContext(event.payload.facts);
          if (context.name === this.#sourceUrl)
            target.contexts.set(context.id, context);
          else if (context.name === "")
            target.mainContexts.set(context.id, context);
          break;
        }
        case "Runtime.executionContextDestroyed": {
          const destroyedId = required(event.payload.id, event.method);
          target.contexts.delete(destroyedId);
          target.mainContexts.delete(destroyedId);
          break;
        }
        case "Runtime.executionContextsCleared":
          target.contexts.clear();
          target.mainContexts.clear();
          target.scripts.clear();
          break;
        case "Debugger.scriptParsed": {
          const { facts } = event.payload;
          const scriptId = required(facts.scriptId, event.method);
          const url = required(facts.url, event.method);
          const contextId = required(facts.contextId, event.method);
          if (url === this.#sourceUrl) target.scripts.set(scriptId, contextId);
          break;
        }
        case "Debugger.paused": {
          if (!event.payload.success) throw event.payload.error;
          const pause = event.payload.data;
          const frame = pause.callFrames[0];
          // CDP resume is target-wide, so identify our private seed frame before
          // doing any work that will resume the paused target.
          if (
            frame === undefined ||
            !target.scripts.has(frame.location.scriptId)
          )
            return;
          this.#generation += 1;
          this.#work = this.#work
            .then(() => this.seed(target, pause, sessionId))
            .catch((cause: unknown) => {
              const isRoot = sessionId === this.#rootSessionId;
              if (
                isRoot ||
                (this.#targets.get(sessionId) === target &&
                  !isCdpSessionGoneRejection(cause))
              )
                this.fail(cause);
            });
          break;
        }
        case "Target.attachedToTarget":
          this.#generation += 1;
          if (this.transport.kind === "browser") {
            this.attachFlatTarget(sessionId, {
              sessionId: required(event.payload.sessionId, event.method),
              targetId: required(event.payload.targetId, event.method),
              targetType: required(event.payload.targetType, event.method),
              waitingForDebugger: event.payload.waitingForDebugger === true,
              browserContextId: event.payload.browserContextId,
              canAccessOpener: event.payload.canAccessOpener === true,
            });
          } else {
            this.attach(sessionId, {
              sessionId: required(event.payload.sessionId, event.method),
              targetId: required(event.payload.targetId, event.method),
              targetType: required(event.payload.targetType, event.method),
            });
          }
          break;
        case "Target.detachedFromTarget":
          this.#generation += 1;
          this.targetDetached(required(event.payload.sessionId, event.method));
          break;
        case "Target.receivedMessageFromTarget":
          this.nestedMessage(
            required(event.payload.sessionId, event.method),
            required(event.payload.message, event.method),
          );
          break;
      }
    } catch (cause: unknown) {
      this.fail(cause);
    }
  }

  private nestedMessage(sessionId: string, message: string): void {
    const reply = nestedProtocolMessage.parse(JSON.parse(message));
    if (reply.id !== undefined) {
      const waiter = this.#replies.get(reply.id);
      if (waiter?.sessionId !== sessionId) return;
      this.#replies.delete(reply.id);
      if (reply.error !== undefined)
        waiter.reject(new Error(reply.error.message));
      else waiter.resolve(reply.result);
      return;
    }
    if (reply.method === undefined) return;
    // A child session's events are admitted by the same registered schemas.
    const registered = registeredCdpEvent(reply.method, reply.params);
    if (isStorageEvent(registered)) this.event(sessionId, registered);
  }

  private fail(cause: unknown): void {
    this.#generation += 1;
    this.coordinator?.releaseAll();
    // A child command deadline or transport error is already the caller-facing
    // failure. Storing it keeps the reason, deadline, and recovery advice.
    this.#failure ??=
      cause instanceof BrowserObservationError
        ? cause
        : new BrowserObservationError(
            "capture_browser_scenario",
            "protocol_error",
            { cause },
          );
  }

  private async seedPausedFrame(
    target: StorageTarget,
    frame: PausedCallFrames["callFrames"][number],
    sessionId: string,
  ): Promise<void> {
    const contextId = target.scripts.get(frame.location.scriptId);
    const context =
      contextId === undefined ? undefined : target.contexts.get(contextId);
    try {
      await this.seedContext(target, context, (expression) =>
        this.sendObserved(target, "Debugger.evaluateOnCallFrame", {
          callFrameId: frame.callFrameId,
          expression,
          returnByValue: true,
        }),
      );
    } catch (cause: unknown) {
      throw withStorageFailureContext(cause, {
        stage: "private_seed",
        session_id: sessionId,
        script_id: frame.location.scriptId,
        execution_context_id: contextId ?? null,
        frame_id: context?.frameId ?? null,
        script_known: contextId !== undefined,
        context_known: context !== undefined,
      });
    }
  }

  private async seedContext(
    target: StorageTarget,
    context: StorageContext | undefined,
    evaluate: (
      expression: string,
    ) => Promise<{ readonly exceptionDetails?: unknown }>,
  ): Promise<void> {
    if (this.#closed) return;
    const frameId = context?.frameId;
    if (context === undefined || frameId === undefined)
      throw new Error(
        "The private storage seed frame has no execution context or frame identity.",
      );
    // Some Chrome builds leave an isolated world's origin empty. The frame's
    // security origin is authoritative; neither its URL nor its opaque storage
    // key establishes the document principal (for example, inherited origins).
    const origin =
      context.origin === ""
        ? await this.frameOrigin(target, frameId)
        : context.origin;
    const seed = this.#seeds.get(origin);
    if (seed === undefined) return;

    const { storageKey } = await this.sendObserved(
      target,
      "Storage.getStorageKey",
      { frameId },
    );
    const sessionKey = JSON.stringify([target.topLevelTargetId, storageKey]);
    const local =
      this.#initializedLocal.has(storageKey) || seed.local.length === 0
        ? []
        : seed.local;
    const session =
      this.#initializedSession.has(sessionKey) || seed.session.length === 0
        ? []
        : seed.session;
    if (local.length === 0 && session.length === 0) return;

    const payload = JSON.stringify({ local, session }).replaceAll(
      "<",
      "\\u003c",
    );
    const response = await evaluate(
      `(() => { const seed = ${payload}; for (const [name, value] of seed.local) localStorage.setItem(name, value); for (const [name, value] of seed.session) sessionStorage.setItem(name, value); })()`,
    );
    if (response.exceptionDetails !== undefined)
      throw new BrowserObservationError(
        "capture_browser_scenario",
        "protocol_error",
        { detail: "The browser denied initial storage initialization." },
      );
    if (local.length > 0) this.#initializedLocal.add(storageKey);
    if (session.length > 0) this.#initializedSession.add(sessionKey);
  }

  private async frameOrigin(
    target: StorageTarget,
    frameId: string,
  ): Promise<string> {
    const tree = await this.sendObserved(target, "Page.getFrameTree");
    const origin = tree.frames.find(
      (frame) => frame.facts.frameId === frameId,
    )?.securityOrigin;
    if (origin !== undefined && origin !== "") return origin;
    throw new Error(
      "The browser did not establish the private storage seed frame's security origin.",
    );
  }

  private async seed(
    target: StorageTarget,
    pause: PausedCallFrames,
    sessionId: string,
  ): Promise<void> {
    const frame = pause.callFrames[0];
    if (frame === undefined) return;

    let primaryFailure: unknown;
    let hasPrimaryFailure = false;
    try {
      await this.seedPausedFrame(target, frame, sessionId);
    } catch (cause: unknown) {
      primaryFailure = cause;
      hasPrimaryFailure = true;
    }
    let resumeFailure: unknown;
    try {
      await withPlaywrightExecutionBoundary(
        () =>
          target.send("Debugger.resume", undefined, STORAGE_CLEANUP_TIMEOUT_MS),
        STORAGE_CLEANUP_TIMEOUT_MS,
      );
    } catch (cause: unknown) {
      resumeFailure = cause;
    }
    if (hasPrimaryFailure && resumeFailure !== undefined)
      throw new AggregateError(
        [primaryFailure, resumeFailure],
        "Storage initialization and debugger resume both failed",
        { cause: primaryFailure },
      );
    if (this.signal?.aborted === true && resumeFailure === undefined) return;
    if (hasPrimaryFailure) throw primaryFailure;
    if (resumeFailure !== undefined) throw resumeFailure;
  }

  private attachFlatTarget(
    parentId: string,
    event: {
      readonly sessionId: string;
      readonly targetId: string;
      readonly targetType: string;
      readonly waitingForDebugger: boolean;
      readonly browserContextId: string | undefined;
      readonly canAccessOpener: boolean;
    },
  ): void {
    if (this.transport.kind !== "browser") return;
    const connection = this.transport.connection;
    const parent = parentId === "" ? undefined : this.#targets.get(parentId);
    if (parentId !== "" && parent === undefined) return;
    const { sessionId, waitingForDebugger, canAccessOpener } = event;

    const { topLevelTargetId, shouldInstrument, coversPopup } =
      this.classifyFlatTarget(parentId, parent, event);

    const target = this.createTarget(
      parentId === "" ? undefined : parentId,
      topLevelTargetId,
      (method, params, timeoutMs = this.commandTimeoutMs) =>
        withScenarioCommandDeadline(
          () => connection.send(method, params, sessionId),
          timeoutMs,
          "command",
          method,
        ).catch((cause: unknown) => {
          throw withStorageFailureContext(cause, {
            stage: "target_command",
            method,
            session_id: sessionId,
            target_id: event.targetId,
          });
        }),
    );
    target.waitingForDebugger = waitingForDebugger;
    this.#targets.set(sessionId, target);
    target.ready = (async () => {
      try {
        if (!this.#closed && shouldInstrument) {
          await this.initializeFlatTarget(
            target,
            waitingForDebugger,
            canAccessOpener,
            event.targetId,
            sessionId,
          );
          target.waitingForDebugger = false;
          // Only a popup instrumented before resume, while storage is still
          // open, covers its target; attachment alone does not.
          if (coversPopup && !this.#closed && this.signal?.aborted !== true)
            this.#instrumentedPopupTargetIds.add(event.targetId);
        } else if (waitingForDebugger) {
          if (canAccessOpener) this.coordinator?.releaseTarget(event.targetId);
          await withPlaywrightExecutionBoundary(
            () =>
              target.send(
                "Runtime.runIfWaitingForDebugger",
                undefined,
                STORAGE_CLEANUP_TIMEOUT_MS,
              ),
            STORAGE_CLEANUP_TIMEOUT_MS,
          );
          target.waitingForDebugger = false;
        }
      } catch (cause: unknown) {
        if (
          this.signal?.aborted !== true &&
          !this.#closed &&
          (sessionId === this.#rootSessionId ||
            (this.#targets.get(sessionId) === target &&
              !isCdpSessionGoneRejection(cause)))
        )
          this.fail(cause);
      } finally {
        if (canAccessOpener) this.coordinator?.releaseTarget(event.targetId);
      }
    })();
  }

  private classifyFlatTarget(
    parentId: string,
    parent: StorageTarget | undefined,
    event: {
      readonly sessionId: string;
      readonly targetId: string;
      readonly targetType: string;
      readonly waitingForDebugger: boolean;
      readonly browserContextId: string | undefined;
    },
  ): {
    readonly topLevelTargetId: string;
    readonly shouldInstrument: boolean;
    readonly coversPopup: boolean;
  } {
    const {
      sessionId,
      targetId,
      targetType,
      waitingForDebugger,
      browserContextId,
    } = event;
    if (parentId !== "" && parent !== undefined) {
      return {
        topLevelTargetId:
          targetType === "iframe" ? parent.topLevelTargetId : targetId,
        shouldInstrument: targetType === "iframe" || targetType === "page",
        coversPopup: false,
      };
    }
    if (targetType !== "page") {
      return {
        topLevelTargetId: targetId,
        shouldInstrument: false,
        coversPopup: false,
      };
    }
    if (this.#rootSessionId === undefined) {
      this.#rootSessionId = sessionId;
      this.#rootTargetId = targetId;
      this.#rootBrowserContextId = browserContextId;
      return {
        topLevelTargetId: targetId,
        shouldInstrument: true,
        coversPopup: false,
      };
    }
    const sameContext =
      this.#rootBrowserContextId === undefined ||
      browserContextId === undefined ||
      browserContextId === this.#rootBrowserContextId;
    if (!sameContext) {
      return {
        topLevelTargetId: targetId,
        shouldInstrument: false,
        coversPopup: false,
      };
    }
    const popup = targetId !== this.#rootTargetId;
    if (popup && !waitingForDebugger) this.#popupSeedCoverageUnknown = true;
    return {
      topLevelTargetId: targetId,
      shouldInstrument: true,
      coversPopup: popup && waitingForDebugger,
    };
  }

  private attach(
    parentId: string,
    event: {
      readonly sessionId: string;
      readonly targetId: string;
      readonly targetType: string;
    },
  ): void {
    const parent = this.#targets.get(parentId);
    if (parent === undefined) return;
    const { sessionId, targetType } = event;
    const target = this.createTarget(
      parentId,
      targetType === "iframe" ? parent.topLevelTargetId : event.targetId,
      async (method, params, timeoutMs = this.commandTimeoutMs) => {
        const id = ++this.#sequence;
        let rejectReply: ((error: Error) => void) | undefined;
        const reply = new Promise<unknown>((resolve, reject) => {
          rejectReply = reject;
          this.#replies.set(id, { sessionId, resolve, reject });
        });
        try {
          const sent = parent.send(
            "Target.sendMessageToTarget",
            {
              sessionId,
              message: JSON.stringify({ id, method, params: params ?? {} }),
            },
            timeoutMs,
          );
          // Delivery through the root session and the nested reply share one deadline.
          const [, result] = await withScenarioCommandDeadline(
            () => Promise.all([sent, reply]),
            timeoutMs,
            "command",
            method,
          );
          return admitCdpReply(method, result, "capture_browser_scenario");
        } catch (cause: unknown) {
          rejectReply?.(
            cause instanceof Error
              ? cause
              : new BrowserObservationError(
                  "capture_browser_scenario",
                  "protocol_error",
                  { cause },
                ),
          );
          throw cause;
        } finally {
          this.#replies.delete(id);
        }
      },
    );
    target.waitingForDebugger = true;
    this.#targets.set(sessionId, target);
    target.ready = (async () => {
      try {
        if (!this.#closed && (targetType === "iframe" || targetType === "page"))
          await this.initializeTarget(target);
      } catch (cause: unknown) {
        if (
          this.signal?.aborted !== true &&
          !this.#closed &&
          this.#targets.get(sessionId) === target
        )
          this.fail(cause);
      }
      if (this.#targets.get(sessionId) !== target) return;
      try {
        await withPlaywrightExecutionBoundary(
          () =>
            target.send(
              "Runtime.runIfWaitingForDebugger",
              undefined,
              STORAGE_CLEANUP_TIMEOUT_MS,
            ),
          STORAGE_CLEANUP_TIMEOUT_MS,
        );
        target.waitingForDebugger = false;
      } catch (cause: unknown) {
        if (
          this.signal?.aborted !== true &&
          !this.#closed &&
          this.#targets.get(sessionId) === target
        )
          this.fail(cause);
      }
    })();
  }

  private detachAllTargets(): void {
    for (const id of this.#targets.keys()) this.targetDetached(id);
  }

  private targetDetached(sessionId: string): void {
    for (const [id, target] of this.#targets)
      if (target.parentId === sessionId) this.targetDetached(id);
    this.#targets.delete(sessionId);
    for (const [id, reply] of this.#replies)
      if (reply.sessionId === sessionId) {
        this.#replies.delete(id);
        reply.reject(
          new BrowserObservationError(
            "capture_browser_scenario",
            "disconnected",
          ),
        );
      }
    this.#generation += 1;
  }

  async settle(): Promise<void> {
    for (;;) {
      const generation = this.#generation;
      const work = this.#work;
      const targets = [...this.#targets.entries()];
      await withPlaywrightExecutionBoundary(
        () => Promise.all(targets.map(([, target]) => target.ready)),
        undefined,
        this.signal,
      );
      await withPlaywrightExecutionBoundary(
        () => Promise.all([...this.#popupIdentityProbes]),
        undefined,
        this.signal,
      );
      await withPlaywrightExecutionBoundary(() => work, undefined, this.signal);
      await Promise.resolve();
      if (this.#failure !== undefined) throw this.#failure;
      if (
        generation === this.#generation &&
        work === this.#work &&
        targets.every(([id, target]) => this.#targets.get(id) === target)
      )
        return;
    }
  }

  close(stopLoading = false): Promise<PlaywrightScenarioStorageCleanup> {
    if (this.#cleanupCompleted)
      return Promise.resolve({ loadingStopped: this.#loadingStopped });
    if (this.#closePromise !== undefined) return this.#closePromise;
    const closing = this.closeResources(stopLoading).catch((cause: unknown) => {
      throw new BrowserObservationError(
        "capture_browser_scenario",
        "cleanup_failed",
        {
          cause,
          cleanup: {
            reason: errorMessage(cause),
            resources: [
              "browser_transport",
              "browser_storage_bootstrap",
              ...this.#popupIdentityResources.cleanupResources,
            ],
          },
        },
      );
    });
    this.#closePromise = closing;
    void closing.catch(() => {
      if (this.#closePromise === closing) this.#closePromise = undefined;
    });
    return closing;
  }

  private async closeResources(
    stopLoading: boolean,
  ): Promise<PlaywrightScenarioStorageCleanup> {
    this.#closed = true;
    this.coordinator?.releaseAll();
    if (this.transport.kind === "browser")
      this.transport.connection.beginCleanupGrace(STORAGE_CLEANUP_TIMEOUT_MS);
    let stopLoadingFailure: { readonly cause: unknown } | undefined;
    if (stopLoading && !this.#loadingStopped) {
      try {
        const root =
          this.#rootSessionId === undefined
            ? undefined
            : this.#targets.get(this.#rootSessionId);
        if (root !== undefined) {
          await withPlaywrightExecutionBoundary(
            () =>
              root.send(
                "Page.stopLoading",
                undefined,
                STORAGE_CLEANUP_TIMEOUT_MS,
              ),
            STORAGE_CLEANUP_TIMEOUT_MS,
          );
          this.#loadingStopped = true;
        }
      } catch (cause: unknown) {
        stopLoadingFailure = { cause };
      }
    }

    const work = this.#work;
    const rootInitialization = this.#rootInitialization;
    const targets = [...this.#targets.values()];
    try {
      await withPlaywrightExecutionBoundary(
        () =>
          Promise.all([
            work.catch(() => undefined),
            ...(rootInitialization === undefined
              ? []
              : [rootInitialization.catch(() => undefined)]),
            ...targets.map((target) => target.ready.catch(() => undefined)),
          ]),
        STORAGE_CLEANUP_TIMEOUT_MS,
      );
    } catch {
      // Detaching the owning CDP session below is the terminal release for
      // scripts, breakpoints, debugger state, and attached child sessions.
    }

    let detach = this.#detachPromise;
    if (detach === undefined) {
      const transport = this.transport;
      detach = Promise.resolve().then(() =>
        transport.kind === "browser"
          ? transport.connection.close()
          : transport.cdp.detach(),
      );
      this.#detachPromise = detach;
      void detach.catch(() => {
        if (this.#detachPromise === detach) this.#detachPromise = undefined;
      });
    }
    const releases = await Promise.allSettled([
      withPlaywrightExecutionBoundary(() => detach, STORAGE_CLEANUP_TIMEOUT_MS),
      withPlaywrightExecutionBoundary(
        () => this.#popupIdentityResources.close(),
        STORAGE_CLEANUP_TIMEOUT_MS,
      ),
    ]);
    const failures = releases.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Storage transport and popup identity cleanup failed",
      );

    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    this.#removeListeners();
    for (const reply of this.#replies.values())
      reply.reject(
        new BrowserObservationError("capture_browser_scenario", "disconnected"),
      );
    this.#targets.clear();
    this.#replies.clear();
    this.#cleanupCompleted = true;
    if (stopLoadingFailure !== undefined) throw stopLoadingFailure.cause;
    return { loadingStopped: this.#loadingStopped };
  }
}

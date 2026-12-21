import { randomUUID } from "node:crypto";

import type { Frame, Page } from "playwright-core";

import {
  CDP_CLEANUP_GRACE_MS,
  CDP_DISCOVERY_RESPONSE_TIMEOUT_MS,
  selectedCdpCommandTimeoutMs,
} from "../domain/browserDeadline.js";
import {
  AnalysisTimeoutError,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import type { BrowserObservationEndpoint } from "../domain/browserObservation.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { isCdpSessionGoneRejection } from "./CdpCommandRejection.js";
import { CdpTargetSessionOwner } from "./CdpTargetSessionOwner.js";
import { probeCdpServiceWorkerRegistrations } from "./CdpServiceWorkerRegistrationProbe.js";
import {
  withCdpDiscoveryDeadline,
  type CdpEndpointTarget,
} from "./CdpEndpoint.js";
import { selectCdpDiscoveryTarget } from "./CdpDiscoveryTargets.js";
import {
  attachCdpTargetSession,
  failCdpOpenAfterCleanup,
  openCdpEndpoint,
  type CdpTargetSession,
} from "./CdpTargetSession.js";
import { withPlaywrightExecutionBoundary } from "./PlaywrightExecutionBoundary.js";
import type {
  CdpCommand,
  CdpCommandParams,
  CdpCommandResult,
} from "./protocol/CdpCommands.js";

const OPERATION = "capture_browser_scenario" as const;
const POLICY_CLEANUP_CONFIRMATION_TIMEOUT_MS = CDP_CLEANUP_GRACE_MS;
export const SERVICE_WORKER_POLICY_CHECK_TIMEOUT_MS =
  CDP_DISCOVERY_RESPONSE_TIMEOUT_MS;

const serviceWorkerPolicyCheckTimeout = (): AnalysisTimeoutError => {
  const timeoutMs = SERVICE_WORKER_POLICY_CHECK_TIMEOUT_MS;
  return new AnalysisTimeoutError(OPERATION, timeoutMs, {
    userMessage: `Blocked service-worker policy check exceeded its ${String(timeoutMs)} ms deadline before CDP discovery. command_timeout_ms does not apply to this check.`,
    remediationAction: `The ${String(timeoutMs)} ms blocked service-worker policy check stays fixed. This release has no runtime override. command_timeout_ms does not raise it.`,
  });
};

const unverifiedStoragePartition = (): BrowserObservationError =>
  new BrowserObservationError(OPERATION, "service_worker_state_unknown", {
    diagnostics: { frame_state: "no_same_partition_container" },
    remediationAction:
      "Set environment.service_workers to allow if you intend to capture with service workers enabled.",
  });

type PolicyTarget = {
  readonly id: string;
  readonly detached: Promise<void>;
  readonly markDetached: () => void;
  ready: Promise<void>;
  identifier?: string;
};

export class PlaywrightScenarioServiceWorkers {
  readonly #transportOwner = new CdpTargetSessionOwner();
  private readonly marker = JSON.stringify(
    `rea-service-workers-${randomUUID()}`,
  );
  private readonly restoreKey = JSON.stringify(`rea-restore-${randomUUID()}`);
  private readonly secret = JSON.stringify(randomUUID());
  #initialization: Promise<void> | undefined;
  #restoration: Promise<void> | undefined;
  #session: CdpTargetSession | undefined;
  #targets = new Map<string, PolicyTarget>();
  #policyStarted = false;
  #closed = false;
  #released = false;
  #detached = false;
  #loadingStopped = false;
  #stopRequested = false;
  #stopPromise: Promise<void> | undefined;
  #removeListener: (() => void) | undefined;
  #removeProtocolFailure: (() => void) | undefined;
  #removeDisconnect: (() => void) | undefined;
  #failure: BrowserObservationError | undefined;
  #setup = new AbortController();

  constructor(
    private readonly page: Pick<Page, "frames" | "isClosed" | "mainFrame">,
    private readonly endpoint: BrowserObservationEndpoint,
    private readonly targetId: string,
    private readonly commandTimeoutMs: number = selectedCdpCommandTimeoutMs(
      undefined,
    ),
  ) {}

  initialize(): Promise<void> {
    return (this.#initialization ??= this.install());
  }

  private async install(): Promise<void> {
    const needsPartitionProof = await withPlaywrightExecutionBoundary(
      () => this.readFrameChecks(false),
      SERVICE_WORKER_POLICY_CHECK_TIMEOUT_MS,
      this.#setup.signal,
      serviceWorkerPolicyCheckTimeout,
    );
    const opened = await withCdpDiscoveryDeadline(
      OPERATION,
      this.#setup.signal,
      (signal) =>
        openCdpEndpoint(this.endpoint, OPERATION, {
          signal,
          owner: this.#transportOwner,
          commandTimeoutMs: this.commandTimeoutMs,
        }),
    );
    let target: CdpEndpointTarget;
    try {
      const selected = selectCdpDiscoveryTarget(
        opened.discovery.targets,
        this.targetId,
        OPERATION,
        opened.discovery.ambiguousTargetIds,
      );
      if (selected === undefined)
        throw new BrowserObservationError(OPERATION, "target_not_found");
      target = selected;
    } catch (cause: unknown) {
      if (opened.connection !== undefined)
        return await failCdpOpenAfterCleanup(
          opened.connection,
          cause,
          OPERATION,
          this.#transportOwner,
        );
      throw cause;
    }
    const transport =
      opened.connection ??
      (await this.#transportOwner.connect(
        opened.discovery.webSocket.url,
        OPERATION,
        { signal: this.#setup.signal },
        target.id,
        { commandTimeoutMs: this.commandTimeoutMs },
      ));
    if (this.#closed)
      transport.beginCleanupGrace(POLICY_CLEANUP_CONFIRMATION_TIMEOUT_MS);
    try {
      this.#session = await attachCdpTargetSession(
        transport,
        target,
        OPERATION,
        this.#setup.signal,
        this.#transportOwner,
      );
    } catch (cause: unknown) {
      return await failCdpOpenAfterCleanup(
        transport,
        cause,
        OPERATION,
        this.#transportOwner,
      );
    }
    const connection = this.#session.connection;
    this.#removeProtocolFailure = connection.onProtocolFailure((error) => {
      this.#failure ??= error;
    });
    this.#removeDisconnect = connection.onDisconnect((error) => {
      if (!this.#closed) this.#failure ??= error;
    });
    this.#removeListener = connection.onEvent((event) => {
      const registered = event.registered;
      if (
        registered?.method === "Target.attachedToTarget" &&
        this.#targets.has(event.sessionId ?? "")
      ) {
        const { sessionId, targetType } = registered.payload;
        if (sessionId === undefined || targetType === undefined)
          throw new BrowserObservationError(OPERATION, "protocol_error");
        if (targetType === "iframe") this.addTarget(sessionId);
      } else if (registered?.method === "Target.detachedFromTarget") {
        const id = registered.payload.sessionId;
        if (id === undefined)
          throw new BrowserObservationError(OPERATION, "protocol_error");
        this.#targets.get(id)?.markDetached();
        this.#targets.delete(id);
        if (id === this.#session?.sessionId) {
          this.#detached = true;
          if (!this.#closed)
            this.#failure ??= new BrowserObservationError(
              OPERATION,
              "target_session_detached",
            );
        }
      }
    });
    const id = this.#session.sessionId;
    if (id === undefined)
      throw new BrowserObservationError(OPERATION, "protocol_error");
    if (needsPartitionProof)
      await withPlaywrightExecutionBoundary(
        () => this.assertStoragePartitions(false),
        SERVICE_WORKER_POLICY_CHECK_TIMEOUT_MS,
        this.#setup.signal,
      );
    this.#policyStarted = true;
    this.addTarget(id);
    await this.settle();
    await withPlaywrightExecutionBoundary(
      () => this.assertBlocked(),
      undefined,
      this.#setup.signal,
    );
  }

  private addTarget(id: string): void {
    this.#targets.get(id)?.markDetached();
    let markDetached: () => void = () => undefined;
    const detached = new Promise<void>((resolve) => {
      markDetached = resolve;
    });
    const target: PolicyTarget = {
      id,
      detached,
      markDetached,
      ready: Promise.resolve(),
    };
    this.#targets.set(id, target);
    const ready = this.initializeTarget(target);
    target.ready = ready;
    void ready.catch(() => undefined);
  }

  private async initializeTarget(target: PolicyTarget): Promise<void> {
    try {
      if (this.#closed) return;
      await this.send(target.id, "Page.enable");
      if (this.#closed) return;
      const added = await this.send(
        target.id,
        "Page.addScriptToEvaluateOnNewDocument",
        {
          runImmediately: true,
          source: `(() => {
          if (!("serviceWorker" in navigator)) return;
          const prototype = ServiceWorkerContainer.prototype;
          const descriptor = Object.getOwnPropertyDescriptor(prototype, "register");
          if (typeof descriptor?.value === "function" && Object.hasOwn(descriptor.value, Symbol.for(${this.marker}))) return;
          const register = () => Promise.reject(new Error("service workers are blocked by scenario policy"));
          Object.defineProperty(register, Symbol.for(${this.marker}), { value: true });
          const secret = ${this.secret};
          Object.defineProperty(globalThis, ${this.restoreKey}, { configurable: true, value: (provided) => {
            if (provided !== secret) return false;
            if (Object.getOwnPropertyDescriptor(prototype, "register")?.value === register) {
              if (descriptor === undefined) delete prototype.register;
              else Object.defineProperty(prototype, "register", descriptor);
            }
            delete globalThis[${this.restoreKey}];
            return true;
          }});
          Object.defineProperty(prototype, "register", { ...descriptor, configurable: true, value: register });
        })()`,
        },
      );
      target.identifier = added.identifier;
      if (!this.#closed)
        await this.send(target.id, "Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "iframe", exclude: false }, { exclude: true }],
        });
    } finally {
      if (
        this.#targets.has(target.id) &&
        target.id !== this.#session?.sessionId
      )
        await this.send(target.id, "Runtime.runIfWaitingForDebugger");
    }
  }

  private async send<M extends CdpCommand>(
    id: string,
    method: M,
    params: CdpCommandParams<M> = {} as CdpCommandParams<M>,
    signal?: AbortSignal,
  ): Promise<CdpCommandResult<M>> {
    const session = this.#session;
    if (session === undefined)
      throw new BrowserObservationError(OPERATION, "disconnected");
    try {
      return await (signal === undefined
        ? session.connection.send(method, params, id)
        : session.connection.send(method, params, id, signal));
    } catch (cause: unknown) {
      if (id === session.sessionId && isCdpSessionGoneRejection(cause))
        this.#detached = true;
      throw cause;
    }
  }

  private async settle(): Promise<void> {
    for (;;) {
      const targets = [...this.#targets.values()];
      await Promise.all(targets.map((target) => this.settleTarget(target)));
      if (
        targets.length === this.#targets.size &&
        targets.every((target) => this.#targets.get(target.id) === target)
      )
        return;
    }
  }

  private async settleTarget(target: PolicyTarget): Promise<void> {
    try {
      await Promise.race([target.ready, target.detached]);
    } catch (cause: unknown) {
      if (this.#targets.get(target.id) === target) throw cause;
    }
  }

  private async settleTargetForRestore(target: PolicyTarget): Promise<void> {
    try {
      await Promise.race([target.ready, target.detached]);
    } catch {}
  }

  private restorationScript(): string {
    return `(() => {
      const restore = globalThis[${this.restoreKey}];
      if (typeof restore === "function" && restore(${this.secret}) === true) return null;
      const register = globalThis.ServiceWorkerContainer?.prototype.register;
      return typeof register === "function" && Object.hasOwn(register, Symbol.for(${this.marker}))
        ? "policy_owned"
        : null;
    })()`;
  }

  private async restoreMainFrame(id: string): Promise<void> {
    const { result } = await this.send(id, "Runtime.evaluate", {
      expression: this.restorationScript(),
      returnByValue: true,
    });
    if (result.value === "policy_owned")
      throw new Error(
        "service-worker policy restoration could not be confirmed",
      );
    if (result.value !== null)
      throw new BrowserObservationError(OPERATION, "protocol_error");
  }

  private async restorePlaywrightFrame(frame: Frame): Promise<void> {
    try {
      const failure = await frame.evaluate(this.restorationScript());
      if (failure === "policy_owned")
        throw new Error(
          "service-worker policy restoration could not be confirmed",
        );
      if (failure !== null)
        throw new BrowserObservationError(OPERATION, "protocol_error");
    } catch (cause: unknown) {
      if (!this.page.isClosed() && !frame.isDetached()) throw cause;
    }
  }

  private async stopMainFrame(frame: Frame): Promise<void> {
    try {
      await frame.evaluate("globalThis.stop()");
    } catch (cause: unknown) {
      if (!this.page.isClosed()) throw cause;
    }
  }

  assertConnected(): void {
    if (this.#failure !== undefined) throw this.#failure;
  }

  async assertBlocked(): Promise<void> {
    this.assertConnected();
    if (this.#session !== undefined) await this.settle();
    this.assertConnected();
    const installed = this.#targets.size > 0;
    if (await this.readFrameChecks(installed))
      await this.assertStoragePartitions(installed);
  }

  private frameProbe(installed: boolean): string {
    return `(async () => {
      if (!("serviceWorker" in navigator) || globalThis.origin === "null") return "not_applicable";
      const serviceWorker = navigator.serviceWorker;
      if (${installed} &&
          (!Object.hasOwn(serviceWorker.register, Symbol.for(${this.marker})) ||
           typeof globalThis[${this.restoreKey}] !== "function")) return "policy_unprotected";
      if (serviceWorker.controller !== null) return "service_worker_blocked";
      try {
        return (await serviceWorker.getRegistrations()).length > 0
          ? "service_worker_blocked"
          : null;
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === "InvalidStateError")
          return "containerless";
        throw cause;
      }
    })()`;
  }

  private async readFrameChecks(installed: boolean): Promise<boolean> {
    let unresolved: BrowserObservationError | undefined;
    let containerless = false;
    const expression = this.frameProbe(installed);
    for (const frame of this.page.frames()) {
      let failure: unknown;
      try {
        failure = await frame.evaluate(expression);
      } catch (cause: unknown) {
        if (frame.isDetached()) continue;
        if (this.page.isClosed()) throw cause;
        unresolved ??= new BrowserObservationError(
          OPERATION,
          "service_worker_state_unknown",
          {
            cause,
            diagnostics: { frame_state: "check_failed" },
            remediationAction:
              "Retry after the page settles. If the tab was replaced or closed, refresh browser target discovery and attach to the current tab.",
          },
        );
        continue;
      }
      if (failure === "policy_unprotected")
        throw new BrowserObservationError(OPERATION, "target_not_allowed");
      if (failure === "service_worker_blocked")
        throw new BrowserObservationError(OPERATION, "service_worker_blocked");
      if (failure === "containerless") containerless = true;
      else if (failure !== null && failure !== "not_applicable")
        throw new BrowserObservationError(OPERATION, "protocol_error");
    }
    this.assertConnected();
    if (unresolved !== undefined) throw unresolved;
    return containerless;
  }

  private async assertStoragePartitions(installed: boolean): Promise<void> {
    const mainId = this.#session?.sessionId;
    if (mainId === undefined)
      throw new BrowserObservationError(OPERATION, "target_session_detached");
    const initialTargets = [...this.#targets.entries()];
    const frames = this.page.frames();
    const outcome = await probeCdpServiceWorkerRegistrations({
      send: async (id, method, params) => {
        try {
          return await this.send(id, method, params, this.#setup.signal);
        } catch (cause: unknown) {
          if (
            cause instanceof BrowserObservationError &&
            cause.reason === "protocol_error" &&
            !isCdpSessionGoneRejection(cause)
          )
            throw unverifiedStoragePartition();
          throw cause;
        }
      },
      sessionIds: [
        mainId,
        ...initialTargets.flatMap(([id]) => (id === mainId ? [] : [id])),
      ],
      frameCount: frames.length,
      expression: this.frameProbe(false),
      confirmPolicy: async () => {
        await this.readFrameChecks(installed);
      },
    });
    this.assertConnected();
    if (outcome === "blocked")
      throw new BrowserObservationError(OPERATION, "service_worker_blocked");
    const currentFrames = new Set(this.page.frames());
    if (
      outcome === "clear" &&
      initialTargets.length === this.#targets.size &&
      initialTargets.every(
        ([id, target]) => this.#targets.get(id) === target,
      ) &&
      frames.length === currentFrames.size &&
      frames.every((frame) => currentFrames.has(frame))
    )
      return;
    throw unverifiedStoragePartition();
  }

  close(stopLoading = false): Promise<void> {
    this.#closed = true;
    this.#stopRequested ||= stopLoading;
    this.#session?.connection.beginCleanupGrace(
      POLICY_CLEANUP_CONFIRMATION_TIMEOUT_MS,
    );
    this.#setup.abort(OwnerCancellation.ownerClosed);
    const restoration = (this.#restoration ??= this.restore());
    const clearRestoration = (): void => {
      if (this.#restoration === restoration) this.#restoration = undefined;
    };
    void restoration.then(clearRestoration, clearRestoration);
    const completion = restoration.then(() => this.fulfillStopRequest());
    return withPlaywrightExecutionBoundary(
      () => completion,
      POLICY_CLEANUP_CONFIRMATION_TIMEOUT_MS,
    );
  }

  private fulfillStopRequest(): Promise<void> {
    if (!this.#stopRequested || this.#loadingStopped) return Promise.resolve();
    if (this.#stopPromise !== undefined) return this.#stopPromise;
    const stopping = (async () => {
      if (this.page.isClosed()) {
        this.#loadingStopped = true;
        return;
      }
      const session = this.#session;
      if (
        !this.#released &&
        !this.#detached &&
        session?.sessionId !== undefined
      ) {
        try {
          await this.send(session.sessionId, "Page.stopLoading");
        } catch (cause: unknown) {
          if (!this.#detached) throw cause;
          await this.stopMainFrame(this.page.mainFrame());
        }
      } else {
        await this.stopMainFrame(this.page.mainFrame());
      }
      this.#loadingStopped = true;
    })();
    this.#stopPromise = stopping;
    const clearStop = (): void => {
      if (this.#stopPromise === stopping) this.#stopPromise = undefined;
    };
    void stopping.then(clearStop, clearStop);
    return stopping;
  }

  private async restore(): Promise<void> {
    await this.#initialization?.catch(() => undefined);
    await this.#transportOwner.retryPending();
    this.#session?.connection.beginCleanupGrace(
      POLICY_CLEANUP_CONFIRMATION_TIMEOUT_MS,
    );
    if (this.#released) return;
    const session = this.#session;
    if (session === undefined) {
      await this.#transportOwner.close();
      this.#released = true;
      return;
    }
    if (!this.page.isClosed()) await this.fulfillStopRequest();
    if (this.#policyStarted && !this.page.isClosed()) {
      const mainFrame = this.page.mainFrame();
      await Promise.all(
        [...this.#targets.values()].map((target) =>
          this.settleTargetForRestore(target),
        ),
      );
      for (const target of this.#targets.values()) {
        if (!this.#detached && target.identifier !== undefined) {
          try {
            await this.send(
              target.id,
              "Page.removeScriptToEvaluateOnNewDocument",
              { identifier: target.identifier },
            );
          } catch (cause: unknown) {
            const gone = isCdpSessionGoneRejection(cause);
            if (!gone && this.#targets.get(target.id) === target) throw cause;
            if (gone && target.id !== session.sessionId) {
              target.markDetached();
              this.#targets.delete(target.id);
            }
          }
          delete target.identifier;
        }
      }
      if (!this.#detached && session.sessionId !== undefined) {
        await this.restoreMainFrame(session.sessionId);
      } else {
        await this.restorePlaywrightFrame(mainFrame);
      }
      for (const frame of this.page.frames()) {
        if (frame === mainFrame) continue;
        if (frame.isDetached()) continue;
        if (frame.url().length === 0) continue;
        await this.restorePlaywrightFrame(frame);
      }
    }
    if (
      !this.page.isClosed() &&
      !this.#detached &&
      session.sessionId !== undefined
    ) {
      await session.connection.send("Target.detachFromTarget", {
        sessionId: session.sessionId,
      });
      this.#detached = true;
    }
    this.#removeListener?.();
    this.#removeProtocolFailure?.();
    this.#removeDisconnect?.();
    await this.#transportOwner.finish(session.connection);
    await this.#transportOwner.close();
    this.#released = true;
  }
}

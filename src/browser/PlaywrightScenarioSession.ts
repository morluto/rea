import { addAbortListener } from "node:events";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "../resources/index.js";
import type { BrowserContext } from "playwright-core";

import type { BrowserScenario } from "../domain/browserScenario.js";
import type { BrowserScenarioAction } from "../domain/browserScenarioValues.js";
import { ownedJsonValueSchema } from "../domain/jsonValue.js";
import { PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY } from "./providerIdentities.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  BrowserObservationError,
  browserCleanupObservation,
} from "../domain/browserObservationError.js";
import type {
  RetainBrowserScenarioCleanup,
  BrowserScenarioSessionPort,
} from "./BrowserScenarioSessionPort.js";
import { BrowserScenarioSecrets } from "./BrowserScenarioSecrets.js";
import {
  failBrowserOpen,
  openPlaywrightScenarioBrowser,
  throwIfScenarioCancelled,
  type PlaywrightScenarioBrowserReleaseGate,
  type OpenedScenarioBrowser,
} from "./PlaywrightScenarioBrowser.js";
import { performPlaywrightScenarioAction } from "./PlaywrightScenarioActions.js";
import { capturePlaywrightStepArtifacts } from "./PlaywrightScenarioArtifacts.js";
import { PlaywrightScenarioEvents } from "./PlaywrightScenarioEvents.js";
import { PlaywrightScenarioStorage } from "./PlaywrightScenarioStorage.js";
import { PlaywrightScenarioServiceWorkers } from "./PlaywrightScenarioServiceWorkers.js";
import { scenarioCommandTimeoutMs } from "./ScenarioCommandDeadline.js";
import {
  withPlaywrightExecutionBoundary,
  PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
} from "./PlaywrightExecutionBoundary.js";
import {
  browserScenarioCaptureData,
  browserScenarioOperationFailure,
} from "./BrowserScenarioPartialObservation.js";

const OPERATION = "capture_browser_scenario" as const;

type OpeningCleanup = Result<
  OpenedScenarioBrowser["cleanup"],
  AnalysisError | undefined
>;

const throwCleanupFailures = (failures: readonly unknown[]): void => {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Browser scenario cleanup failed");
};

const installCookies = async (
  context: BrowserContext,
  scenario: BrowserScenario,
  secrets: BrowserScenarioSecrets,
): Promise<void> => {
  await context.addCookies(
    scenario.storage.cookies.map((cookie) => ({
      name: cookie.name,
      value: secrets.value(cookie.value),
      url: secrets.url(cookie.destination),
      httpOnly: cookie.http_only,
      secure: cookie.secure,
      sameSite: cookie.same_site,
    })),
  );
};

const initializePage = async (
  context: BrowserContext,
  scenario: BrowserScenario,
  secrets: BrowserScenarioSecrets,
): Promise<void> => {
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  await installCookies(context, scenario, secrets);
};

class ScenarioNavigationStop {
  #state: "idle" | "requested" | "page" | "confirmed" = "idle";

  constructor(private storage: PlaywrightScenarioStorage | undefined) {}

  get revision(): number {
    return this.#state === "idle" ? 0 : 1;
  }

  request(): void {
    if (this.#state === "idle") this.#state = "requested";
  }

  claimPageStop(): boolean {
    if (this.#state === "requested") this.#state = "page";
    return this.#state === "page";
  }

  confirm(): void {
    this.#state = "confirmed";
  }

  async closeStorage(): Promise<{ readonly cause: unknown } | undefined> {
    const storage = this.storage;
    if (storage === undefined) return undefined;
    try {
      const result = await storage.close(this.#state === "requested");
      this.storage = undefined;
      if (result.loadingStopped) this.confirm();
      return undefined;
    } catch (cause: unknown) {
      if (storage.loadingStopped) this.confirm();
      return { cause };
    }
  }
}

export class PlaywrightScenarioSession implements BrowserScenarioSessionPort {
  readonly mode: "launch" | "connect";
  readonly processOwnership: "provider-owned" | "external";
  readonly product = "Chromium";
  readonly version: string;
  readonly initialUrl: string;
  private readonly secrets: BrowserScenarioSecrets;
  private readonly startOrigin: string;
  private readonly eventCapture: PlaywrightScenarioEvents;
  private readonly storage: PlaywrightScenarioStorage | undefined;
  private readonly serviceWorkers: PlaywrightScenarioServiceWorkers | undefined;
  private readonly signal: AbortSignal | undefined;
  readonly #navigationStop: ScenarioNavigationStop;
  readonly cleanupLease: AnalysisCleanupLease;
  readonly #browserReleaseGate: PlaywrightScenarioBrowserReleaseGate;
  readonly #subscription: Disposable | undefined;

  private constructor(
    private readonly opened: OpenedScenarioBrowser,
    options: {
      readonly mode: BrowserScenario["browser"]["mode"];
      readonly secrets: BrowserScenarioSecrets;
      readonly startOrigin: string;
      readonly eventCapture: PlaywrightScenarioEvents;
      readonly storage: PlaywrightScenarioStorage | undefined;
      readonly serviceWorkers: PlaywrightScenarioServiceWorkers | undefined;
      readonly signal: AbortSignal | undefined;
    },
  ) {
    this.mode = options.mode;
    this.processOwnership =
      options.mode === "launch" ? "provider-owned" : "external";
    const { secrets } = options;
    this.secrets = secrets;
    this.startOrigin = options.startOrigin;
    this.eventCapture = options.eventCapture;
    this.storage = options.storage;
    this.serviceWorkers = options.serviceWorkers;
    this.signal = options.signal;
    const navigationStop = new ScenarioNavigationStop(options.storage);
    this.#navigationStop = navigationStop;
    this.#browserReleaseGate = {
      get revision() {
        return navigationStop.revision;
      },
      run: () => this.#fulfillNavigationStopRequest(),
    };
    if (this.signal?.aborted === true) navigationStop.request();
    else if (this.signal)
      this.#subscription = addAbortListener(this.signal, () =>
        navigationStop.request(),
      );
    this.version = opened.browser.version();
    this.initialUrl = opened.page.url();
    this.cleanupLease = new AnalysisCleanupLease(
      async () => {
        try {
          await this.#closeResources();
        } catch (cause: unknown) {
          throw new BrowserObservationError(OPERATION, "cleanup_failed", {
            cause,
            cleanup: {
              reason: this.redactError(
                new Error(browserCleanupObservation(cause).reason),
              ),
              resources: this.cleanupLease.cleanupResources ?? [],
            },
          });
        }
      },
      {
        get cleanupResources() {
          return opened.cleanup.cleanupResources?.map((resource) =>
            secrets.redact(resource),
          );
        },
      },
    );
  }

  static async open(
    scenario: BrowserScenario,
    environment: Readonly<Record<string, string | undefined>>,
    options: {
      readonly signal?: AbortSignal;
      readonly retainCleanup?: RetainBrowserScenarioCleanup;
    },
  ): Promise<PlaywrightScenarioSession> {
    throwIfScenarioCancelled(options.signal);
    const resolved = BrowserScenarioSecrets.resolve(scenario, environment);
    if (!resolved.ok) throw resolved.error;
    const secrets = resolved.value;
    const projectedOptions = {
      ...options,
      retainCleanup: (lease: AnalysisCleanupLease) =>
        options.retainCleanup?.(lease, (value) => secrets.redact(value)),
    };
    try {
      return await this.openResolved(
        scenario,
        environment,
        secrets,
        projectedOptions,
      );
    } catch (cause: unknown) {
      throw cause instanceof AnalysisError
        ? secrets.redactFailure(cause)
        : cause;
    }
  }

  private static async openResolved(
    scenario: BrowserScenario,
    environment: Readonly<Record<string, string | undefined>>,
    secrets: BrowserScenarioSecrets,
    options: {
      readonly signal?: AbortSignal;
      readonly retainCleanup?: RetainBrowserScenarioCleanup;
    },
  ): Promise<PlaywrightScenarioSession> {
    const startedAt = performance.now();
    const openingCleanup = new Set<AnalysisCleanupLease>();
    const opening = openPlaywrightScenarioBrowser(scenario, environment, {
      signal: options.signal,
      retainCleanup: (lease) => {
        openingCleanup.add(lease);
        options.retainCleanup?.(lease);
      },
    });
    let outcome: OpeningCleanup | undefined;
    const settle = (cleanup: OpeningCleanup): OpeningCleanup => {
      outcome = cleanup;
      return cleanup;
    };
    const completion = opening.then(
      ({ cleanup }) => settle(ok(cleanup)),
      (cause: unknown) => {
        const cancelled =
          options.signal?.aborted === true && cause === options.signal.reason;
        const failure =
          cause instanceof AnalysisError && !cancelled ? cause : undefined;
        return settle(err(failure));
      },
    );
    let opened: OpenedScenarioBrowser;
    try {
      opened = await withPlaywrightExecutionBoundary(
        () => opening,
        undefined,
        options.signal,
      );
    } catch (cause: unknown) {
      const cleanup = new AnalysisCleanupLease(
        async () => {
          const result = await completion;
          if (result.ok) return result.value.release();
          const results = await Promise.allSettled(
            [...openingCleanup].map((lease) => lease.release()),
          );
          throwCleanupFailures(
            results.flatMap((release) =>
              release.status === "rejected" ? [release.reason as unknown] : [],
            ),
          );
          if (result.error?.cleanupIncomplete === true) throw result.error;
        },
        {
          get cleanupResources() {
            return outcome?.ok
              ? outcome.value.cleanupResources
              : outcome?.error?.cleanupResources;
          },
        },
      );
      options.retainCleanup?.(cleanup);
      const releasing = withPlaywrightExecutionBoundary(
        () => cleanup.release(),
        1_000,
      ).catch(() => undefined);
      if (outcome !== undefined) await releasing;
      throw cause;
    }
    const session = await this.initializeSession(
      opened,
      scenario,
      secrets,
      options,
    );
    try {
      await withPlaywrightExecutionBoundary(
        () =>
          opened.page.goto(secrets.url(scenario.start_url), {
            waitUntil: "load",
            timeout: 0,
          }),
        scenarioCommandTimeoutMs(scenario),
        options.signal,
      );
      await withPlaywrightExecutionBoundary(
        () => session.serviceWorkers?.assertBlocked() ?? Promise.resolve(),
        undefined,
        options.signal,
      );
      await withPlaywrightExecutionBoundary(
        () => session.storage?.settle() ?? Promise.resolve(),
        undefined,
        options.signal,
      );
      return session;
    } catch (cause: unknown) {
      let cleanup:
        | "terminated-owned-process"
        | "disconnected-external"
        | "incomplete";
      let cleanupFailure: { readonly cause: unknown } | undefined;
      try {
        cleanup = await session.close(true);
      } catch (failure: unknown) {
        cleanup = "incomplete";
        cleanupFailure = { cause: failure };
        options.retainCleanup?.(session.cleanupLease);
      }
      throw browserScenarioOperationFailure(
        cause,
        {
          kind: "browser-scenario-observation",
          capture: browserScenarioCaptureData({
            session,
            scenario,
            startedAt,
            steps: [],
            cleanup,
            limitations: [
              "Scenario navigation failed before the initial state was captured.",
            ],
          }),
        },
        cleanupFailure,
      );
    }
  }

  private static async initializeSession(
    opened: OpenedScenarioBrowser,
    scenario: BrowserScenario,
    secrets: BrowserScenarioSecrets,
    options: {
      readonly signal?: AbortSignal;
      readonly retainCleanup?: RetainBrowserScenarioCleanup;
    },
  ): Promise<PlaywrightScenarioSession> {
    let events: PlaywrightScenarioEvents | undefined;
    let storage: PlaywrightScenarioStorage | undefined;
    let pageInitialization: Promise<void> | undefined;
    const serviceWorkers =
      scenario.browser.mode === "connect" &&
      scenario.environment.service_workers === "block"
        ? new PlaywrightScenarioServiceWorkers(
            opened.page,
            scenario.browser.cdp_endpoint,
            scenario.browser.target_id,
            scenario.command_timeout_ms,
          )
        : undefined;
    try {
      await withPlaywrightExecutionBoundary(
        () => serviceWorkers?.initialize() ?? Promise.resolve(),
        undefined,
        options.signal,
      );
      throwIfScenarioCancelled(options.signal);
      const initializingPage = initializePage(
        opened.context,
        scenario,
        secrets,
      );
      pageInitialization = initializingPage;
      await withPlaywrightExecutionBoundary(
        () => initializingPage,
        undefined,
        options.signal,
      );
      storage = await PlaywrightScenarioStorage.create(
        opened,
        scenario,
        secrets,
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.retainCleanup === undefined
            ? {}
            : { retainCleanup: options.retainCleanup }),
        },
      );
      throwIfScenarioCancelled(options.signal);
      events = new PlaywrightScenarioEvents({
        page: opened.page,
        context: opened.context,
        ownsContext: scenario.browser.mode === "launch",
        trackPopupDiscovery: storage !== undefined,
        ...(storage !== undefined && scenario.browser.mode === "launch"
          ? {
              onPopupDiscovered: (popup) =>
                storage?.recordDiscoveredPopup(popup),
            }
          : {}),
        enabled: new Set(scenario.capture.events),
        secrets,
        network: scenario.capture.network,
        limits: scenario.capture.limits,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      await storage?.initialize(opened.page, opened.context);
      throwIfScenarioCancelled(options.signal);
      return new PlaywrightScenarioSession(opened, {
        mode: scenario.browser.mode,
        secrets,
        startOrigin: new URL(scenario.start_url.url).origin,
        eventCapture: events,
        storage,
        serviceWorkers,
        signal: options.signal,
      });
    } catch (cause: unknown) {
      const navigationStop = new ScenarioNavigationStop(storage);
      const cancelled = options.signal?.aborted === true;
      if (cancelled) navigationStop.request();
      const cleanup = async () => {
        await pageInitialization?.catch(() => undefined);
        const storageFailure = opened.cleanup.browserClosed
          ? undefined
          : await navigationStop.closeStorage();
        let policyFailure: { readonly cause: unknown } | undefined;
        let browserFailure: { readonly cause: unknown } | undefined;
        try {
          if (!opened.cleanup.browserClosed)
            await serviceWorkers?.close(
              !cancelled || navigationStop.claimPageStop(),
            );
        } catch (failure: unknown) {
          policyFailure = { cause: failure };
        }
        if (policyFailure === undefined) {
          try {
            await opened.cleanup.release(
              events === undefined
                ? undefined
                : () => events?.finish() ?? Promise.resolve(),
            );
          } catch (failure: unknown) {
            browserFailure = { cause: failure };
          }
        } else {
          try {
            await events?.finish();
          } catch (failure: unknown) {
            browserFailure = { cause: failure };
          }
        }
        throwCleanupFailures([
          ...(policyFailure === undefined ? [] : [policyFailure.cause]),
          ...(opened.cleanup.browserClosed || storageFailure === undefined
            ? []
            : [storageFailure.cause]),
          ...(browserFailure === undefined ? [] : [browserFailure.cause]),
        ]);
      };
      const recovery = new AnalysisCleanupLease(cleanup, opened.cleanup);
      return await failBrowserOpen(recovery, cause, options.retainCleanup);
    }
  }

  currentUrl(): string {
    return this.opened.page.url();
  }

  sanitizeUrl(value: string) {
    return this.secrets.sanitizeUrl(value);
  }

  setStep(index: number): void {
    this.eventCapture.setStep(index);
  }

  nextEventSequence(): number {
    return this.eventCapture.nextSequence();
  }

  lastEventSequence(): number {
    return this.eventCapture.lastSequence();
  }

  events() {
    return this.eventCapture.result();
  }

  eventLimitations(): readonly string[] {
    return this.eventCapture.limitations();
  }

  captureFinalized(): boolean {
    return this.eventCapture.captureFinalized();
  }

  storageLimitations(): readonly string[] {
    if (this.storage === undefined) return [];
    if (this.mode === "launch") return this.storage.limitations();
    return this.eventCapture.hasDiscoveredPopup()
      ? [
          "Declared non-cookie storage seeds were controlled for the selected page's instrumented frames; initialization before the first script is unknown for discovered popup top-level contexts in connect mode. Use launch mode when popup pre-script seeding is required.",
        ]
      : [];
  }

  async perform(
    action: BrowserScenarioAction,
    signal?: AbortSignal,
  ): Promise<void> {
    this.serviceWorkers?.assertConnected();
    await withPlaywrightExecutionBoundary(
      () =>
        performPlaywrightScenarioAction({
          page: this.opened.page,
          action,
          secrets: this.secrets,
          startOrigin: this.startOrigin,
          signal,
          onOpaqueRedirect: () => this.eventCapture.opaqueRequestRedirect(),
        }),
      "timeout_ms" in action ? action.timeout_ms : undefined,
      signal,
    );
    await withPlaywrightExecutionBoundary(
      () => this.storage?.settle() ?? Promise.resolve(),
      undefined,
      signal,
    );
  }

  async capture(
    requested: ReadonlySet<
      BrowserScenario["capture"]["after_each_step"][number]
    >,
    signal?: AbortSignal,
  ) {
    await withPlaywrightExecutionBoundary(
      () => this.serviceWorkers?.assertBlocked() ?? Promise.resolve(),
      undefined,
      signal,
    );
    await withPlaywrightExecutionBoundary(
      () => this.storage?.settle() ?? Promise.resolve(),
      undefined,
      signal,
    );
    const artifacts = await withPlaywrightExecutionBoundary(
      () =>
        capturePlaywrightStepArtifacts({
          context: this.opened.context,
          page: this.opened.page,
          secrets: this.secrets,
          requested,
        }),
      undefined,
      signal,
    );
    try {
      await withPlaywrightExecutionBoundary(
        () => this.serviceWorkers?.assertBlocked() ?? Promise.resolve(),
        undefined,
        signal,
      );
    } catch (cause: unknown) {
      const failure =
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(
              PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
              OPERATION,
              { cause },
            );
      failure.retainDiagnostics({
        collected_artifacts: ownedJsonValueSchema.parse(artifacts),
      });
      throw failure;
    }
    return artifacts;
  }

  async close(stopLoading = this.signal?.aborted === true) {
    if (stopLoading) this.#navigationStop.request();
    try {
      await withPlaywrightExecutionBoundary(
        () => this.cleanupLease.release(),
        PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
      );
    } catch (cause: unknown) {
      const error =
        cause instanceof BrowserObservationError &&
        cause.reason === "cleanup_failed"
          ? cause
          : new BrowserObservationError(OPERATION, "cleanup_failed", {
              cause,
              cleanup: {
                reason: this.redactError(
                  new Error(browserCleanupObservation(cause).reason),
                ),
                resources: this.cleanupLease.cleanupResources ?? [],
              },
            });
      new AnalysisCleanupLeaseGroup(error, [this.cleanupLease]);
      throw error;
    }
    return this.mode === "launch"
      ? ("terminated-owned-process" as const)
      : ("disconnected-external" as const);
  }

  async #closeResources(): Promise<void> {
    const storageFailure = await this.#navigationStop.closeStorage();
    let policyFailure: { readonly cause: unknown } | undefined;
    let browserFailure: { readonly cause: unknown } | undefined;
    try {
      if (
        !this.opened.cleanup.browserClosed &&
        this.serviceWorkers !== undefined
      ) {
        const stopLoading = this.#navigationStop.claimPageStop();
        await this.serviceWorkers.close(stopLoading);
        if (stopLoading) this.#navigationStop.confirm();
      }
    } catch (failure: unknown) {
      policyFailure = { cause: failure };
    }
    if (policyFailure === undefined) {
      try {
        await this.#fulfillNavigationStopRequest();
      } catch (failure: unknown) {
        policyFailure = { cause: failure };
      }
    }
    if (policyFailure === undefined) {
      try {
        await this.opened.cleanup.release(
          () => this.eventCapture.finish(),
          this.#browserReleaseGate,
        );
      } catch (failure: unknown) {
        browserFailure = { cause: failure };
      }
    } else {
      try {
        await this.eventCapture.finish();
      } catch (failure: unknown) {
        browserFailure = { cause: failure };
      }
    }
    if (this.opened.cleanup.browserClosed)
      this.#subscription?.[Symbol.dispose]();
    throwCleanupFailures([
      ...(policyFailure === undefined ? [] : [policyFailure.cause]),
      ...(this.opened.cleanup.browserClosed || storageFailure === undefined
        ? []
        : [storageFailure.cause]),
      ...(browserFailure === undefined ? [] : [browserFailure.cause]),
    ]);
  }

  async #fulfillNavigationStopRequest(): Promise<void> {
    if (this.mode === "launch" || !this.#navigationStop.claimPageStop()) return;
    if (this.serviceWorkers !== undefined) {
      await this.serviceWorkers.close(true);
    } else if (!this.opened.page.isClosed()) {
      const frame = this.opened.page.mainFrame();
      if (frame.isDetached())
        throw new Error("Cannot stop navigation through a detached main frame");
      await frame.evaluate("globalThis.stop()");
    }
    this.#navigationStop.confirm();
  }

  redactError(error: unknown): string {
    return this.secrets.redact(
      error instanceof Error ? error.message : "browser action failed",
    );
  }
}

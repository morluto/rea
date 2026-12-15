import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY } from "./providerIdentities.js";
import {
  chromiumLaunchRemediation,
  chromiumSandboxEnabled,
} from "./ChromiumSandbox.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import {
  AnalysisCleanupLeaseGroup,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Browser,
  BrowserContext,
  ConnectOverCDPOptions,
  Page,
  chromium,
} from "playwright-core";

import type { BrowserScenario } from "../domain/browserScenario.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { isLiteralLoopbackHostname } from "../domain/browserObservation.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import {
  withPlaywrightExecutionBoundary,
  PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
} from "./PlaywrightExecutionBoundary.js";
import {
  releaseLateScenarioCommand,
  scenarioCommandPending,
  scenarioCommandTimeoutMs,
  settleScenarioCommand,
  withScenarioCommandDeadline,
} from "./ScenarioCommandDeadline.js";
import {
  newPlaywrightCdpSession,
  type PlaywrightCdpSession,
} from "./PlaywrightCdpSession.js";
import {
  launchCoordinatedScenarioChromium,
  type BrowserStartupCoordinator,
  type CoordinatedChromiumInstance,
  type CoordinatedChromiumLaunchInput,
} from "./PlaywrightScenarioStartupProxy.js";
import { CdpMalformedReply } from "./protocol/CdpCommands.js";
import { errorMessage } from "../kernel/errorMessage.js";

const OPERATION = "capture_browser_scenario" as const;

const defaultRemoveDirectory = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true, maxRetries: 3 });

export const throwIfScenarioCancelled = (
  signal: AbortSignal | undefined,
): void => {
  if (signal?.aborted === true)
    throw new BrowserObservationError(OPERATION, "cancelled", {
      cause: signal?.reason,
    });
};

export interface OpenedScenarioBrowser {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly browser: Pick<Browser, "contexts" | "close" | "version">;
  readonly profilePath: string | undefined;
  readonly storageCdpEndpoint?: string | undefined;
  readonly storageStartupCoordinator?: BrowserStartupCoordinator | undefined;
  readonly cleanup: PlaywrightScenarioBrowserCleanupOwner;
}

/** A retryable obligation that must hold before the browser transport closes. */
export interface PlaywrightScenarioBrowserReleaseGate {
  readonly revision: number;
  run(): Promise<void>;
}

/** Provider actions retained until the owned browser and profile are released. */
interface PlaywrightScenarioCleanupResources {
  readonly closeBrowser: (
    disconnectAtBoundary: (disconnect: () => Promise<void>) => Promise<void>,
  ) => Promise<void>;
  readonly removeProfile: (() => Promise<void>) | undefined;
  readonly onSettled?: (browserClosed: boolean) => void;
}

/** Owns one browser connection and optional private profile through cleanup retries. */
export class PlaywrightScenarioBrowserCleanupOwner {
  #browserClosed = false;
  #profileRemoved: boolean;
  #eventFinalizationPromise: Promise<void> | undefined;
  #eventsFinalized = false;
  #releaseGate: PlaywrightScenarioBrowserReleaseGate | undefined;
  readonly cleanupLease: AnalysisCleanupLease;

  /** Keep the narrow provider actions needed to release one opened browser. */
  constructor(private readonly resources: PlaywrightScenarioCleanupResources) {
    this.#profileRemoved = resources.removeProfile === undefined;
    this.cleanupLease = new AnalysisCleanupLease(
      () =>
        this.#closeResources().finally(() =>
          this.resources.onSettled?.(this.#browserClosed),
        ),
      this,
    );
  }

  get browserClosed(): boolean {
    return this.#browserClosed;
  }

  get cleanupResources(): readonly string[] {
    return [
      ...(!this.#eventsFinalized ? ["browser_events"] : []),
      ...(!this.#browserClosed ? ["browser_transport"] : []),
      ...(!this.#profileRemoved ? ["browser_profile"] : []),
    ];
  }

  /** Await actual resource release, including a late browser acknowledgement. */
  release(
    finishEvents?: () => Promise<void>,
    releaseGate?: PlaywrightScenarioBrowserReleaseGate,
  ): Promise<void> {
    this.#prepareEvents(finishEvents);
    if (releaseGate !== undefined) this.#releaseGate = releaseGate;
    return this.cleanupLease.release();
  }

  close(
    finishEvents?: () => Promise<void>,
    releaseGate?: PlaywrightScenarioBrowserReleaseGate,
  ): Promise<void> {
    return this.#awaitCleanup(this.release(finishEvents, releaseGate));
  }

  #prepareEvents(finishEvents?: () => Promise<void>): void {
    this.#eventFinalizationPromise ??= Promise.resolve().then(async () => {
      await finishEvents?.();
      this.#eventsFinalized = true;
    });
  }

  async #awaitCleanup(cleanup: Promise<void>): Promise<void> {
    try {
      await withPlaywrightExecutionBoundary(
        () => cleanup,
        PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
      );
    } catch (cause: unknown) {
      const failure = new BrowserObservationError(OPERATION, "cleanup_failed", {
        cause,
        cleanup: {
          reason: errorMessage(cause),
          resources: this.cleanupResources,
        },
      });
      new AnalysisCleanupLeaseGroup(failure, [this.cleanupLease]);
      throw failure;
    }
  }

  async #closeResources(): Promise<void> {
    const failures: unknown[] = [];
    this.#prepareEvents();
    try {
      await this.#eventFinalizationPromise;
    } catch (cause: unknown) {
      // A failed finalization stays failed: the memoized attempt rejects on
      // every retry so cleanup can never report success for unfinalized
      // events.
      failures.push(cause);
    }
    if (!this.#browserClosed) {
      try {
        await this.resources.closeBrowser((disconnect) =>
          this.#runReleaseGate(disconnect),
        );
        this.#browserClosed = true;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (
      this.#browserClosed &&
      !this.#profileRemoved &&
      this.resources.removeProfile !== undefined
    ) {
      try {
        await this.resources.removeProfile();
        this.#profileRemoved = true;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Browser session cleanup failed");
  }

  async #runReleaseGate(disconnect: () => Promise<void>): Promise<void> {
    for (;;) {
      const gate = this.#releaseGate;
      if (gate === undefined) {
        await disconnect();
        return;
      }
      const revision = gate.revision;
      await gate.run();
      if (this.#releaseGate === gate && gate.revision === revision) {
        // Invoke the physical disconnect in the same continuation that
        // observes a stable stop revision; no await separates the check and
        // the operation start.
        await disconnect();
        return;
      }
    }
  }
}

interface AttachedScenarioWaiter {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: BrowserObservationError) => void;
  onAbort: (() => void) | undefined;
}

interface AttachedScenarioAdmission {
  active: boolean;
  readonly waiters: AttachedScenarioWaiter[];
  cleanupOwner: PlaywrightScenarioBrowserCleanupOwner | undefined;
}

interface AttachedScenarioLease {
  readonly admission: AttachedScenarioAdmission;
  readonly release: () => void;
}

const attachedScenarioAdmissions = new Map<string, AttachedScenarioAdmission>();

const releaseAttachedScenario = (
  key: string,
  admission: AttachedScenarioAdmission,
): void => {
  const waiter = admission.waiters.shift();
  if (waiter === undefined) {
    admission.active = false;
    if (
      admission.cleanupOwner === undefined &&
      attachedScenarioAdmissions.get(key) === admission
    )
      attachedScenarioAdmissions.delete(key);
    return;
  }

  if (waiter.onAbort !== undefined)
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
  if (waiter.signal?.aborted === true) {
    waiter.reject(
      new BrowserObservationError(OPERATION, "cancelled", {
        cause: waiter.signal.reason,
      }),
    );
    releaseAttachedScenario(key, admission);
    return;
  }
  waiter.resolve(createAttachedScenarioRelease(key, admission));
};

const createAttachedScenarioRelease = (
  key: string,
  admission: AttachedScenarioAdmission,
): (() => void) => {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseAttachedScenario(key, admission);
  };
};

/** One browser admission. The key is the discovery URL this endpoint already parses. */
export const attachedScenarioLeaseKey = (
  endpoint: string,
  targetId: string,
): string => {
  const discovery = new URL("/json/version", endpoint);
  // One CDP browser serves every loopback stack on one port, so spellings that
  // reach it through 127.0.0.1 or ::1 must share a single admission.
  if (isLiteralLoopbackHostname(discovery.hostname))
    discovery.hostname = "127.0.0.1";
  return JSON.stringify([discovery.href, targetId]);
};

const acquireAttachedScenario = (
  scenario: Extract<BrowserScenario["browser"], { readonly mode: "connect" }>,
  signal: AbortSignal | undefined,
): Promise<AttachedScenarioLease> => {
  if (signal?.aborted === true)
    return Promise.reject(
      new BrowserObservationError(OPERATION, "cancelled", {
        cause: signal?.reason,
      }),
    );

  const key = attachedScenarioLeaseKey(
    scenario.cdp_endpoint,
    scenario.target_id,
  );
  const admission =
    attachedScenarioAdmissions.get(key) ??
    ({
      active: false,
      waiters: [],
      cleanupOwner: undefined,
    } satisfies AttachedScenarioAdmission);
  attachedScenarioAdmissions.set(key, admission);

  return new Promise((resolve, reject) => {
    const grant = (release: () => void): void =>
      resolve({ admission, release });
    if (!admission.active) {
      admission.active = true;
      grant(createAttachedScenarioRelease(key, admission));
      return;
    }

    const waiter: AttachedScenarioWaiter = {
      signal,
      resolve: (release) => grant(release),
      reject,
      onAbort: undefined,
    };
    admission.waiters.push(waiter);
    if (signal !== undefined) {
      const onAbort = (): void => {
        const index = admission.waiters.indexOf(waiter);
        if (index < 0) return;
        admission.waiters.splice(index, 1);
        signal.removeEventListener("abort", onAbort);
        reject(
          new BrowserObservationError(OPERATION, "cancelled", {
            cause: signal?.reason,
          }),
        );
        if (!admission.active && admission.waiters.length === 0)
          releaseAttachedScenario(key, admission);
      };
      waiter.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }
  });
};

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
};

const normalizedTermuxPrefix = (
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const trimmed = environment.PREFIX?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  const normalized = trimTrailingSlashes(trimmed);
  return normalized.length === 0 ? undefined : normalized;
};

const androidTempDirectory = (
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const configured = environment.TMPDIR?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  const prefix = normalizedTermuxPrefix(environment);
  return prefix === undefined ? undefined : `${prefix}/tmp`;
};

const createScenarioTempDirectory = async (
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  prefix: string,
): Promise<string> => {
  const base =
    platform === "android"
      ? (androidTempDirectory(environment) ?? tmpdir())
      : tmpdir();
  return mkdtemp(join(base, prefix));
};

const allowedBrowserEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Record<string, string | undefined> => {
  const allowed = [
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "HOME",
    "LANG",
    "LD_LIBRARY_PATH",
    "PATH",
    // Snapshot environments uppercase names on win32; match that spelling so
    // the launched browser receives the Windows system root it needs.
    platform === "win32" ? "SYSTEMROOT" : "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
  ];
  const selected = Object.fromEntries(
    allowed
      .map((name) => [name, environment[name]] as const)
      .filter(
        (entry): entry is readonly [string, string] => entry[1] !== undefined,
      ),
  );
  if (platform !== "android") return selected;

  // Android rejects execve() for binaries below Termux's application data
  // directory. Termux supplies an exec interceptor that rewrites those calls
  // through the system linker and removes itself for the launched program.
  // Playwright must retain it for its Chromium child process.
  const androidTmp = androidTempDirectory(environment);
  const { TMPDIR: _rawTmpdir, ...withoutRawTmpdir } = selected;
  const withTmpdir =
    androidTmp === undefined
      ? withoutRawTmpdir
      : { ...withoutRawTmpdir, TMPDIR: androidTmp };
  const prefix = normalizedTermuxPrefix(environment);
  if (prefix === undefined) return withTmpdir;
  return {
    ...withTmpdir,
    LD_PRELOAD: `${prefix}/lib/libtermux-exec.so`,
    TERMUX_EXEC__PROC_SELF_EXE: process.execPath,
  };
};
const ownLateScenarioCommand = (
  cause: unknown,
  retainCleanup: ((lease: AnalysisCleanupLease) => void) | undefined,
  resource: string,
  release: () => Promise<void> = () => releaseLateScenarioCommand(cause),
): boolean => {
  if (scenarioCommandPending(cause) === undefined) return false;
  const late = new AnalysisCleanupLease(release, [resource]);
  retainCleanup?.(late);
  void late.release().catch(() => undefined);
  return true;
};

const findConnectedPage = async (
  browser: Pick<Browser, "contexts">,
  targetId: string,
  signal: AbortSignal | undefined,
  commandTimeoutMs: number,
  retainCleanup: ((lease: AnalysisCleanupLease) => void) | undefined,
): Promise<{ readonly context: BrowserContext; readonly page: Page }> => {
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      let session: PlaywrightCdpSession;
      try {
        session = await withScenarioCommandDeadline(
          () => newPlaywrightCdpSession(context, page, OPERATION),
          commandTimeoutMs,
          "command",
          "Target.attachToTarget",
        );
      } catch (cause: unknown) {
        ownLateScenarioCommand(cause, retainCleanup, "browser_transport");
        throw cause;
      }
      try {
        throwIfScenarioCancelled(signal);
        const { targetInfo } = await withScenarioCommandDeadline(
          () => session.send("Target.getTargetInfo"),
          commandTimeoutMs,
          "command",
          "Target.getTargetInfo",
        );
        throwIfScenarioCancelled(signal);
        if (targetInfo.targetId !== targetId) continue;
        return { context, page };
      } finally {
        await withScenarioCommandDeadline(
          () => session.detach(),
          commandTimeoutMs,
          "command",
          "Target.detachFromTarget",
        );
      }
    }
  throw new BrowserObservationError(OPERATION, "target_not_found");
};

/** Owns the target state changed while one scenario uses an attached page. */
class AttachedScenarioEnvironmentOwner {
  #focusOverride = false;
  #mediaOverride = false;
  #deviceMetricsOverride = false;
  #localeOverride = false;
  #timezoneOverride = false;
  #detached = false;
  #application: Promise<void> | undefined;

  private constructor(
    private readonly page: Page,
    private readonly session: PlaywrightCdpSession,
    private readonly commandTimeoutMs: number,
  ) {}

  static async create(
    context: BrowserContext,
    page: Page,
    commandTimeoutMs: number,
    retainCleanup: ((lease: AnalysisCleanupLease) => void) | undefined,
  ): Promise<AttachedScenarioEnvironmentOwner> {
    let session: PlaywrightCdpSession;
    try {
      session = await withScenarioCommandDeadline(
        () => newPlaywrightCdpSession(context, page, OPERATION),
        commandTimeoutMs,
        "command",
        "Target.attachToTarget",
      );
    } catch (cause: unknown) {
      ownLateScenarioCommand(cause, retainCleanup, "browser_transport");
      throw cause;
    }
    return new AttachedScenarioEnvironmentOwner(
      page,
      session,
      commandTimeoutMs,
    );
  }

  get restored(): boolean {
    return (
      !this.#focusOverride &&
      !this.#mediaOverride &&
      !this.#deviceMetricsOverride &&
      !this.#localeOverride &&
      !this.#timezoneOverride
    );
  }

  get targetClosed(): boolean {
    return this.page.isClosed();
  }

  apply(
    environment: BrowserScenario["environment"],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const application =
      this.#application ?? this.#applyEnvironment(environment, signal);
    this.#application = application;
    return application;
  }

  async #command(work: Promise<unknown>, method: string): Promise<void> {
    await withScenarioCommandDeadline(
      () => work,
      this.commandTimeoutMs,
      "command",
      method,
    );
  }

  /**
   * Record a restore obligation once the browser answered the override. A
   * success whose result fails its schema was still applied by the browser,
   * so it keeps the obligation; only a rejected or unanswered command does not.
   */
  #override(command: Promise<unknown>, applied: () => void): Promise<void> {
    return command.then(applied, (cause: unknown) => {
      if (cause instanceof CdpMalformedReply) applied();
      throw cause;
    });
  }

  async #applyEnvironment(
    environment: BrowserScenario["environment"],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.#command(
      this.page
        .emulateMedia({
          colorScheme: environment.color_scheme,
          reducedMotion: environment.reduced_motion,
        })
        .then(() => {
          this.#mediaOverride = true;
        }),
      "Emulation.setEmulatedMedia",
    );
    throwIfScenarioCancelled(signal);

    // setViewportSize also resizes the external browser window. CDP metrics
    // provide the scenario viewport without changing that caller-owned window.
    await this.#command(
      this.#override(
        this.session.send("Emulation.setDeviceMetricsOverride", {
          width: environment.viewport.width,
          height: environment.viewport.height,
          deviceScaleFactor: environment.viewport.device_scale_factor,
          mobile: false,
          dontSetVisibleSize: true,
        }),
        () => {
          this.#deviceMetricsOverride = true;
        },
      ),
      "Emulation.setDeviceMetricsOverride",
    );
    throwIfScenarioCancelled(signal);

    await this.#command(
      this.#override(
        this.session.send("Emulation.setLocaleOverride", {
          locale: environment.locale,
        }),
        () => {
          this.#localeOverride = true;
        },
      ),
      "Emulation.setLocaleOverride",
    );
    throwIfScenarioCancelled(signal);

    await this.#command(
      this.#override(
        this.session.send("Emulation.setTimezoneOverride", {
          timezoneId: environment.timezone,
        }),
        () => {
          this.#timezoneOverride = true;
        },
      ),
      "Emulation.setTimezoneOverride",
    );
    throwIfScenarioCancelled(signal);

    // Keep scenario actions usable in the selected background page without
    // Playwright's connection-wide focus override on unrelated pages.
    await this.#command(
      this.#override(
        this.session.send("Emulation.setFocusEmulationEnabled", {
          enabled: true,
        }),
        () => {
          this.#focusOverride = true;
        },
      ),
      "Emulation.setFocusEmulationEnabled",
    );
    throwIfScenarioCancelled(signal);
  }

  async close(): Promise<void> {
    if (this.#detached) return;
    // The execution boundary can report cancellation or a command deadline
    // before a pending CDP command settles. Wait for that producer, including
    // a command that finishes after its deadline, so every successful mutation
    // is recorded before deciding which state this owner must restore.
    try {
      await this.#application;
    } catch (cause: unknown) {
      await settleScenarioCommand(cause);
    }
    const failures: unknown[] = [];
    if (this.#focusOverride) {
      try {
        await this.session.send("Emulation.setFocusEmulationEnabled", {
          enabled: false,
        });
        this.#focusOverride = false;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (this.#timezoneOverride) {
      try {
        await this.session.send("Emulation.setTimezoneOverride", {
          timezoneId: "",
        });
        this.#timezoneOverride = false;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (this.#localeOverride) {
      try {
        await this.session.send("Emulation.setLocaleOverride", { locale: "" });
        this.#localeOverride = false;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (this.#deviceMetricsOverride) {
      try {
        await this.session.send("Emulation.clearDeviceMetricsOverride");
        this.#deviceMetricsOverride = false;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (this.#mediaOverride) {
      try {
        await this.page.emulateMedia({
          colorScheme: null,
          reducedMotion: null,
        });
        this.#mediaOverride = false;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Attached browser environment restoration failed",
      );
    await this.session.detach();
    this.#detached = true;
  }
}

const failAfterBrowserScenarioCleanup = async (
  cleanup: AnalysisCleanupLease,
  primaryFailure: unknown,
): Promise<never> => {
  try {
    await withPlaywrightExecutionBoundary(
      () => cleanup.release(),
      PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
    );
  } catch (cause: unknown) {
    const primary =
      primaryFailure instanceof AnalysisError
        ? primaryFailure
        : new ProviderAdapterError(
            PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
            OPERATION,
            {
              cause: primaryFailure,
            },
          );
    const failure = new BrowserObservationError(OPERATION, "cleanup_failed", {
      cause,
      cleanup: {
        reason: errorMessage(cause),
        resources: cleanup.cleanupResources ?? [],
      },
    });
    new AnalysisCleanupLeaseGroup(failure, [cleanup]);
    throw analysisErrorWithCleanupDependencies(primary, failure, OPERATION);
  }
  throw primaryFailure;
};

/** Report an opening failure and retain the exact lease if cleanup adds a failure. */
export const failBrowserOpen = async (
  cleanup: AnalysisCleanupLease,
  primaryFailure: unknown,
  retainCleanup?: (lease: AnalysisCleanupLease) => void,
): Promise<never> => {
  try {
    return await failAfterBrowserScenarioCleanup(cleanup, primaryFailure);
  } catch (failure: unknown) {
    if (failure !== primaryFailure) retainCleanup?.(cleanup);
    throw failure;
  }
};

type ScenarioBrowserHandle = Pick<
  Browser,
  "contexts" | "close" | "isConnected" | "version"
> & {
  readonly newContext?: Browser["newContext"];
};

type ScenarioBrowserLauncher = Pick<
  typeof chromium,
  "launchPersistentContext"
> & {
  readonly connectOverCDP: (
    endpoint: string,
    options?: Pick<
      ConnectOverCDPOptions,
      "timeout" | "noDefaults" | "artifactsDir"
    >,
  ) => Promise<ScenarioBrowserHandle>;
};

type AttachedBrowserRequest = Extract<
  BrowserScenario["browser"],
  { readonly mode: "connect" }
>;

const openAttachedScenarioBrowser = async (
  browserRequest: AttachedBrowserRequest,
  environment: BrowserScenario["environment"],
  hostEnvironment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  launcher: ScenarioBrowserLauncher,
  signal: AbortSignal | undefined,
  retainCleanup: ((lease: AnalysisCleanupLease) => void) | undefined,
  commandTimeoutMs: number,
  removeDirectory: (path: string) => Promise<void>,
): Promise<OpenedScenarioBrowser> => {
  const lease = await acquireAttachedScenario(browserRequest, signal);
  let cleanupOwner: PlaywrightScenarioBrowserCleanupOwner | undefined;
  let environmentOwner: AttachedScenarioEnvironmentOwner | undefined;
  let artifactsDir: string | undefined;
  try {
    const priorOwner = lease.admission.cleanupOwner;
    if (priorOwner !== undefined) await priorOwner.close();
    throwIfScenarioCancelled(signal);

    if (platform === "android") {
      artifactsDir = await createScenarioTempDirectory(
        hostEnvironment,
        platform,
        "rea-browser-artifacts-",
      );
      await chmod(artifactsDir, 0o700);
      throwIfScenarioCancelled(signal);
    }

    const browser = await withScenarioCommandDeadline(
      () =>
        launcher.connectOverCDP(browserRequest.cdp_endpoint, {
          timeout: commandTimeoutMs,
          // Only the selected target's environment owner may apply overrides.
          // Playwright defaults also mutate unrelated external pages and can
          // require context management on an otherwise usable CDP endpoint.
          noDefaults: true,
          ...(artifactsDir === undefined ? {} : { artifactsDir }),
        }),
      commandTimeoutMs,
      "handshake",
    );
    const cleanup: PlaywrightScenarioBrowserCleanupOwner =
      new PlaywrightScenarioBrowserCleanupOwner({
        closeBrowser: async (disconnectAtBoundary) => {
          let environmentFailure: unknown;
          const ownedEnvironment = environmentOwner;
          if (ownedEnvironment !== undefined) {
            try {
              await ownedEnvironment.close();
              environmentOwner = undefined;
            } catch (cause: unknown) {
              environmentFailure = cause;
              const browserConnected = browser.isConnected();
              if (ownedEnvironment.targetClosed || !browserConnected) {
                // A destroyed target has no remaining emulation state. A lost
                // transport cannot be retained or retried; release its local
                // owner so later discovery can establish current target state.
                environmentOwner = undefined;
                if (!browserConnected) return;
              } else if (!ownedEnvironment.restored) {
                // Keep the live transport and target session for a cleanup
                // retry while any target override remains.
                throw cause;
              }
            }
          }
          try {
            await disconnectAtBoundary(() => browser.close());
            // Once target state is restored, disconnecting the transport is a
            // definitive fallback for an explicit session detach failure.
            environmentOwner = undefined;
          } catch (browserFailure: unknown) {
            if (environmentFailure !== undefined)
              throw new AggregateError(
                [environmentFailure, browserFailure],
                "Attached browser environment cleanup failed",
              );
            throw browserFailure;
          }
        },
        onSettled: (browserClosed) => {
          if (browserClosed && lease.admission.cleanupOwner === cleanup)
            lease.admission.cleanupOwner = undefined;
          lease.release();
        },
        removeProfile:
          artifactsDir === undefined
            ? undefined
            : () => removeDirectory(artifactsDir!),
      });
    cleanupOwner = cleanup;
    lease.admission.cleanupOwner = cleanup;
    throwIfScenarioCancelled(signal);
    const target = await withPlaywrightExecutionBoundary(
      () =>
        findConnectedPage(
          browser,
          browserRequest.target_id,
          signal,
          commandTimeoutMs,
          retainCleanup,
        ),
      undefined,
      signal,
    );
    throwIfScenarioCancelled(signal);
    const configuredEnvironment = await withPlaywrightExecutionBoundary(
      () =>
        AttachedScenarioEnvironmentOwner.create(
          target.context,
          target.page,
          commandTimeoutMs,
          retainCleanup,
        ),
      undefined,
      signal,
    );
    environmentOwner = configuredEnvironment;
    await withPlaywrightExecutionBoundary(
      () => configuredEnvironment.apply(environment, signal),
      undefined,
      signal,
    );
    return {
      ...target,
      browser,
      profilePath: undefined,
      cleanup,
    };
  } catch (cause: unknown) {
    if (cleanupOwner === undefined) {
      if (scenarioCommandPending(cause) !== undefined) {
        let browserReleased = false;
        let artifactsRemoved = artifactsDir === undefined;
        let leaseReleased = false;
        const releaseLeaseOnce = (): void => {
          if (leaseReleased) return;
          leaseReleased = true;
          lease.release();
        };
        const ownedArtifactsDir = artifactsDir;
        const late = new AnalysisCleanupLease(
          async () => {
            if (!browserReleased) {
              await releaseLateScenarioCommand(cause);
              browserReleased = true;
              releaseLeaseOnce();
            }
            if (!artifactsRemoved && ownedArtifactsDir !== undefined) {
              await removeDirectory(ownedArtifactsDir);
              artifactsRemoved = true;
            }
          },
          {
            get cleanupResources() {
              return [
                ...(!browserReleased ? ["browser_transport"] : []),
                ...(!artifactsRemoved ? ["browser_profile"] : []),
              ];
            },
          },
        );
        retainCleanup?.(late);
        void late.release().catch(() => undefined);
        throw cause;
      }
      // No browser transport was acquired; release the target admission lease
      // before removing the independent artifacts directory so a directory
      // removal failure cannot deadlock subsequent attaches to this target.
      lease.release();
      if (artifactsDir !== undefined) {
        const ownedArtifactsDir = artifactsDir;
        const cleanup = new AnalysisCleanupLease(
          () => removeDirectory(ownedArtifactsDir),
          ["browser_profile"],
        );
        return await failBrowserOpen(cleanup, cause, retainCleanup);
      }
      throw cause;
    }
    const cleanup = cleanupOwner;
    const recovery = cleanup.cleanupLease;
    return await failBrowserOpen(recovery, cause, retainCleanup);
  }
};

const openCoordinatedScenarioBrowser = async (input: {
  readonly scenario: Extract<
    BrowserScenario["browser"],
    { readonly mode: "launch" }
  >;
  readonly fullScenario: BrowserScenario;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly launcher: ScenarioBrowserLauncher;
  readonly signal: AbortSignal | undefined;
  readonly retainCleanup: ((lease: AnalysisCleanupLease) => void) | undefined;
  readonly commandTimeoutMs: number;
  readonly profilePath: string;
  readonly profilePreparationStartedAt: number;
  readonly artifactsDir: string;
  readonly removeDirectory: (path: string) => Promise<void>;
  readonly launchCoordinatedBrowser: (
    input: CoordinatedChromiumLaunchInput,
  ) => Promise<CoordinatedChromiumInstance>;
}): Promise<OpenedScenarioBrowser> => {
  const {
    scenario,
    fullScenario,
    environment,
    platform,
    launcher,
    signal,
    retainCleanup,
    commandTimeoutMs,
    profilePath,
    profilePreparationStartedAt,
    artifactsDir,
    removeDirectory,
    launchCoordinatedBrowser,
  } = input;
  const chromiumSandbox = chromiumSandboxEnabled(environment, platform);
  let coordinated: CoordinatedChromiumInstance | undefined;
  let startupProcessCleanup: (() => Promise<void>) | undefined;
  let browser: ScenarioBrowserHandle | undefined;
  let createdContext: BrowserContext | undefined;
  let contextClosed = false;
  let launchStarted = false;
  const launchAbortController = new AbortController();
  const forwardAbort = (): void => {
    launchAbortController.abort(signal?.reason);
  };
  if (signal !== undefined) {
    if (signal.aborted) launchAbortController.abort(signal.reason);
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }

  try {
    await chmod(profilePath, 0o700);
    await mkdir(artifactsDir, { mode: 0o700 });
    const profilePreparationElapsedMs = Math.max(
      0,
      Math.round(performance.now() - profilePreparationStartedAt),
    );
    throwIfScenarioCancelled(signal);
    launchStarted = true;
    coordinated = await withScenarioCommandDeadline(
      () =>
        launchCoordinatedBrowser({
          executablePath: scenario.executable_path,
          profilePath,
          headless: scenario.headless,
          chromiumSandbox,
          platform,
          env: allowedBrowserEnvironment(environment, platform),
          commandTimeoutMs,
          signal: launchAbortController.signal,
          onStartupCleanup: (cleanupFn) => {
            startupProcessCleanup = cleanupFn;
          },
        }),
      commandTimeoutMs,
      "launch",
      undefined,
      scenario.executable_path,
      { profile_preparation_elapsed_ms: profilePreparationElapsedMs },
    );
  } catch (cause: unknown) {
    if (!launchAbortController.signal.aborted)
      launchAbortController.abort(cause);
    let lateReleased = false;
    let processCleaned = false;
    let profileRemoved = false;
    const cleanup = new AnalysisCleanupLease(
      async () => {
        if (!lateReleased) {
          await releaseLateScenarioCommand(cause);
          lateReleased = true;
        }
        if (!processCleaned && startupProcessCleanup !== undefined) {
          await startupProcessCleanup();
          processCleaned = true;
        }
        if (!profileRemoved) {
          await removeDirectory(profilePath);
          profileRemoved = true;
        }
      },
      {
        get cleanupResources() {
          return [
            ...(!processCleaned && startupProcessCleanup !== undefined
              ? ["browser_process"]
              : []),
            ...(!profileRemoved ? ["browser_profile"] : []),
          ];
        },
      },
    );
    const primary =
      launchStarted && !(cause instanceof AnalysisError)
        ? new ProviderAdapterError(
            PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
            OPERATION,
            {
              cause,
              userMessage: "The selected browser could not start.",
              remediationAction: chromiumLaunchRemediation(chromiumSandbox),
              diagnostics: {
                executable_path: scenario.executable_path,
                startup_error: errorMessage(cause),
              },
            },
          )
        : cause;
    return await failBrowserOpen(cleanup, primary, retainCleanup);
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
  }

  const cleanup = new PlaywrightScenarioBrowserCleanupOwner({
    closeBrowser: async (disconnectAtBoundary) => {
      coordinated.proxy.coordinator.releaseAll();
      let contextFailure: unknown;
      if (
        createdContext !== undefined &&
        !contextClosed &&
        (browser?.isConnected() ?? true)
      ) {
        try {
          await createdContext.close();
          contextClosed = true;
        } catch (cause: unknown) {
          if (browser?.isConnected() === false) contextClosed = true;
          else contextFailure = cause;
        }
      }
      let browserFailure: unknown;
      if (browser !== undefined) {
        try {
          await disconnectAtBoundary(() => browser!.close());
        } catch (cause: unknown) {
          browserFailure = cause;
        }
      }
      let processFailure: unknown;
      try {
        await coordinated.close();
      } catch (cause: unknown) {
        processFailure = cause;
      }
      const failures = [contextFailure, browserFailure, processFailure].filter(
        (failure): failure is NonNullable<unknown> => failure !== undefined,
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(
          failures,
          "Coordinated browser session cleanup failed",
        );
    },
    removeProfile: () => removeDirectory(profilePath),
  });

  try {
    throwIfScenarioCancelled(signal);
    browser = await withScenarioCommandDeadline(
      () =>
        launcher.connectOverCDP(coordinated.proxy.endpoint, {
          timeout: commandTimeoutMs,
          artifactsDir,
        }),
      commandTimeoutMs,
      "handshake",
    );
    throwIfScenarioCancelled(signal);
    if (browser.newContext === undefined)
      throw new BrowserObservationError(OPERATION, "protocol_error", {
        detail: "Playwright Chromium connection does not support newContext.",
      });
    const newContext = browser.newContext.bind(browser);
    createdContext = await withScenarioCommandDeadline(
      () =>
        newContext({
          acceptDownloads: false,
          viewport: {
            width: fullScenario.environment.viewport.width,
            height: fullScenario.environment.viewport.height,
          },
          deviceScaleFactor:
            fullScenario.environment.viewport.device_scale_factor,
          locale: fullScenario.environment.locale,
          timezoneId: fullScenario.environment.timezone,
          colorScheme: fullScenario.environment.color_scheme,
          reducedMotion: fullScenario.environment.reduced_motion,
          serviceWorkers: fullScenario.environment.service_workers,
        }),
      commandTimeoutMs,
      "command",
      "Browser.newContext",
    );
    throwIfScenarioCancelled(signal);
    const context = createdContext;
    const page =
      context.pages()[0] ??
      (await withScenarioCommandDeadline(
        () => context.newPage(),
        commandTimeoutMs,
        "command",
        "BrowserContext.newPage",
      ));
    throwIfScenarioCancelled(signal);
    return {
      context: createdContext,
      page,
      browser,
      profilePath,
      storageCdpEndpoint: coordinated.chromeWsEndpoint,
      storageStartupCoordinator: coordinated.proxy.coordinator,
      cleanup,
    };
  } catch (cause: unknown) {
    const lateResource =
      browser === undefined
        ? "browser_connection"
        : createdContext === undefined
          ? "browser_context"
          : "browser_page";
    ownLateScenarioCommand(cause, retainCleanup, lateResource, async () => {
      try {
        await releaseLateScenarioCommand(cause);
      } catch (lateError: unknown) {
        if (
          lateResource !== "browser_connection" &&
          browser?.isConnected() === false
        )
          return;
        throw lateError;
      }
    });
    return await failBrowserOpen(cleanup.cleanupLease, cause, retainCleanup);
  }
};

/** Launch or attach using the caller-selected environment and browser engine. */
export const openPlaywrightScenarioBrowser = async (
  scenario: BrowserScenario,
  environment: Readonly<Record<string, string | undefined>>,
  options: {
    readonly launcher?: ScenarioBrowserLauncher;
    readonly signal?: AbortSignal | undefined;
    readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
    /** The host Chromium launches on; defaults to the running host. */
    readonly platform?: NodeJS.Platform;
    /** Override temporary directory removal in lifecycle tests. */
    readonly removeDirectory?: (path: string) => Promise<void>;
    /** Override coordinated Chromium launcher in unit tests. */
    readonly launchCoordinatedBrowser?: (
      input: CoordinatedChromiumLaunchInput,
    ) => Promise<CoordinatedChromiumInstance>;
  } = {},
): Promise<OpenedScenarioBrowser> => {
  throwIfScenarioCancelled(options.signal);
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const removeDirectory = options.removeDirectory ?? defaultRemoveDirectory;
  // Load Playwright only when a scenario opens; MCP startup stays off its module graph.
  const launcher =
    options.launcher ?? (await import("playwright-core")).chromium;
  const commandTimeoutMs = scenarioCommandTimeoutMs(scenario);
  if (scenario.browser.mode === "connect")
    return openAttachedScenarioBrowser(
      scenario.browser,
      scenario.environment,
      environment,
      platform,
      launcher,
      options.signal,
      options.retainCleanup,
      commandTimeoutMs,
      removeDirectory,
    );

  throwIfScenarioCancelled(options.signal);
  const profilePreparationStartedAt = performance.now();
  const profilePath = await createScenarioTempDirectory(
    environment,
    platform,
    "rea-browser-scenario-",
  );
  const artifactsDir = join(profilePath, "playwright-artifacts");
  const needsStorageCdp =
    scenario.storage.local_storage.length > 0 ||
    scenario.storage.session_storage.length > 0;
  if (needsStorageCdp)
    return openCoordinatedScenarioBrowser({
      scenario: scenario.browser,
      fullScenario: scenario,
      environment,
      platform,
      launcher,
      signal: options.signal,
      retainCleanup: options.retainCleanup,
      commandTimeoutMs,
      profilePath,
      profilePreparationStartedAt,
      artifactsDir,
      removeDirectory,
      launchCoordinatedBrowser:
        options.launchCoordinatedBrowser ?? launchCoordinatedScenarioChromium,
    });

  let context: BrowserContext;
  const executablePath = scenario.browser.executable_path;
  const headless = scenario.browser.headless;
  const chromiumSandbox = chromiumSandboxEnabled(environment, platform);
  let launchStarted = false;
  try {
    await chmod(profilePath, 0o700);
    await mkdir(artifactsDir, { mode: 0o700 });
    const profilePreparationElapsedMs = Math.max(
      0,
      Math.round(performance.now() - profilePreparationStartedAt),
    );
    throwIfScenarioCancelled(options.signal);
    launchStarted = true;
    context = await withScenarioCommandDeadline(
      () =>
        launcher.launchPersistentContext(profilePath, {
          executablePath,
          headless,
          acceptDownloads: false,
          artifactsDir,
          viewport: {
            width: scenario.environment.viewport.width,
            height: scenario.environment.viewport.height,
          },
          deviceScaleFactor: scenario.environment.viewport.device_scale_factor,
          locale: scenario.environment.locale,
          timezoneId: scenario.environment.timezone,
          colorScheme: scenario.environment.color_scheme,
          reducedMotion: scenario.environment.reduced_motion,
          serviceWorkers: scenario.environment.service_workers,
          env: allowedBrowserEnvironment(environment, platform),
          handleSIGHUP: false,
          handleSIGINT: false,
          handleSIGTERM: false,
          timeout: commandTimeoutMs,
          chromiumSandbox,
          // Termux's Chromium cannot create its renderer process through Android's
          // executable boundary and Android lacks a writable /dev/shm.
          args: [
            ...(platform === "android"
              ? ["--single-process", "--disable-dev-shm-usage"]
              : []),
          ],
        }),
      commandTimeoutMs,
      "launch",
      undefined,
      executablePath,
      { profile_preparation_elapsed_ms: profilePreparationElapsedMs },
    );
  } catch (cause: unknown) {
    const cleanup = new AnalysisCleanupLease(async () => {
      await releaseLateScenarioCommand(cause);
      await removeDirectory(profilePath);
    }, ["browser_profile"]);
    // Preserve Playwright's launch diagnostics before the generic provider
    // boundary discards an untyped error. Keep the original cause for late
    // command cleanup and leave typed timeout/cancellation failures intact.
    const primary =
      launchStarted && !(cause instanceof AnalysisError)
        ? new ProviderAdapterError(
            PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
            OPERATION,
            {
              cause,
              userMessage: "The selected browser could not start.",
              remediationAction: chromiumLaunchRemediation(chromiumSandbox),
              diagnostics: {
                executable_path: executablePath,
                startup_error: errorMessage(cause),
              },
            },
          )
        : cause;
    return await failBrowserOpen(cleanup, primary, options.retainCleanup);
  }
  const cleanup = new PlaywrightScenarioBrowserCleanupOwner({
    closeBrowser: async (disconnectAtBoundary) => {
      await disconnectAtBoundary(() => context.close());
    },
    removeProfile: () => removeDirectory(profilePath),
  });
  try {
    throwIfScenarioCancelled(options.signal);
    const browser = context.browser();
    if (browser === null)
      throw new BrowserObservationError(OPERATION, "protocol_error");
    const page = context.pages()[0] ?? (await context.newPage());
    throwIfScenarioCancelled(options.signal);
    return {
      context,
      page,
      browser,
      profilePath,
      cleanup,
    };
  } catch (cause: unknown) {
    const recovery = cleanup.cleanupLease;
    return await failBrowserOpen(recovery, cause, options.retainCleanup);
  }
};

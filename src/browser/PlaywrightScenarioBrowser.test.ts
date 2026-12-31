import { EventEmitter } from "node:events";
import { browserObservationEndpointSchema } from "../domain/browserObservation.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
  onTestFinished,
} from "vitest";
import {
  mkdir,
  mkdtemp,
  writeFile,
  rm,
  access,
  symlink,
  realpath,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  observeOutcome,
  phaseGate,
} from "../../tests/support/lifecycleHarness.js";
import type {
  Browser,
  BrowserContext,
  CDPSession,
  Page,
} from "playwright-core";

import {
  CDP_CLEANUP_GRACE_MS,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
} from "../domain/browserDeadline.js";
import { browserScenarioSchema } from "../domain/browserScenario.js";
import {
  releaseLateScenarioCommand,
  withScenarioCommandDeadline,
} from "./ScenarioCommandDeadline.js";
import { PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS } from "./PlaywrightExecutionBoundary.js";
import { isRecord } from "../kernel/isRecord.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { createCoordinatedClose } from "./PlaywrightScenarioStartupProxy.js";
import {
  attachedScenarioLeaseKey,
  failBrowserOpen,
  openPlaywrightScenarioBrowser,
  PlaywrightScenarioBrowserCleanupOwner,
} from "./PlaywrightScenarioBrowser.js";
import {
  SCENARIO_PROFILE_OWNER_FILE,
  SCENARIO_PROFILE_PREFIX,
  observeScenarioOwnerIdentity,
  writeScenarioProfileOwner,
} from "./ScenarioProfileReclamation.js";
import type { CoordinatedChromiumInstance } from "./PlaywrightScenarioStartupProxy.js";

let testTempRoot: string | undefined;

beforeAll(async () => {
  testTempRoot = await realpath(
    await mkdtemp(join(tmpdir(), "rea-browser-test-")),
  );
});

beforeEach(() => {
  vi.stubEnv("TMPDIR", testTempRoot!);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  if (testTempRoot !== undefined)
    await rm(testTempRoot, { recursive: true, force: true });
});

it("locks one attached browser for spellings that discover the same endpoint", () => {
  const key = (endpoint: string, targetId: string) =>
    attachedScenarioLeaseKey(
      browserObservationEndpointSchema.parse(endpoint),
      targetId,
    );
  expect(key("http://127.0.0.1:9222", "page-1")).toBe(
    key("http://127.0.0.1:9222/", "page-1"),
  );
  expect(key("http://127.0.0.1:9222", "page-1")).toBe(
    key("ws://127.0.0.1:9222/devtools/browser/abc", "page-1"),
  );
  expect(key("http://127.0.0.1:9222", "page-1")).not.toBe(
    key("http://127.0.0.1:9222", "page-2"),
  );
  expect(key("http://127.0.0.1:9222", "page-1")).not.toBe(
    key("http://127.0.0.1:9223", "page-1"),
  );
});

const launchScenario = browserScenarioSchema.parse({
  browser: { mode: "launch", executable_path: process.execPath },
  start_url: { url: "https://example.test" },
  actions: [{ step_id: "settle", action: "wait_for_timeout", duration_ms: 1 }],
});

const rejectedLaunch = async (
  scenario = launchScenario,
  {
    environment = {},
    platform,
    onLaunch,
    cause = new Error("launch boundary reached"),
  }: {
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly platform?: NodeJS.Platform;
    readonly onLaunch?: (profile: string) => Promise<void>;
    readonly cause?: Error;
  } = {},
) => {
  const launchPersistentContext = vi
    .fn<typeof import("playwright-core").chromium.launchPersistentContext>()
    .mockImplementation(async (profile) => {
      await onLaunch?.(profile);
      throw cause;
    });
  const result = await openPlaywrightScenarioBrowser(scenario, environment, {
    launcher: {
      launchPersistentContext,
      connectOverCDP: async () => {
        throw new Error("Unexpected connection");
      },
    },
    ...(platform === undefined ? {} : { platform }),
  }).then(
    (opened) => ({ opened }),
    (failure: unknown) => ({ failure }),
  );
  if ("opened" in result) {
    await result.opened.cleanup.close();
    throw new Error("Expected browser startup failure");
  }
  expect(launchPersistentContext).toHaveBeenCalledOnce();
  const [profile, options] = launchPersistentContext.mock.calls[0]!;
  return { failure: result.failure, profile, options };
};

it.each([
  { platform: "win32", systemRootKey: "SYSTEMROOT" },
  { platform: "linux", systemRootKey: "SystemRoot" },
] as const)(
  "passes the selected environment to the $platform browser launch boundary",
  async ({ platform, systemRootKey }) => {
    vi.stubEnv("LANG", "ambient-language");
    const selected = snapshotEnvironment(
      {
        LANG: "selected-language",
        PATH: "/selected/bin",
        SystemRoot: "C:/WINDOWS",
        REA_PRIVATE_VALUE: "not-a-launch-setting",
      },
      platform,
    );
    const { failure, options } = await rejectedLaunch(launchScenario, {
      environment: selected,
      platform,
    });
    expect(failure).toMatchObject({
      diagnostics: { startup_error: "launch boundary reached" },
    });
    expect(options?.env).toEqual({
      LANG: "selected-language",
      PATH: "/selected/bin",
      [systemRootKey]: "C:/WINDOWS",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "passes the caller-selected symlink-parent executable to the launch boundary",
  async () => {
    const root = await createTestTempDirectory("rea-browser-caller-path-");
    await mkdir(join(root, "real/inner"), { recursive: true });
    await symlink(join(root, "real/inner"), join(root, "link"));
    const selected = absoluteCallerPath("link/../browser", { cwd: root });
    const { options } = await rejectedLaunch(
      browserScenarioSchema.parse({
        ...launchScenario,
        browser: { mode: "launch", executable_path: selected },
      }),
    );
    expect(options?.executablePath).toBe(`${root}/link/../browser`);
  },
);

it("keeps Termux execution support when launching Chromium on Android", async () => {
  vi.stubEnv("PREFIX", "/ambient/termux");
  const prefixRoot = await createTestTempDirectory("rea-android-termux-");
  const prefixTmp = join(prefixRoot, "tmp");
  await mkdir(prefixTmp, { recursive: true });
  const { profile, options } = await rejectedLaunch(launchScenario, {
    platform: "android",
    environment: {
      LANG: "selected-language",
      PREFIX: prefixRoot,
    },
  });
  expect(profile.startsWith(prefixTmp)).toBe(true);
  expect(options?.chromiumSandbox).toBe(false);
  expect(options?.args).toEqual([
    "--single-process",
    "--disable-dev-shm-usage",
  ]);
  expect(options?.artifactsDir).toBe(join(profile, "playwright-artifacts"));
  expect(options?.env).toEqual({
    LANG: "selected-language",
    TMPDIR: `${prefixRoot}/tmp`,
    LD_PRELOAD: `${prefixRoot}/lib/libtermux-exec.so`,
    TERMUX_EXEC__PROC_SELF_EXE: process.execPath,
  });
  await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("places Android profiles and Playwright artifacts under caller TMPDIR or Termux PREFIX/tmp", async () => {
  const explicitTmp = await createTestTempDirectory("rea-android-tmpdir-");
  const prefixRoot = await createTestTempDirectory("rea-android-prefix-");
  const prefixTmp = join(prefixRoot, "tmp");
  await mkdir(prefixTmp, { recursive: true });
  const withTmpdir = await rejectedLaunch(launchScenario, {
    platform: "android",
    environment: {
      TMPDIR: `  ${explicitTmp}  `,
      PREFIX: `${prefixRoot}///`,
    },
  });
  expect(withTmpdir.profile.startsWith(explicitTmp)).toBe(true);
  expect(withTmpdir.options?.artifactsDir).toBe(
    join(withTmpdir.profile, "playwright-artifacts"),
  );
  expect(withTmpdir.options?.env?.TMPDIR).toBe(explicitTmp);
  expect(withTmpdir.options?.env?.LD_PRELOAD).toBe(
    `${prefixRoot}/lib/libtermux-exec.so`,
  );
  await expect(access(withTmpdir.profile)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const withBlankTmpdirAndPrefix = await rejectedLaunch(launchScenario, {
    platform: "android",
    environment: {
      TMPDIR: "   ",
      PREFIX: `${prefixRoot}///`,
    },
  });
  expect(withBlankTmpdirAndPrefix.profile.startsWith(prefixTmp)).toBe(true);
  expect(withBlankTmpdirAndPrefix.options?.artifactsDir).toBe(
    join(withBlankTmpdirAndPrefix.profile, "playwright-artifacts"),
  );
  expect(withBlankTmpdirAndPrefix.options?.env?.TMPDIR).toBe(
    `${prefixRoot}/tmp`,
  );
  expect(withBlankTmpdirAndPrefix.options?.env?.LD_PRELOAD).toBe(
    `${prefixRoot}/lib/libtermux-exec.so`,
  );
  await expect(access(withBlankTmpdirAndPrefix.profile)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const withBlankPrefixOnly = await rejectedLaunch(launchScenario, {
    platform: "android",
    environment: {
      TMPDIR: explicitTmp,
      PREFIX: "   ",
    },
  });
  expect(withBlankPrefixOnly.profile.startsWith(explicitTmp)).toBe(true);
  expect(withBlankPrefixOnly.options?.env?.LD_PRELOAD).toBeUndefined();
  await expect(access(withBlankPrefixOnly.profile)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const nonAndroid = await rejectedLaunch(launchScenario, {
    platform: "linux",
    environment: {
      TMPDIR: explicitTmp,
      PREFIX: prefixRoot,
    },
  });
  expect(
    basename(nonAndroid.profile).startsWith(
      `rea-browser-scenario-${process.pid}-`,
    ),
  ).toBe(true);
  expect(nonAndroid.profile.startsWith(explicitTmp)).toBe(false);
  expect(nonAndroid.profile.startsWith(prefixTmp)).toBe(false);
  expect(nonAndroid.options?.artifactsDir).toBe(
    join(nonAndroid.profile, "playwright-artifacts"),
  );
  expect(nonAndroid.options?.args).toEqual([]);
});

it("supplies and cleans up an Android artifactsDir for connectOverCDP", async () => {
  const explicitTmp = await createTestTempDirectory("rea-android-cdp-tmp-");
  const connectScenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page-android",
    },
    start_url: { url: "https://example.test" },
    actions: [
      { step_id: "settle", action: "wait_for_timeout", duration_ms: 1 },
    ],
  });
  let observedFailureArtifactsDir: string | undefined;
  let observedSuccessArtifactsDir: string | undefined;
  const connectOverCDPFail = vi.fn(
    async (_endpoint: string, options?: { artifactsDir?: string }) => {
      observedFailureArtifactsDir = options?.artifactsDir;
      await expect(access(options!.artifactsDir!)).resolves.toBeUndefined();
      throw new Error("cdp handshake failed");
    },
  );
  const page = {
    url: () => "https://example.test",
    emulateMedia: async () => undefined,
    setViewportSize: async () => undefined,
    bringToFront: async () => undefined,
  } as unknown as Page;
  const closeBrowser = vi.fn(async () => undefined);
  const connectOverCDPSuccess = vi.fn(
    async (_endpoint: string, options?: { artifactsDir?: string }) => {
      observedSuccessArtifactsDir = options?.artifactsDir;
      await expect(access(options!.artifactsDir!)).resolves.toBeUndefined();
      return {
        contexts: () => [
          {
            pages: () => [page],
            newCDPSession: async () =>
              Object.assign(new EventEmitter(), {
                send: async () => ({
                  targetInfo: { targetId: "page-android" },
                }),
                detach: async () => undefined,
              }) as unknown as CDPSession,
          } as unknown as BrowserContext,
        ],
        close: closeBrowser,
        isConnected: () => true,
        version: () => "fixture",
      } as unknown as Browser;
    },
  );
  await expect(
    openPlaywrightScenarioBrowser(
      connectScenario,
      { TMPDIR: explicitTmp },
      {
        platform: "android",
        launcher: {
          launchPersistentContext: vi.fn(),
          connectOverCDP: connectOverCDPFail,
        },
      },
    ),
  ).rejects.toThrow("cdp handshake failed");
  expect(observedFailureArtifactsDir).toBeDefined();
  expect(observedFailureArtifactsDir!.startsWith(explicitTmp)).toBe(true);
  await expect(access(observedFailureArtifactsDir!)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const opened = await openPlaywrightScenarioBrowser(
    connectScenario,
    { TMPDIR: explicitTmp },
    {
      platform: "android",
      launcher: {
        launchPersistentContext: vi.fn(),
        connectOverCDP: connectOverCDPSuccess,
      },
    },
  );
  expect(observedSuccessArtifactsDir).toBeDefined();
  expect(observedSuccessArtifactsDir!.startsWith(explicitTmp)).toBe(true);
  await expect(access(observedSuccessArtifactsDir!)).resolves.toBeUndefined();
  await opened.cleanup.close();
  expect(closeBrowser).toHaveBeenCalledTimes(1);
  await expect(access(observedSuccessArtifactsDir!)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("does not launch a browser for an already-cancelled opening", async () => {
  const controller = new AbortController();
  const reason = { caller: "cancelled before browser acquisition" };
  controller.abort(reason);
  const launch = vi.fn(async () => {
    throw new Error("unexpected launch after cancellation");
  });
  await expect(
    openPlaywrightScenarioBrowser(
      launchScenario,
      {},
      {
        signal: controller.signal,
        launcher: {
          launchPersistentContext: launch,
          connectOverCDP: async () => {
            throw new Error("Unexpected connection");
          },
        },
      },
    ),
  ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
  expect(launch).not.toHaveBeenCalled();
});

it.each([false, true])(
  "admits a late launch only while its caller is active (cancelled: %s)",
  async (cancelled) => {
    const controller = new AbortController();
    const reason = { caller: "cancelled during browser launch" };
    const launch = phaseGate<void, BrowserContext>();
    let profile = "";
    const close = vi.fn(async () => undefined);
    const newPage = vi.fn(async () => ({}) as Page);
    const launching = openPlaywrightScenarioBrowser(
      launchScenario,
      {},
      {
        signal: controller.signal,
        launcher: {
          launchPersistentContext: (directory) => {
            profile = directory;
            return launch.hold();
          },
          connectOverCDP: async () => {
            throw new Error("Unexpected connection");
          },
        },
      },
    );
    const opening = observeOutcome(launching);
    const context = {
      close,
      browser: () => ({}) as Browser,
      pages: () => [],
      newPage,
    } as unknown as BrowserContext;
    try {
      await launch.reached(opening, "browser launch");
      if (cancelled) controller.abort(reason);
      launch.release(context);
      const result = await opening;
      if (result.ok) {
        try {
          expect(cancelled).toBe(false);
          expect(newPage).toHaveBeenCalledOnce();
          expect(close).not.toHaveBeenCalled();
          expect(result.value.profilePath).toBe(profile);
        } finally {
          await result.value.cleanup.close();
        }
      } else {
        expect(cancelled).toBe(true);
        expect(result.cause).toMatchObject({ reason: "cancelled" });
        if (!(result.cause instanceof AnalysisError))
          throw new Error("Expected typed cancellation");
        expect(result.cause.cause).toBe(reason);
        expect(newPage).not.toHaveBeenCalled();
      }
      expect(close).toHaveBeenCalledOnce();
      await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      controller.abort(reason);
      launch.release(context);
      const outcome = await opening;
      if (outcome.ok) await outcome.value.cleanup.close();
    }
  },
);

it.each([
  { environment: {}, sandbox: true },
  { environment: { REA_BROWSER_NO_SANDBOX: "false" }, sandbox: true },
  { environment: { REA_BROWSER_NO_SANDBOX: "1" }, sandbox: true },
  { environment: { REA_BROWSER_NO_SANDBOX: "true" }, sandbox: false },
])(
  "launches Chromium with sandbox $sandbox for $environment",
  async ({ environment, sandbox }) => {
    const { failure, options } = await rejectedLaunch(launchScenario, {
      platform: "linux",
      environment,
    });
    expect(failure).toMatchObject({
      diagnostics: { startup_error: "launch boundary reached" },
      remediationAction: sandbox
        ? expect.stringContaining("REA_BROWSER_NO_SANDBOX=true")
        : "Review the selected executable and startup diagnostics, then correct the launch configuration before retrying.",
    });
    expect(options?.chromiumSandbox).toBe(sandbox);
    expect(options?.args).toEqual([]);
    expect(options?.env).toEqual({});
  },
);

it("waits for bounded event finalization and owned browser teardown", async () => {
  vi.useFakeTimers();
  try {
    const closeBrowser = vi.fn(
      () => new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    );
    const removeProfile = vi.fn(async () => undefined);
    const cleanup = new PlaywrightScenarioBrowserCleanupOwner({
      closeBrowser,
      removeProfile,
    });
    const finished = cleanup
      .close(() => new Promise<void>((resolve) => setTimeout(resolve, 4_500)))
      .then(
        () => ({ ok: true }),
        (cause: unknown) => ({ ok: false, cause }),
      );
    await vi.advanceTimersByTimeAsync(4_500);
    expect(removeProfile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await finished).toEqual({ ok: true });
    expect(cleanup.browserClosed).toBe(true);
    expect(closeBrowser).toHaveBeenCalledOnce();
    expect(removeProfile).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps attached-target ownership after the cleanup response timeout", async () => {
  const browserClose = phaseGate();
  vi.useFakeTimers();
  try {
    const settled: boolean[] = [];
    const cleanup = new PlaywrightScenarioBrowserCleanupOwner({
      closeBrowser: async (disconnectAtBoundary) => {
        const closed = browserClose.hold();
        await disconnectAtBoundary(() => closed);
      },
      removeProfile: undefined,
      onSettled: (browserClosed) => settled.push(browserClosed),
    });
    const response = observeOutcome(cleanup.close());
    const reported = vi.fn();
    void response.then(reported);
    await browserClose.reached(response, "browser close");
    await vi.advanceTimersByTimeAsync(
      PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS - 1,
    );
    expect(reported).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reported).toHaveBeenCalledOnce();
    const result = await response;
    if (result.ok) throw new Error("Expected a cleanup timeout");
    expect(result.cause).toMatchObject({
      reason: "cleanup_failed",
      cleanup: { reason: expect.stringContaining("timed out") },
      cleanupIncomplete: true,
      cleanupResources: ["browser_transport"],
    });
    expect(settled).toEqual([]);

    const retry = cleanup.close();
    browserClose.release();
    await retry;
    expect(settled).toEqual([true]);
    expect(result.cause).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
  } finally {
    browserClose.release();
    vi.useRealTimers();
  }
});

it.each(["handshake", "target discovery"] as const)(
  "closes the attached browser on cancellation during $0",
  async (stage) => {
    const caller = new AbortController();
    const reason = new Error(`cancel during ${stage}`);
    const handshake = phaseGate();
    const browser = {
      close: vi.fn(async () => undefined),
      contexts: vi.fn(() => {
        caller.abort(reason);
        return [];
      }),
      isConnected: () => true,
      version: () => "fixture",
    };
    const scenario = browserScenarioSchema.parse({
      browser: {
        mode: "connect",
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: "page-1",
      },
      start_url: { url: "https://example.test" },
      actions: scenarioActions,
    });
    const opening = openPlaywrightScenarioBrowser(
      scenario,
      {},
      {
        signal: caller.signal,
        launcher: {
          connectOverCDP: async () => {
            if (stage === "handshake") await handshake.hold();
            return browser;
          },
          launchPersistentContext: async () => {
            throw new Error("Unexpected launch");
          },
        },
      },
    );
    try {
      if (stage === "handshake") {
        await handshake.reached(opening, "browser handshake");
        caller.abort(reason);
        handshake.release();
      }
      await expect(opening).rejects.toMatchObject(
        stage === "handshake"
          ? {
              _tag: "BrowserObservationError",
              reason: "cancelled",
              cause: reason,
            }
          : { _tag: "AnalysisCancelledError", cause: reason },
      );
      expect(browser.contexts).toHaveBeenCalledTimes(
        stage === "handshake" ? 0 : 1,
      );
      expect(browser.close).toHaveBeenCalledOnce();
    } finally {
      caller.abort(reason);
      handshake.release();
      const opened = await opening.catch(() => undefined);
      await opened?.cleanup.close();
    }
  },
);

const attachedBrowserFixture = (
  callbacks: {
    readonly send?: (method: string, parameters?: unknown) => Promise<unknown>;
    readonly emulateMedia?: (
      options: Parameters<Page["emulateMedia"]>[0],
    ) => Promise<void>;
    readonly detach?: () => Promise<void>;
    readonly closeBrowser?: () => Promise<void>;
    readonly isTargetClosed?: () => boolean;
    readonly isBrowserConnected?: () => boolean;
  } = {},
  commandTimeoutMs?: number,
) => {
  const discoverySession = Object.assign(new EventEmitter(), {
    send: vi.fn(async () => ({ targetInfo: { targetId: "page-1" } })),
    detach: vi.fn(async () => undefined),
  });
  const environmentSession = Object.assign(new EventEmitter(), {
    send: vi.fn(
      async (method: string, parameters?: unknown) =>
        (await callbacks.send?.(method, parameters)) ?? {},
    ),
    detach: vi.fn(callbacks.detach ?? (async () => undefined)),
  });
  const page = {
    emulateMedia: vi.fn(callbacks.emulateMedia ?? (async () => undefined)),
    isClosed: vi.fn(callbacks.isTargetClosed ?? (() => false)),
  };
  const context = {
    pages: () => [page],
    newCDPSession: vi
      .fn()
      .mockResolvedValueOnce(discoverySession)
      .mockResolvedValueOnce(environmentSession),
  } as unknown as BrowserContext;
  const browser = {
    close: vi.fn(callbacks.closeBrowser ?? (async () => undefined)),
    contexts: () => [context],
    isConnected: vi.fn(callbacks.isBrowserConnected ?? (() => true)),
    version: () => "fixture",
  };
  const scenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page-1",
    },
    start_url: { url: "https://example.test" },
    actions: [{ step_id: "wait", action: "wait_for_timeout", duration_ms: 1 }],
    ...(commandTimeoutMs === undefined
      ? {}
      : { command_timeout_ms: commandTimeoutMs }),
  });
  const connectOverCDP = vi.fn(async () => browser);
  return {
    browser,
    connectOverCDP,
    environmentSession,
    page,
    open: (signal?: AbortSignal) =>
      openPlaywrightScenarioBrowser(
        scenario,
        {},
        {
          launcher: {
            connectOverCDP,
            launchPersistentContext: async () => {
              throw new Error("Unexpected launch");
            },
          },
          signal,
        },
      ),
  };
};

const resetOrder = [
  "focus",
  "timezone",
  "locale",
  "device-metrics",
  "media",
] as const;
const attachedCleanupFixture = (
  record: (step: (typeof resetOrder)[number] | "session" | "browser") => void,
) =>
  attachedBrowserFixture({
    send: async (method, parameters) => {
      if (method === "Emulation.clearDeviceMetricsOverride")
        record("device-metrics");
      if (!isRecord(parameters)) return;
      if (
        method === "Emulation.setFocusEmulationEnabled" &&
        parameters.enabled === false
      )
        record("focus");
      if (
        method === "Emulation.setTimezoneOverride" &&
        parameters.timezoneId === ""
      )
        record("timezone");
      if (method === "Emulation.setLocaleOverride" && parameters.locale === "")
        record("locale");
    },
    emulateMedia: async (options) => {
      if (options?.colorScheme === null) record("media");
    },
    detach: async () => record("session"),
    closeBrowser: async () => record("browser"),
  });

it("restores its environment overrides before releasing an attached browser", async () => {
  const cleanupOrder: string[] = [];
  const fixture = attachedCleanupFixture((step) => cleanupOrder.push(step));
  const opened = await fixture.open();
  await opened.cleanup.close();

  expect(fixture.environmentSession.send).toHaveBeenCalledWith(
    "Emulation.setLocaleOverride",
    { locale: "en-US" },
  );
  expect(fixture.environmentSession.send).toHaveBeenCalledWith(
    "Emulation.setLocaleOverride",
    { locale: "" },
  );
  expect(fixture.environmentSession.send).toHaveBeenCalledWith(
    "Emulation.setTimezoneOverride",
    { timezoneId: "" },
  );
  expect(fixture.environmentSession.send).toHaveBeenCalledWith(
    "Emulation.clearDeviceMetricsOverride",
    undefined,
  );
  expect(fixture.page.emulateMedia).toHaveBeenLastCalledWith({
    colorScheme: null,
    reducedMotion: null,
  });
  expect(fixture.environmentSession.detach).toHaveBeenCalledOnce();
  expect(fixture.browser.close).toHaveBeenCalledOnce();
  expect(cleanupOrder).toEqual([...resetOrder, "session", "browser"]);
});

it.each([undefined, null, new Error("detach failed")])(
  "retains detach rejection %s before a failed browser disconnect",
  async (cause) => {
    const disconnect = new Error("disconnect failed");
    const detach = vi.fn(async () => undefined).mockRejectedValueOnce(cause);
    const closeBrowser = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(disconnect);
    const fixture = attachedBrowserFixture({ detach, closeBrowser });
    const opened = await fixture.open();
    try {
      const result = await observeOutcome(opened.cleanup.release());
      if (result.ok || !(result.cause instanceof AggregateError))
        throw new Error("Expected both cleanup failures");
      expect(result.cause.errors).toStrictEqual([cause, disconnect]);
      expect(opened.cleanup.cleanupResources).toEqual(["browser_transport"]);
    } finally {
      await opened.cleanup.close();
    }
    expect(detach).toHaveBeenCalledTimes(2);
    expect(closeBrowser).toHaveBeenCalledTimes(2);
    expect(opened.cleanup.cleanupResources).toEqual([]);
  },
);

it("checks a late stop after attached restoration and before transport disconnect", async () => {
  const restoration = phaseGate();
  const order: string[] = [];
  const fixture = attachedBrowserFixture({
    send: async (method, parameters) => {
      if (
        method === "Emulation.setTimezoneOverride" &&
        (parameters as { timezoneId?: string }).timezoneId === ""
      ) {
        order.push("restore-started");
        await restoration.hold();
        order.push("restore-finished");
      }
    },
    closeBrowser: async () => {
      order.push("browser-disconnected");
    },
  });
  const opened = await fixture.open();
  let revision = 0;
  const release = opened.cleanup.release(undefined, {
    get revision() {
      return revision;
    },
    async run() {
      order.push(`gate:${revision}`);
    },
  });

  try {
    await restoration.reached(release, "browser restoration");
    revision += 1;
    restoration.release();
    await release;
  } finally {
    restoration.release();
    await release.catch(() => undefined);
  }

  expect(order).toEqual([
    "restore-started",
    "restore-finished",
    "gate:1",
    "browser-disconnected",
  ]);
});

it.each(resetOrder)(
  "retries only the failed %s reset before releasing an attached browser",
  async (mutation) => {
    const order: string[] = [];
    const fixture = attachedCleanupFixture((step) => {
      const first = !order.includes(step);
      order.push(step);
      if (first && step === mutation) throw new Error("reset interrupted");
    });
    const opened = await fixture.open();

    await expect(opened.cleanup.close()).rejects.toMatchObject({
      reason: "cleanup_failed",
      cleanup: { reason: "reset interrupted" },
    });
    expect(order).toEqual(resetOrder);
    expect(fixture.browser.close).not.toHaveBeenCalled();
    expect(fixture.environmentSession.detach).not.toHaveBeenCalled();

    await opened.cleanup.close();
    expect(order).toEqual([...resetOrder, mutation, "session", "browser"]);
    expect(fixture.environmentSession.detach).toHaveBeenCalledOnce();
    expect(fixture.browser.close).toHaveBeenCalledOnce();
  },
);

it.each(["rejected", "malformed acknowledgement"] as const)(
  "restores only acquired overrides when locale application returns %s",
  async (outcome) => {
    const localeFailure = new Error("caller already owns locale");
    const fixture = attachedBrowserFixture({
      send: async (method, parameters) => {
        if (
          method !== "Emulation.setLocaleOverride" ||
          (parameters as { locale?: string }).locale !== "en-US"
        )
          return;
        if (outcome === "rejected") throw localeFailure;
        return "applied";
      },
    });
    const result = await fixture.open().then(
      (opened) => ({ opened }),
      (failure: unknown) => ({ failure }),
    );
    if ("opened" in result) {
      await result.opened.cleanup.close();
      throw new Error("Expected locale acquisition failure");
    }
    const { failure } = result;
    if (outcome === "rejected") expect(failure).toBe(localeFailure);
    else expect(failure).toMatchObject({ reason: "protocol_error" });
    expect(fixture.environmentSession.send.mock.calls.slice(2)).toEqual(
      outcome === "rejected"
        ? [["Emulation.clearDeviceMetricsOverride", undefined]]
        : [
            ["Emulation.setLocaleOverride", { locale: "" }],
            ["Emulation.clearDeviceMetricsOverride", undefined],
          ],
    );
    expect(fixture.environmentSession.detach).toHaveBeenCalledOnce();
    expect(fixture.browser.close).toHaveBeenCalledOnce();
  },
);

it.each([
  {
    mutation: "locale",
    method: "Emulation.setLocaleOverride",
    stop: "cancellation",
  },
  { mutation: "media", method: "Emulation.setEmulatedMedia", stop: "deadline" },
  {
    mutation: "focus",
    method: "Emulation.setFocusEmulationEnabled",
    stop: "deadline",
  },
] as const)(
  "joins a pending $mutation acknowledgement after $stop before restoring it",
  async ({ mutation, method, stop }) => {
    const pending = phaseGate();
    const progress: string[] = [];
    const restoreOrHold = async (reset: boolean) => {
      if (reset) progress.push("restored");
      else {
        await pending.hold();
        progress.push("acknowledged");
      }
    };
    const fixture = attachedBrowserFixture(
      {
        send: async (command, parameters) => {
          if (command !== method) return;
          const options = parameters as { locale?: string; enabled?: boolean };
          await restoreOrHold(
            options.locale === "" || options.enabled === false,
          );
        },
        emulateMedia: async (options) => {
          if (mutation === "media")
            await restoreOrHold(options?.colorScheme === null);
        },
        detach: async () => {
          progress.push("detached");
        },
        closeBrowser: async () => {
          progress.push("disconnected");
        },
      },
      40,
    );
    vi.useFakeTimers();
    const caller = new AbortController();
    const reason = new Error("cancel while applying locale");
    const observed = vi.fn();
    const opening = fixture.open(caller.signal);
    void opening.then(observed, observed);
    try {
      await pending.reached(opening, method);
      if (stop === "cancellation") caller.abort(reason);
      await vi.advanceTimersByTimeAsync(stop === "deadline" ? 40 : 0);
      expect(observed).not.toHaveBeenCalled();
      expect(progress).toEqual([]);

      pending.release();
      const failure = await opening.catch((cause: unknown) => cause);
      if (stop === "deadline")
        expect(failure).toMatchObject({
          reason: "timeout",
          diagnostics: { phase: "command", command_timeout_ms: 40, method },
        });
      else {
        expect(failure).toBeInstanceOf(AnalysisCancelledError);
        expect(failure).toHaveProperty("cause", reason);
      }
      expect(progress).toEqual([
        "acknowledged",
        "restored",
        "detached",
        "disconnected",
      ]);
      const commands = fixture.environmentSession.send.mock.calls.map(
        ([name]) => name,
      );
      expect(
        commands.filter(
          (name) => name === "Emulation.clearDeviceMetricsOverride",
        ),
      ).toHaveLength(mutation === "media" ? 0 : 1);
      if (mutation === "locale")
        expect(commands).not.toContain("Emulation.setTimezoneOverride");
    } finally {
      caller.abort(reason);
      pending.release();
      try {
        const opened = await opening.catch(() => undefined);
        await opened?.cleanup.close();
      } finally {
        vi.useRealTimers();
      }
    }
  },
);

it.each(["target destroyed", "browser disconnected"] as const)(
  "releases attached ownership once the %s",
  async (loss) => {
    let lost = false;
    const fixture = attachedBrowserFixture({
      send: async (method, parameters) => {
        if (
          lost &&
          method === "Emulation.setTimezoneOverride" &&
          (parameters as { timezoneId?: string }).timezoneId === ""
        )
          throw new Error(loss);
      },
      isTargetClosed: () => lost && loss === "target destroyed",
      isBrowserConnected: () => !lost || loss !== "browser disconnected",
    });
    const opened = await fixture.open();
    try {
      lost = true;
      await opened.cleanup.close();
      expect(opened.cleanup.cleanupResources).toEqual([]);
      expect(fixture.browser.close).toHaveBeenCalledTimes(
        loss === "target destroyed" ? 1 : 0,
      );
    } finally {
      lost = false;
      await opened.cleanup.close();
    }
  },
);

it("cancels same-target queued connection before acquiring a browser", async () => {
  const makeScenario = (targetId: string) =>
    browserScenarioSchema.parse({
      browser: {
        mode: "connect",
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: targetId,
      },
      start_url: { url: "https://example.test" },
      actions: [
        {
          step_id: "wait",
          action: "wait_for_timeout",
          duration_ms: 1,
        },
      ],
    });
  const firstConnection = phaseGate<void, never>();
  const endpoints: string[] = [];
  const connectOverCDP = vi.fn((endpoint: string) => {
    endpoints.push(endpoint);
    if (endpoints.length === 1) return firstConnection.hold();
    return Promise.reject(new Error("connection failed"));
  });
  const launchPersistentContext = vi.fn(async () => {
    throw new Error("launch boundary reached");
  });
  const launcher = { connectOverCDP, launchPersistentContext };
  const environment = {};
  const first = openPlaywrightScenarioBrowser(
    makeScenario("page-1"),
    environment,
    { launcher },
  );
  const firstRefusal = new Error("first connection failed");
  try {
    await firstConnection.reached(first, "first CDP connection");
    expect(connectOverCDP).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const removeAbort = vi.spyOn(controller.signal, "removeEventListener");
    const queued = openPlaywrightScenarioBrowser(
      makeScenario("page-1"),
      environment,
      { launcher, signal: controller.signal },
    );
    const reason = new Error("cancel queued attach");
    controller.abort(reason);
    await expect(queued).rejects.toMatchObject({
      _tag: "BrowserObservationError",
      reason: "cancelled",
      cause: reason,
    });
    expect(connectOverCDP).toHaveBeenCalledTimes(1);
    expect(removeAbort).toHaveBeenCalledWith("abort", expect.any(Function));

    await expect(
      openPlaywrightScenarioBrowser(makeScenario("page-2"), environment, {
        launcher,
      }),
    ).rejects.toThrow("connection failed");
    expect(connectOverCDP).toHaveBeenCalledTimes(2);

    await expect(
      openPlaywrightScenarioBrowser(launchScenario, environment, { launcher }),
    ).rejects.toMatchObject({
      diagnostics: { startup_error: "launch boundary reached" },
    });
    expect(launchPersistentContext).toHaveBeenCalledTimes(1);

    firstConnection.reject(firstRefusal);
    await expect(first).rejects.toThrow("first connection failed");
    await expect(
      openPlaywrightScenarioBrowser(makeScenario("page-1"), environment, {
        launcher,
      }),
    ).rejects.toThrow("connection failed");
    expect(connectOverCDP).toHaveBeenCalledTimes(3);
  } finally {
    firstConnection.reject(firstRefusal);
    await first.catch(() => undefined);
  }
});

it("keeps the next attachment exclusive while retrying an earlier disconnect", async () => {
  const retry = vi.fn(async () => undefined);
  const disconnect = vi
    .fn(retry)
    .mockRejectedValueOnce(new Error("disconnect failed"));
  const first = await attachedBrowserFixture({
    closeBrowser: disconnect,
  }).open();
  await expect(first.cleanup.close()).rejects.toMatchObject({
    reason: "cleanup_failed",
  });

  const releaseSecond = vi.fn(async () => undefined);
  const second = attachedBrowserFixture({ closeBrowser: releaseSecond });
  const third = attachedBrowserFixture();
  const use = async (fixture: ReturnType<typeof attachedBrowserFixture>) => {
    const opened = await fixture.open();
    await opened.cleanup.close();
  };
  await Promise.all([use(second), use(third)]);

  expect(disconnect).toHaveBeenCalledTimes(2);
  expect(retry).toHaveBeenCalledBefore(second.connectOverCDP);
  expect(releaseSecond).toHaveBeenCalledBefore(third.connectOverCDP);
});

it("serializes concurrent attach across loopback spellings of one browser", async () => {
  const open = (endpoint: string) =>
    openPlaywrightScenarioBrowser(
      browserScenarioSchema.parse({
        browser: {
          mode: "connect",
          cdp_endpoint: endpoint,
          target_id: "page-1",
        },
        start_url: { url: "https://example.test" },
        actions: scenarioActions,
      }),
      {},
      { launcher },
    );
  const firstConnection = phaseGate<
    void,
    Pick<Browser, "contexts" | "close" | "isConnected" | "version">
  >();
  const firstClose = phaseGate();
  const secondFailure = new Error("second connection failed");
  const order: string[] = [];
  const launcher = {
    connectOverCDP: async (endpoint: string) => {
      order.push(endpoint);
      if (endpoint === "http://127.0.0.1:9222") return firstConnection.hold();
      throw secondFailure;
    },
    launchPersistentContext: async () => {
      throw new Error("Unexpected launch");
    },
  };

  const first = open("http://127.0.0.1:9222");
  await firstConnection.reached(first, "first CDP connection");
  const outcomes = Promise.allSettled([first, open("http://[::1]:9222")]);

  firstConnection.release({
    close: async () => {
      await firstClose.hold();
      order.push("first transport closed");
    },
    contexts: () => [],
    isConnected: () => true,
    version: () => "fixture",
  });
  let settled: Awaited<typeof outcomes>;
  try {
    await firstClose.reached(first, "first transport close");
  } finally {
    firstClose.release();
    settled = await outcomes;
  }

  expect(settled).toMatchObject([
    {
      status: "rejected",
      reason: { _tag: "BrowserObservationError", reason: "target_not_found" },
    },
    { status: "rejected", reason: secondFailure },
  ]);
  expect(order).toEqual([
    "http://127.0.0.1:9222",
    "first transport closed",
    "http://[::1]:9222",
  ]);
});

it("tracks only pending browser cleanup resources and resolves prior errors after exact recovery", async () => {
  const root = await createTestTempDirectory("rea-browser-cleanup-recovery-");
  const profile = join(root, "profile");
  await mkdir(profile);
  await writeFile(join(profile, "authored-data"), "profile control");
  const disconnect = vi
    .fn(async () => undefined)
    .mockRejectedValueOnce(new Error("controlled transport close failure"));
  const removeProfile = vi
    .fn(async () => rm(profile, { recursive: true }))
    .mockRejectedValueOnce(new Error("controlled profile removal failure"));
  const finishEvents = vi.fn(async () => undefined);
  const settlements: boolean[] = [];
  const owner = new PlaywrightScenarioBrowserCleanupOwner({
    closeBrowser: (atBoundary) => atBoundary(disconnect),
    onSettled: (closed) => settlements.push(closed),
    removeProfile,
  });
  try {
    const initial = await Promise.allSettled([
      owner.close(finishEvents),
      owner.close(finishEvents),
    ]);
    const firstFailures = initial.map((result) => {
      if (result.status !== "rejected")
        throw new Error("Expected transport refusal");
      const failure: unknown = result.reason;
      expect(failure).toMatchObject({
        reason: "cleanup_failed",
        cleanupIncomplete: true,
        cleanupResources: ["browser_transport", "browser_profile"],
      });
      return failure;
    });
    expect(settlements).toEqual([false]);
    expect(removeProfile).not.toHaveBeenCalled();
    await access(profile);
    const second: unknown = await owner
      .close()
      .catch((cause: unknown) => cause);
    expect(owner.browserClosed).toBe(true);
    for (const error of [...firstFailures, second])
      expect(error).toMatchObject({
        cleanupIncomplete: true,
        cleanupResources: ["browser_profile"],
      });
    await access(profile);
    expect(removeProfile).toHaveBeenCalledOnce();
    await owner.close();
    await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
    for (const error of [...firstFailures, second])
      expect(error).toMatchObject({
        cleanupIncomplete: false,
        cleanupResources: [],
      });
    await owner.close(finishEvents);
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(removeProfile).toHaveBeenCalledTimes(2);
    expect(finishEvents).toHaveBeenCalledOnce();
    expect(settlements).toEqual([false, true, true]);
  } finally {
    disconnect.mockReset();
    removeProfile.mockReset();
    await owner.close();
  }
});

it.each([false, true])(
  "retains a failed release gate when its revision changes: %s",
  async (changeRevision) => {
    let transportClosed = false;
    const closeBrowser = vi.fn(
      async (
        disconnectAtBoundary: (
          disconnect: () => Promise<void>,
        ) => Promise<void>,
      ) =>
        disconnectAtBoundary(async () => {
          transportClosed = true;
        }),
    );
    const owner = new PlaywrightScenarioBrowserCleanupOwner({
      closeBrowser,
      removeProfile: undefined,
    });
    const failure = new Error("navigation stop was not confirmed");
    const gateRun = phaseGate();
    let revision = 0;
    let failGate = true;
    const gate = {
      get revision() {
        return revision;
      },
      async run() {
        if (failGate) {
          failGate = false;
          await gateRun.hold();
          throw failure;
        }
      },
    };

    const release = owner.release(undefined, gate).then(
      () => ({ ok: true as const }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    try {
      await gateRun.reached(release, "browser release gate");
      if (changeRevision) revision += 1;
      gateRun.release();
      await expect(release).resolves.toEqual({ ok: false, cause: failure });
      expect(closeBrowser).toHaveBeenCalledTimes(1);
      expect(transportClosed).toBe(false);
      expect(owner.browserClosed).toBe(false);
      expect(owner.cleanupResources).toContain("browser_transport");

      await owner.release(undefined, gate);
      expect(closeBrowser).toHaveBeenCalledTimes(2);
      expect(transportClosed).toBe(true);
      expect(owner.browserClosed).toBe(true);
    } finally {
      gateRun.release();
      try {
        await release;
      } finally {
        await owner.close();
      }
    }
  },
);

it("bounds an opening failure response while retaining the same late cleanup lease", async () => {
  vi.useFakeTimers();
  const late = phaseGate();
  const lease = new AnalysisCleanupLease(
    () => late.hold(),
    ["browser_profile"],
  );
  const primary = new AnalysisCancelledError("capture_browser_scenario", {
    cause: new Error("cancelled opening"),
  });
  const settled = vi.fn<(cause: unknown) => void>();
  const retain = vi.fn<(lease: AnalysisCleanupLease) => void>();
  const opening = failBrowserOpen(lease, primary, retain).catch(settled);
  try {
    await late.reached(opening, "opening failure cleanup");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    const failure = settled.mock.calls[0]![0];
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected typed cleanup failure");
    expect(failure.cleanupPrimary).toBe(primary);
    expect(failure).toMatchObject({
      cleanupIncomplete: true,
      cleanupResources: ["browser_profile"],
    });
    expect(lease.released).toBe(false);
    expect(retain.mock.calls).toEqual([[lease]]);
    late.release();
    await lease.release();
    expect(failure).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
    expect(projectAnalysisError(failure).code).toBe("cancelled");
    await expect(failBrowserOpen(lease, primary, retain)).rejects.toBe(primary);
    expect(retain).toHaveBeenCalledOnce();
  } finally {
    late.release();
    try {
      await opening;
      await lease.release();
    } finally {
      vi.useRealTimers();
    }
  }
});

const scenarioActions = [
  { step_id: "settle", action: "wait_for_timeout" as const, duration_ms: 1 },
];

it.each([
  { selected: undefined, effective: DEFAULT_CDP_COMMAND_TIMEOUT_MS },
  { selected: 4_321, effective: 4_321 },
])(
  "passes the effective $effective ms command deadline to startup (selected: $selected)",
  async ({ selected, effective }) => {
    const { options } = await rejectedLaunch({
      ...launchScenario,
      ...(selected === undefined ? {} : { command_timeout_ms: selected }),
    });
    expect(options?.timeout).toBe(effective);
  },
);

it("applies command_timeout_ms to primary target lookup when service workers are allowed", async () => {
  const lookup = phaseGate();
  const detach = vi.fn(async () => undefined);
  const targetId = "primary-target-info";
  const scenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: targetId,
    },
    start_url: { url: "https://example.test" },
    environment: { service_workers: "allow" },
    command_timeout_ms: 50,
    actions: scenarioActions,
  });
  const browser = {
    close: vi.fn(async () => undefined),
    contexts: () => [
      {
        pages: () => [{} as Page],
        newCDPSession: async () =>
          Object.assign(new EventEmitter(), {
            send: async () => {
              await lookup.hold();
              return { targetInfo: { targetId } };
            },
            detach,
          }) as unknown as CDPSession,
      } as unknown as BrowserContext,
    ],
    isConnected: () => true,
    version: () => "fixture",
  };
  const connectOverCDP = vi.fn(async () => browser);
  vi.useFakeTimers();
  const opening = openPlaywrightScenarioBrowser(
    scenario,
    {},
    {
      platform: "linux",
      launcher: {
        connectOverCDP,
        launchPersistentContext: async () => {
          throw new Error("Unexpected launch");
        },
      },
    },
  );
  const settled = vi.fn();
  void opening.then(settled, settled);
  try {
    await lookup.reached(opening, "target lookup");
    expect(connectOverCDP).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:9222",
      { timeout: 50, noDefaults: true },
    );
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        reason: "timeout",
        userMessage: expect.stringContaining("Target.getTargetInfo"),
        diagnostics: {
          phase: "command",
          command_timeout_ms: 50,
          method: "Target.getTargetInfo",
          elapsed_ms: expect.any(Number),
        },
      }),
    );
    expect(detach).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
  } finally {
    lookup.release();
    try {
      const opened = await opening.catch(() => undefined);
      await opened?.cleanup.close();
    } finally {
      vi.useRealTimers();
    }
  }
});

it.each(["resolved", "rejected"] as const)(
  "checks the command deadline when a result is %s before the timer runs",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const clock = vi.spyOn(performance, "now");
    try {
      for (const elapsed of [39, 40, 41]) {
        const failure = new Error("command failed");
        const detach = vi.fn(async () => undefined);
        clock.mockReturnValue(100);
        const result = await observeOutcome(
          withScenarioCommandDeadline(
            async () => {
              clock.mockReturnValue(100 + elapsed);
              if (outcome === "rejected") throw failure;
              return { detach };
            },
            40,
            "command",
            "Target.getTargetInfo",
          ),
        );
        expect(vi.getTimerCount()).toBe(0);
        if (elapsed < 40) {
          if (outcome === "resolved")
            expect(result).toEqual({ ok: true, value: { detach } });
          else expect(result).toEqual({ ok: false, cause: failure });
          continue;
        }
        if (result.ok) throw new Error("Accepted an expired command");
        expect(result.cause).toMatchObject({
          reason: "timeout",
          diagnostics: {
            command_timeout_ms: 40,
            operation_settled_elapsed_ms: elapsed,
            operation_settled: outcome,
          },
        });
        await releaseLateScenarioCommand(result.cause);
        expect(detach).toHaveBeenCalledTimes(outcome === "resolved" ? 1 : 0);
      }
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each(["close", "detach"] as const)(
  "shares a late %s failure and retries only until release succeeds",
  async (method) => {
    const command = phaseGate();
    const refusal = new Error("release failed");
    const release = vi.fn(async () => undefined).mockRejectedValueOnce(refusal);
    vi.useFakeTimers();
    try {
      const operation = observeOutcome(
        withScenarioCommandDeadline(
          async () => {
            await command.hold();
            return { [method]: release };
          },
          40,
          "command",
        ),
      );
      await vi.advanceTimersByTimeAsync(40);
      const result = await operation;
      if (result.ok) throw new Error("Expected command timeout");
      const retry = () => releaseLateScenarioCommand(result.cause);
      const first = Promise.allSettled([retry(), retry()]);
      command.release();
      const refused = { status: "rejected", reason: refusal };
      expect(await first).toEqual([refused, refused]);
      expect(release).toHaveBeenCalledOnce();
      await retry();
      await retry();
      expect(release).toHaveBeenCalledTimes(2);
    } finally {
      command.release();
      vi.useRealTimers();
    }
  },
);

it.each(["resolved", "rejected"] as const)(
  "records a late launch (%s) and keeps its profile until cleanup",
  async (outcome) => {
    const launch = phaseGate<string, BrowserContext>();
    const close = phaseGate();
    const scenario = { ...launchScenario, command_timeout_ms: 40 };
    const lateContext = {
      close: () => close.hold(),
    } as unknown as BrowserContext;
    vi.useFakeTimers();
    const opening = openPlaywrightScenarioBrowser(
      scenario,
      {},
      {
        launcher: {
          launchPersistentContext: (profile) => launch.hold(profile),
          connectOverCDP: async () => {
            throw new Error("Unexpected connection");
          },
        },
      },
    );
    try {
      const profile = await launch.reached(opening, "browser startup");
      await vi.advanceTimersByTimeAsync(80);
      await expect(access(profile)).resolves.toBeUndefined();
      if (outcome === "resolved") {
        launch.release(lateContext);
        await close.reached(opening, "late browser context release");
        await expect(access(profile)).resolves.toBeUndefined();
        close.release();
      } else {
        launch.reject(new Error("late Chromium launch failure"));
      }
      const failure = await opening.catch((cause: unknown) => cause);
      expect(failure).toMatchObject({
        reason: "timeout",
        userMessage: expect.stringContaining(
          "Browser launch and persistent-context startup",
        ),
        diagnostics: {
          phase: "launch",
          command_timeout_ms: 40,
          profile_preparation_elapsed_ms: expect.any(Number),
          elapsed_ms: 40,
          operation_settled_elapsed_ms: 80,
          operation_settled: outcome,
        },
      });
      expect(
        (failure as { remediationAction?: string }).remediationAction,
      ).not.toContain("--command-timeout-ms");
      await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      launch.release(lateContext);
      close.release();
      try {
        const opened = await opening.catch(() => undefined);
        await opened?.cleanup.close();
      } finally {
        vi.useRealTimers();
      }
    }
  },
);

it("closes a browser that connects after its deadline without waiting to report the timeout", async () => {
  vi.useFakeTimers();
  const handshake = phaseGate();
  const browser = {
    close: vi.fn(async () => undefined),
    contexts: vi.fn(() => []),
    isConnected: () => true,
    version: () => "late-connect",
  };
  const connectOverCDP = vi.fn(async () => {
    await handshake.hold();
    return browser;
  });
  const leases: AnalysisCleanupLease[] = [];
  const scenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "late-connect-target",
    },
    start_url: { url: "https://example.test" },
    environment: { service_workers: "allow" },
    command_timeout_ms: 40,
    actions: scenarioActions,
  });
  let settled = false;
  const opening = openPlaywrightScenarioBrowser(
    scenario,
    {},
    {
      platform: "linux",
      retainCleanup: (lease) => leases.push(lease),
      launcher: {
        connectOverCDP,
        launchPersistentContext: async () => {
          throw new Error("Unexpected launch");
        },
      },
    },
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  try {
    await handshake.reached(opening, "late CDP handshake");
    expect(connectOverCDP).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:9222",
      { timeout: 40, noDefaults: true },
    );
    await vi.advanceTimersByTimeAsync(39);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(browser.close).not.toHaveBeenCalled();
    const failure = await opening;
    expect(failure).toMatchObject({
      reason: "timeout",
      userMessage: expect.stringContaining("40 ms command_timeout_ms"),
      remediationAction: expect.stringContaining(
        "capture-browser-scenario JSON",
      ),
      diagnostics: { phase: "handshake", command_timeout_ms: 40 },
    });
    expect(
      (failure as { remediationAction?: string }).remediationAction,
    ).not.toContain("--command-timeout-ms");
    expect(leases).toHaveLength(1);
    expect(leases[0]).toMatchObject({
      released: false,
      cleanupResources: ["browser_transport"],
    });
    handshake.release();
    await leases[0]!.release();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(browser.contexts).not.toHaveBeenCalled();
    expect(leases[0]?.released).toBe(true);
  } finally {
    handshake.release();
    try {
      await opening;
      await Promise.all(leases.map((lease) => lease.release()));
    } finally {
      vi.useRealTimers();
    }
  }
});

it("retries Android artifactsDir removal after a late handshake without re-closing the browser or blocking later attaches", async () => {
  vi.useFakeTimers();
  const explicitTmp = await createTestTempDirectory(
    "rea-android-late-cleanup-",
  );
  const handshake = phaseGate();
  const browser = {
    close: vi.fn(async () => undefined),
    contexts: vi.fn(() => []),
    isConnected: () => true,
    version: () => "late-connect-android",
  };
  let observedArtifactsDir: string | undefined;
  const connectOverCDP = vi.fn(
    async (_endpoint: string, options?: { artifactsDir?: string }) => {
      observedArtifactsDir = options?.artifactsDir;
      await handshake.hold();
      return browser;
    },
  );
  const removeFailure = new Error(
    "controlled artifacts directory removal failure",
  );
  let failRemovalOnce = true;
  const removeDirectory = vi.fn(async (path: string) => {
    if (failRemovalOnce && path === observedArtifactsDir) {
      failRemovalOnce = false;
      throw removeFailure;
    }
    await rm(path, { recursive: true, force: true });
  });
  const leases: AnalysisCleanupLease[] = [];
  const scenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "late-connect-android-target",
    },
    start_url: { url: "https://example.test" },
    environment: { service_workers: "allow" },
    command_timeout_ms: 40,
    actions: scenarioActions,
  });
  let secondOpened:
    | Awaited<ReturnType<typeof openPlaywrightScenarioBrowser>>
    | undefined;
  const opening = openPlaywrightScenarioBrowser(
    scenario,
    { TMPDIR: explicitTmp },
    {
      platform: "android",
      retainCleanup: (lease) => leases.push(lease),
      removeDirectory,
      launcher: {
        connectOverCDP,
        launchPersistentContext: async () => {
          throw new Error("Unexpected launch");
        },
      },
    },
  ).catch((error: unknown) => error);
  try {
    await handshake.reached(opening, "late Android CDP handshake");
    expect(observedArtifactsDir).toBeDefined();
    expect(observedArtifactsDir!.startsWith(explicitTmp)).toBe(true);
    await expect(access(observedArtifactsDir!)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(40);
    const failure = await opening;
    expect(failure).toMatchObject({
      reason: "timeout",
      diagnostics: { phase: "handshake", command_timeout_ms: 40 },
    });
    expect(leases).toHaveLength(1);
    expect(leases[0]).toMatchObject({
      released: false,
      cleanupResources: ["browser_transport", "browser_profile"],
    });

    handshake.release();
    await expect(leases[0]!.release()).rejects.toBe(removeFailure);
    expect(browser.close).toHaveBeenCalledOnce();
    expect(leases[0]).toMatchObject({
      released: false,
      cleanupResources: ["browser_profile"],
    });
    await expect(access(observedArtifactsDir!)).resolves.toBeUndefined();

    const secondPage = {
      url: () => "https://example.test",
      emulateMedia: async () => undefined,
      setViewportSize: async () => undefined,
      bringToFront: async () => undefined,
    } as unknown as Page;
    const secondClose = vi.fn(async () => undefined);
    secondOpened = await openPlaywrightScenarioBrowser(
      scenario,
      { TMPDIR: explicitTmp },
      {
        platform: "android",
        removeDirectory,
        launcher: {
          launchPersistentContext: async () => {
            throw new Error("Unexpected launch");
          },
          connectOverCDP: async () =>
            ({
              contexts: () => [
                {
                  pages: () => [secondPage],
                  newCDPSession: async () =>
                    Object.assign(new EventEmitter(), {
                      send: async () => ({
                        targetInfo: { targetId: "late-connect-android-target" },
                      }),
                      detach: async () => undefined,
                    }) as unknown as CDPSession,
                } as unknown as BrowserContext,
              ],
              close: secondClose,
              isConnected: () => true,
              version: () => "second-attach",
            }) as unknown as Browser,
        },
      },
    );

    await leases[0]!.release();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(leases[0]).toMatchObject({
      released: true,
      cleanupResources: [],
    });
    await expect(access(observedArtifactsDir!)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await secondOpened.cleanup.close();
    secondOpened = undefined;
    expect(secondClose).toHaveBeenCalledOnce();
  } finally {
    failRemovalOnce = false;
    handshake.release();
    try {
      await opening;
      await secondOpened?.cleanup.close();
      await Promise.all(
        leases.map((lease) => lease.release().catch(() => undefined)),
      );
    } finally {
      vi.useRealTimers();
    }
  }
});

it.each([
  new Error("Timeout unrelated launch diagnostic"),
  Object.assign(new Error("unrelated launch failure"), {
    name: "TimeoutError",
  }),
])(
  "preserves a launch failure without inferring a Playwright deadline: %s",
  async (cause) => {
    const { failure, profile } = await rejectedLaunch(launchScenario, {
      cause,
    });
    expect(failure).toMatchObject({
      _tag: "ProviderAdapterError",
      diagnostics: {
        executable_path: process.execPath,
        startup_error: cause.message,
      },
    });
    expect(failure).toHaveProperty("cause", cause);
    await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("normalizes a genuine Playwright launch timeout and releases its profile", async () => {
  const { errors } = await import("playwright-core");
  const cause = new errors.TimeoutError("native launch deadline");
  const { failure, profile } = await rejectedLaunch(
    { ...launchScenario, command_timeout_ms: 4_321 },
    { cause },
  );
  expect(failure).toMatchObject({
    reason: "timeout",
    userMessage: expect.stringContaining("4321 ms command_timeout_ms"),
    cause,
    diagnostics: {
      phase: "launch",
      command_timeout_ms: 4_321,
      executable_path: process.execPath,
      producer_message: "native launch deadline",
    },
  });
  await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps discovered transport credentials out of projected handshake timeouts", async () => {
  const { errors } = await import("playwright-core");
  const native = new errors.TimeoutError(
    "WebSocket timeout: ws://fixture-user:fixture-password@127.0.0.1:9222/devtools/browser/discovered",
  );
  const scenario = browserScenarioSchema.parse({
    browser: {
      mode: "connect",
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "discovered-timeout",
    },
    start_url: { url: "https://example.test" },
    environment: { service_workers: "allow" },
    command_timeout_ms: 50,
    actions: scenarioActions,
  });
  const failure = await openPlaywrightScenarioBrowser(
    scenario,
    {},
    {
      launcher: {
        connectOverCDP: async () => {
          throw native;
        },
        launchPersistentContext: async () => {
          throw new Error("Unexpected launch");
        },
      },
    },
  ).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(failure).toMatchObject({
    reason: "timeout",
    cause: native,
    diagnostics: { phase: "handshake", command_timeout_ms: 50 },
  });
  if (!(failure instanceof AnalysisError))
    throw new Error("Expected typed timeout");
  expect(failure.diagnostics).not.toHaveProperty("producer_message");
  const projected = JSON.stringify(projectAnalysisError(failure));
  expect(projected).not.toContain("fixture-user");
  expect(projected).not.toContain("fixture-password");
});

it.skipIf(process.platform === "win32")(
  "reclaims a terminated run's profile and records this one before launching",
  async () => {
    const stale = join(
      await realpath(tmpdir()),
      `${SCENARIO_PROFILE_PREFIX}${randomUUID()}`,
    );
    await mkdir(stale, { recursive: true });
    onTestFinished(async () => {
      await rm(stale, { recursive: true, force: true });
    });
    await observeScenarioOwnerIdentity(process.pid);
    const exited = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      { stdio: "ignore" },
    );
    const ownerPid = exited.pid;
    if (ownerPid === undefined) throw new Error("Expected a child process id");
    const observed = await observeScenarioOwnerIdentity(ownerPid);
    if (observed.state !== "readable")
      throw new Error("Expected a readable owner identity");
    exited.kill("SIGKILL");
    await once(exited, "exit");
    await writeScenarioProfileOwner(stale, {
      pid: ownerPid,
      observeIdentity: async () => observed,
    });
    await symlink(
      `${hostname()}-${String(ownerPid)}`,
      join(stale, "SingletonLock"),
    );

    let markerPresent = false;
    await rejectedLaunch(launchScenario, {
      onLaunch: async (launchedProfile) => {
        markerPresent = await access(
          join(launchedProfile, SCENARIO_PROFILE_OWNER_FILE),
        ).then(
          () => true,
          () => false,
        );
      },
    });
    expect(markerPresent).toBe(true);
    await expect(
      access(stale).then(
        () => true,
        () => false,
      ),
    ).resolves.toBe(false);
  },
);

const seededScenario = browserScenarioSchema.parse({
  ...launchScenario,
  storage: {
    local_storage: [
      {
        origin: "https://example.test",
        entries: [{ name: "probe", value: { source: "literal", value: "v" } }],
      },
    ],
  },
});

it("forwards cancellation during coordinated startup despite a stopped abort event", async () => {
  const caller = new AbortController();
  const reason = new Error("stop startup");
  caller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const cleanup = vi.fn(async () => {});
  let observed: unknown;
  let profile: string | undefined;

  await expect(
    openPlaywrightScenarioBrowser(
      seededScenario,
      {},
      {
        signal: caller.signal,
        launchCoordinatedBrowser: async ({
          signal,
          profilePath,
          onStartupCleanup,
        }) => {
          profile = profilePath;
          onStartupCleanup?.(cleanup);
          caller.abort(reason);
          observed = signal?.reason;
          throw new AnalysisCancelledError("capture_browser_scenario", {
            cause: observed,
          });
        },
      },
    ),
  ).rejects.toMatchObject({ cause: reason });
  expect(observed).toBe(reason);
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(access(profile!)).rejects.toMatchObject({ code: "ENOENT" });
});

const coordinatedBrowserFixture = () => {
  const contextClose = vi.fn(async () => undefined);
  const browserClose = vi.fn(async () => undefined);
  const proxyClose = vi.fn(async () => undefined);
  const processClose = vi.fn(async () => undefined);
  const chromiumClose = vi.fn(
    createCoordinatedClose("Chromium cleanup failed", proxyClose, processClose),
  );
  const coordinator = {
    enable: vi.fn(),
    releaseTarget: vi.fn(),
    releaseAll: vi.fn(),
  };
  const page = {} as Page;
  const context = {
    pages: () => [page],
    newPage: async () => page,
    close: contextClose,
  } as unknown as BrowserContext;
  const newContext = vi.fn(async () => context);
  const browser = {
    contexts: () => [context],
    newContext,
    isConnected: () => true,
    close: browserClose,
    version: () => "158.0.0.0",
  };
  const connectOverCDP = vi.fn(async () => browser);
  const launchCoordinatedBrowser = vi.fn(
    async (_input: { readonly profilePath: string }) => ({
      chromeWsEndpoint: "ws://127.0.0.1:42424/devtools/browser/abc-123",
      proxy: {
        endpoint: "ws://127.0.0.1:51515/devtools/browser/proxy-1",
        coordinator,
        close: proxyClose,
      },
      close: chromiumClose,
    }),
  );
  const launchPersistentContext = vi.fn(async () => {
    throw new Error("Unexpected launchPersistentContext");
  });
  return {
    contextClose,
    browserClose,
    proxyClose,
    processClose,
    chromiumClose,
    coordinator,
    newContext,
    connectOverCDP,
    launchCoordinatedBrowser,
    options: {
      launcher: { launchPersistentContext, connectOverCDP },
      launchCoordinatedBrowser,
    },
  };
};

it("uses coordinated Chromium launch only when non-cookie storage seeds exist", async () => {
  const seededStub = coordinatedBrowserFixture();
  const openedSeeded = await openPlaywrightScenarioBrowser(
    seededScenario,
    {},
    seededStub.options,
  );
  expect(seededStub.launchCoordinatedBrowser).toHaveBeenCalledOnce();
  expect(seededStub.connectOverCDP).toHaveBeenCalledWith(
    "ws://127.0.0.1:51515/devtools/browser/proxy-1",
    expect.objectContaining({
      timeout: 20_000,
    }),
  );
  expect(seededStub.newContext).toHaveBeenCalledWith(
    expect.objectContaining({
      acceptDownloads: false,
      locale: seededScenario.environment.locale,
      timezoneId: seededScenario.environment.timezone,
      serviceWorkers: seededScenario.environment.service_workers,
    }),
  );
  expect(openedSeeded.storageCdpEndpoint).toBe(
    "ws://127.0.0.1:42424/devtools/browser/abc-123",
  );
  expect(openedSeeded.storageStartupCoordinator).toBe(seededStub.coordinator);
  await expect(
    access(join(openedSeeded.profilePath!, SCENARIO_PROFILE_OWNER_FILE)),
  ).resolves.toBeUndefined();
  await openedSeeded.cleanup.close();
  expect(seededStub.coordinator.releaseAll).toHaveBeenCalledOnce();
  expect(seededStub.contextClose).toHaveBeenCalledOnce();
  expect(seededStub.browserClose).toHaveBeenCalledOnce();
  expect(seededStub.proxyClose).toHaveBeenCalledOnce();
  expect(seededStub.processClose).toHaveBeenCalledOnce();
  await expect(access(openedSeeded.profilePath!)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const cookiesOnlyScenario = browserScenarioSchema.parse({
    ...launchScenario,
    storage: {
      cookies: [
        {
          name: "c",
          value: { source: "literal", value: "v" },
          destination: { url: "https://example.test/" },
          http_only: false,
          secure: false,
          same_site: "Lax",
        },
      ],
    },
  });
  const cookieClose = vi.fn(async () => undefined);
  const cookiePage = {} as Page;
  const cookieBrowser = {
    contexts: () => [],
    close: async () => undefined,
    version: () => "158.0.0.0",
  } as unknown as Browser;
  const cookieContext = {
    browser: () => cookieBrowser,
    pages: () => [cookiePage],
    newPage: async () => cookiePage,
    close: cookieClose,
  } as unknown as BrowserContext;
  const cookieLaunch = vi.fn(
    async (_dir: string, _options?: { readonly args?: readonly string[] }) =>
      cookieContext,
  );
  const openedCookies = await openPlaywrightScenarioBrowser(
    cookiesOnlyScenario,
    {},
    {
      launcher: {
        launchPersistentContext: cookieLaunch as never,
        connectOverCDP: async () => {
          throw new Error("Unexpected connection");
        },
      },
    },
  );
  expect(cookieLaunch.mock.calls[0]?.[1]?.args).toEqual([]);
  expect(openedCookies.storageCdpEndpoint).toBeUndefined();
  expect(openedCookies.storageStartupCoordinator).toBeUndefined();
  await openedCookies.cleanup.close();

  for (const failure of ["connectOverCDP", "newContext"] as const) {
    const failedStub = coordinatedBrowserFixture();
    failedStub[failure].mockRejectedValueOnce(new Error(`${failure} rejected`));
    await expect(
      openPlaywrightScenarioBrowser(seededScenario, {}, failedStub.options),
    ).rejects.toThrow(`${failure} rejected`);
    expect(failedStub.proxyClose).toHaveBeenCalledOnce();
    expect(failedStub.processClose).toHaveBeenCalledOnce();
    const launchedProfile =
      failedStub.launchCoordinatedBrowser.mock.calls[0]?.[0]?.profilePath;
    if (launchedProfile === undefined)
      throw new Error("Expected coordinated launch call");
    await expect(access(launchedProfile)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});

const coordinatedSteps = [
  "contextClose",
  "browserClose",
  "proxyClose",
  "processClose",
] as const;

it.each(coordinatedSteps)(
  "retains the profile when %s rejects without a reason and retries only that step",
  async (step) => {
    const fixture = coordinatedBrowserFixture();
    fixture[step].mockRejectedValueOnce(undefined);
    const opened = await openPlaywrightScenarioBrowser(
      seededScenario,
      {},
      fixture.options,
    );
    if (opened.profilePath === undefined)
      throw new Error("Expected a coordinated profile");
    try {
      await expect(opened.cleanup.close()).rejects.toMatchObject({
        reason: "cleanup_failed",
        cleanupIncomplete: true,
        cleanupResources: ["browser_transport", "browser_profile"],
      });
      expect(opened.cleanup.cleanupResources).toEqual([
        "browser_transport",
        "browser_profile",
      ]);
      await expect(access(opened.profilePath)).resolves.toBeUndefined();
      for (const action of coordinatedSteps)
        expect(fixture[action]).toHaveBeenCalledOnce();
    } finally {
      await opened.cleanup.close();
    }
    expect(opened.cleanup.cleanupResources).toEqual([]);
    await expect(access(opened.profilePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    for (const action of coordinatedSteps)
      expect(fixture[action]).toHaveBeenCalledTimes(action === step ? 2 : 1);
  },
);

it.each(["context", "browser"] as const)(
  "terminates the coordinated Chromium process when the %s close never settles",
  async (stuckStep) => {
    const fixture = coordinatedBrowserFixture();
    const stuck =
      stuckStep === "context" ? fixture.contextClose : fixture.browserClose;
    stuck.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const opened = await openPlaywrightScenarioBrowser(
      seededScenario,
      {},
      fixture.options,
    );
    if (opened.profilePath === undefined)
      throw new Error("Expected a coordinated profile");
    vi.useFakeTimers();
    try {
      const firstAttempt = observeOutcome(opened.cleanup.close());
      await vi.advanceTimersByTimeAsync(CDP_CLEANUP_GRACE_MS);
      expect(fixture.processClose).toHaveBeenCalledOnce();
      expect(await firstAttempt).toMatchObject({
        ok: false,
        cause: { reason: "cleanup_failed" },
      });
      expect(opened.cleanup.cleanupResources).toContain("browser_transport");
      await expect(access(opened.profilePath)).resolves.toBeUndefined();

      await opened.cleanup.close();
      expect(opened.cleanup.cleanupResources).toEqual([]);
      expect(stuck).toHaveBeenCalledTimes(2);
      expect(fixture.processClose).toHaveBeenCalledOnce();
      expect(fixture.chromiumClose).toHaveBeenCalledOnce();
      await expect(access(opened.profilePath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

const checkLateCoordinatedLaunch = async (registered: boolean) => {
  const order: string[] = [];
  const lateGate = phaseGate<string, CoordinatedChromiumInstance>();
  const closeGate = phaseGate();
  const lateStub: CoordinatedChromiumInstance = {
    chromeWsEndpoint: "ws://127.0.0.1:42424/devtools/browser/late-1",
    proxy: {
      endpoint: "ws://127.0.0.1:51515/devtools/browser/late-proxy",
      coordinator: {
        enable: vi.fn(),
        releaseTarget: vi.fn(),
        releaseAll: vi.fn(),
      },
      close: vi.fn(async () => {
        order.push("proxy.close");
      }),
    },
    close: vi.fn(async () => {
      await lateStub.proxy.close();
      order.push("process.close");
      await closeGate.hold();
    }),
  };
  const timedOutScenario = { ...seededScenario, command_timeout_ms: 40 };
  vi.useFakeTimers();
  const opening = openPlaywrightScenarioBrowser(
    timedOutScenario,
    {},
    {
      launcher: {
        launchPersistentContext: async () => {
          throw new Error("Unexpected launchPersistentContext");
        },
        connectOverCDP: async () => {
          throw new Error("Unexpected connectOverCDP");
        },
      },
      launchCoordinatedBrowser: ({ profilePath, onStartupCleanup }) => {
        if (registered) onStartupCleanup?.(() => lateStub.close());
        return lateGate.hold(profilePath);
      },
      removeDirectory: async (path) => {
        order.push(`removeDirectory:${path}`);
        await rm(path, { recursive: true, force: true });
      },
    },
  );
  try {
    const profilePath = await lateGate.reached(opening, "coordinated launch");
    await vi.advanceTimersByTimeAsync(40);
    expect(order).toEqual([]);
    lateGate.release(lateStub);
    await closeGate.reached(opening, "late coordinated cleanup");
    await expect(access(profilePath)).resolves.toBeUndefined();
    expect(order).toEqual(["proxy.close", "process.close"]);
    closeGate.release();

    const failure = await opening.catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      reason: "timeout",
      diagnostics: {
        phase: "launch",
        command_timeout_ms: 40,
        profile_preparation_elapsed_ms: expect.any(Number),
        elapsed_ms: expect.any(Number),
      },
    });
    await expect(access(profilePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(order).toEqual([
      "proxy.close",
      "process.close",
      `removeDirectory:${profilePath}`,
    ]);
  } finally {
    lateGate.release(lateStub);
    closeGate.release();
    try {
      const opened = await opening.catch(() => undefined);
      await opened?.cleanup.close();
    } finally {
      vi.useRealTimers();
    }
  }
};

it.each([false, true])(
  "closes late coordinated Chromium once before removing its profile (cleanup registered: %s)",
  checkLateCoordinatedLaunch,
);

it("retains retryable coordinated process cleanup ownership when startup fails", async () => {
  const leases: AnalysisCleanupLease[] = [];
  let capturedProfilePath: string | undefined;
  const startupCleanup = vi
    .fn(async () => undefined)
    .mockRejectedValueOnce(new Error("process sweep unavailable"));
  const profileFailure = new Error("profile busy");
  const removeDirectory = vi
    .fn((path: string) => rm(path, { recursive: true, force: true }))
    .mockRejectedValueOnce(profileFailure);

  const failure = await openPlaywrightScenarioBrowser(
    seededScenario,
    {},
    {
      removeDirectory,
      retainCleanup: (lease) => leases.push(lease),
      launcher: {
        launchPersistentContext: async () => {
          throw new Error("Unexpected launchPersistentContext");
        },
        connectOverCDP: async () => {
          throw new Error("Unexpected connectOverCDP");
        },
      },
      launchCoordinatedBrowser: async ({ profilePath, onStartupCleanup }) => {
        capturedProfilePath = profilePath;
        onStartupCleanup?.(startupCleanup);
        throw new Error("DevToolsActivePort timed out");
      },
    },
  ).then(
    () => undefined,
    (cause: unknown) => cause,
  );

  expect(failure).toMatchObject({
    cleanupIncomplete: true,
    cleanup: {
      reason: "process sweep unavailable",
      resources: ["browser_process", "browser_profile"],
    },
    diagnostics: {
      cleanup_error: {
        code: "cleanup_incomplete",
        details: {
          reason: "cleanup_failed",
          resources: ["browser_process", "browser_profile"],
        },
      },
    },
  });
  expect(startupCleanup).toHaveBeenCalledOnce();
  expect(leases).toHaveLength(1);
  expect(removeDirectory).not.toHaveBeenCalled();
  const [lease] = leases;
  if (lease === undefined || capturedProfilePath === undefined)
    throw new Error("Missing failed launch cleanup");
  expect(lease).toMatchObject({
    released: false,
    cleanupResources: ["browser_process", "browser_profile"],
  });
  await expect(access(capturedProfilePath)).resolves.toBeUndefined();
  await expect(lease.release()).rejects.toBe(profileFailure);
  expect(lease.cleanupResources).toEqual(["browser_profile"]);
  expect(startupCleanup).toHaveBeenCalledTimes(2);
  await expect(access(capturedProfilePath)).resolves.toBeUndefined();

  await lease.release();
  expect(startupCleanup).toHaveBeenCalledTimes(2);
  expect(removeDirectory).toHaveBeenCalledTimes(2);
  expect(lease.released).toBe(true);
  await expect(access(capturedProfilePath)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("bounds coordinated newContext and newPage calls by command_timeout_ms and closes late results", async () => {
  for (const stalledStep of ["newContext", "newPage"] as const) {
    vi.useFakeTimers();
    const leases: AnalysisCleanupLease[] = [];
    const contextGate = phaseGate<void, BrowserContext>();
    const pageGate = phaseGate<void, Page>();
    const latePageClose = vi.fn(async () => undefined);
    const lateContextClose = vi.fn(async () => undefined);
    const createdContextClose = vi.fn(async () => undefined);
    const latePage = { close: latePageClose } as unknown as Page;
    const activeContext = {
      pages: () => [],
      newPage: vi.fn(() => pageGate.hold()),
      close: createdContextClose,
    } as unknown as BrowserContext;
    const lateContext = {
      pages: () => [],
      newPage: vi.fn(async () => latePage),
      close: lateContextClose,
    } as unknown as BrowserContext;
    const browserClose = vi.fn(async () => undefined);
    const proxyClose = vi.fn(async () => undefined);
    const processClose = vi.fn(async () => undefined);
    const coordinator = {
      enable: vi.fn(),
      releaseTarget: vi.fn(),
      releaseAll: vi.fn(),
    };
    let capturedProfilePath: string | undefined;
    const browser = {
      contexts: () => (stalledStep === "newPage" ? [activeContext] : []),
      newContext: vi.fn(() =>
        stalledStep === "newContext"
          ? contextGate.hold()
          : Promise.resolve(activeContext),
      ),
      isConnected: () => true,
      close: browserClose,
      version: () => "158.0.0.0",
    } as unknown as Browser;
    const scenario = browserScenarioSchema.parse({
      ...launchScenario,
      command_timeout_ms: 40,
      storage: {
        local_storage: [
          {
            origin: "https://example.test",
            entries: [
              { name: "probe", value: { source: "literal", value: "v" } },
            ],
          },
        ],
      },
    });
    const opening = openPlaywrightScenarioBrowser(
      scenario,
      {},
      {
        retainCleanup: (lease) => leases.push(lease),
        launcher: {
          launchPersistentContext: async () => {
            throw new Error("Unexpected launchPersistentContext");
          },
          connectOverCDP: vi.fn(async () => browser) as never,
        },
        launchCoordinatedBrowser: async ({ profilePath }) => {
          capturedProfilePath = profilePath;
          return {
            chromeWsEndpoint: "ws://127.0.0.1:42424/devtools/browser/abc",
            proxy: {
              endpoint: "ws://127.0.0.1:51515/devtools/browser/proxy",
              coordinator,
              close: proxyClose,
            },
            close: async () => {
              await proxyClose();
              await processClose();
            },
          };
        },
      },
    ).catch((cause: unknown) => cause);

    try {
      if (stalledStep === "newContext")
        await contextGate.reached(opening, "coordinated newContext");
      else await pageGate.reached(opening, "coordinated newPage");

      await vi.advanceTimersByTimeAsync(40);
      const failure = await opening;
      expect(failure).toMatchObject({
        reason: "timeout",
        diagnostics: {
          phase: "command",
          command_timeout_ms: 40,
          method:
            stalledStep === "newContext"
              ? "Browser.newContext"
              : "BrowserContext.newPage",
        },
      });
      expect(proxyClose).toHaveBeenCalledOnce();
      expect(processClose).toHaveBeenCalledOnce();
      await expect(access(capturedProfilePath!)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(leases).toHaveLength(1);
      expect(leases[0]).toMatchObject({
        cleanupResources: [
          stalledStep === "newContext" ? "browser_context" : "browser_page",
        ],
      });

      if (stalledStep === "newContext") {
        contextGate.release(lateContext);
        await leases[0]!.release();
        expect(lateContextClose).toHaveBeenCalledOnce();
      } else {
        pageGate.release(latePage);
        await leases[0]!.release();
        expect(latePageClose).toHaveBeenCalledOnce();
      }
    } finally {
      contextGate.release(lateContext);
      pageGate.release(latePage);
      try {
        await opening;
        await Promise.all(leases.map((lease) => lease.release()));
      } finally {
        vi.useRealTimers();
      }
    }
  }
});

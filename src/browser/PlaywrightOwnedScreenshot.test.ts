import { access, rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Browser,
  BrowserContext,
  CDPSession,
  Frame,
  Page,
} from "playwright-core";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { captureWebScreenshotInputSchema } from "../domain/webScreenshot.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import { pngFromIdat } from "../../tests/fixtures/pngChunk.js";
import { waitFor } from "../../tests/support/testWait.js";
import { captureOwnedPlaywrightScreenshot } from "./PlaywrightOwnedScreenshot.js";
import type { ScenarioBrowserLauncher } from "./PlaywrightScenarioBrowser.js";

const environment = {
  REA_BROWSER_EXECUTABLE: "/opt/chromium/chrome",
  LANG: "en_US.UTF-8",
  PATH: "/usr/bin",
};

const png = (width = 1280, height = 720): Buffer =>
  pngFromIdat(width, height, 6, Buffer.from([1, 2, 3]));

interface FakePageOptions {
  readonly finalUrl?: string;
  readonly screenshot?: Buffer;
  readonly viewport?: { width: number; height: number } | null;
  readonly goto?: (url: string, options: unknown) => Promise<unknown>;
  readonly screenshotCall?: () => Promise<Buffer>;
}

const fakeContext = (options: FakePageOptions = {}) => {
  const requests: string[] = [];
  let currentUrl = options.finalUrl ?? "https://app.example.test/";
  let contextRef: BrowserContext | undefined;
  const navigated = new Set<(frame: Frame) => void>();
  const mainFrame = {
    url: () => currentUrl,
  } as unknown as Frame;
  const childFrame = {
    url: () => "https://other.example.test/frame",
  } as unknown as Frame;
  const page = {
    goto: vi.fn(
      options.goto ??
        (async (url: string) => {
          requests.push(`goto:${url}`);
          currentUrl = options.finalUrl ?? url;
          return { status: () => 200 };
        }),
    ),
    url: () => currentUrl,
    viewportSize: () => options.viewport ?? { width: 1280, height: 720 },
    screenshot: vi.fn(options.screenshotCall ?? (async () => png())),
    mainFrame: () => mainFrame,
    on: vi.fn((event: string, listener: (frame: Frame) => void) => {
      if (event === "framenavigated") navigated.add(listener);
    }),
    off: vi.fn((event: string, listener: (frame: Frame) => void) => {
      if (event === "framenavigated") navigated.delete(listener);
    }),
    context: () => contextRef,
  } as unknown as Page;
  const cdp = {
    once: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string) => {
      if (method === "Browser.getVersion")
        return {
          product: "HeadlessChrome/140.0.0.0",
          protocolVersion: "1.3",
          revision: "140.0",
          userAgent: "Mozilla/5.0 fixture",
          jsVersion: "14.0",
        };
      throw new Error(`Unexpected CDP method ${method}`);
    }),
  };
  const newCDPSession = vi.fn(
    async (_page: Page) => cdp as unknown as CDPSession,
  );
  const close = vi.fn(async () => {});
  const context = {
    browser: () =>
      ({
        version: async () => "140.0",
        contexts: () => [context],
        close,
      }) as unknown as Browser,
    pages: () => [page],
    newPage: async () => page,
    newCDPSession,
    close,
  } as unknown as BrowserContext;
  contextRef = context;
  const launchPersistentContext = vi.fn<
    ScenarioBrowserLauncher["launchPersistentContext"]
  >(async () => context);
  const navigate = (url: string, frame: Frame = mainFrame): void => {
    if (frame === mainFrame) currentUrl = url;
    for (const listener of [...navigated]) listener(frame);
  };
  return {
    context,
    page,
    cdp,
    newCDPSession,
    close,
    launchPersistentContext,
    requests,
    navigate,
    mainFrame,
    childFrame,
  };
};

const run = async (
  input: Parameters<typeof captureWebScreenshotInputSchema.parse>[0],
  fake: ReturnType<typeof fakeContext>,
  extra: {
    readonly signal?: AbortSignal;
    readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
  } = {},
) =>
  captureOwnedPlaywrightScreenshot(
    captureWebScreenshotInputSchema.parse(input),
    environment,
    {
      launcher: { launchPersistentContext: fake.launchPersistentContext },
      platform: "linux",
      removeDirectory: (path) => rm(path, { recursive: true, force: true }),
      ...extra,
    },
  );

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("captureOwnedPlaywrightScreenshot", () => {
  it("launches, loads, captures the visible viewport, and terminates the owned browser", async () => {
    const fake = fakeContext();
    const result = await run(
      { url: "https://app.example.test/dashboard" },
      fake,
    );
    expect(fake.launchPersistentContext).toHaveBeenCalledOnce();
    const [profile, options] = fake.launchPersistentContext.mock.calls[0]!;
    expect(profile).toContain("rea-web-screenshot-");
    expect(options).toMatchObject({
      executablePath: "/opt/chromium/chrome",
      headless: true,
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "reduce",
      serviceWorkers: "block",
      handleSIGHUP: false,
      handleSIGINT: false,
      handleSIGTERM: false,
      chromiumSandbox: true,
    });
    if (options === undefined) throw new Error("expected launch options");
    expect(options.env).toMatchObject({
      LANG: "en_US.UTF-8",
      PATH: "/usr/bin",
    });
    expect(fake.page.goto).toHaveBeenCalledWith(
      "https://app.example.test/dashboard",
      expect.objectContaining({ waitUntil: "load" }),
    );
    expect(fake.page.screenshot).toHaveBeenCalledWith({
      type: "png",
      fullPage: false,
    });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      browser: {
        product: "HeadlessChrome/140.0.0.0",
        protocol_version: "1.3",
        revision: "140.0",
        user_agent: "Mozilla/5.0 fixture",
        js_version: "14.0",
      },
      target: {
        target_id: "owned-page",
        url: "https://app.example.test/dashboard",
        origin: "https://app.example.test",
      },
      viewport: { width: 1280, height: 720 },
      lifecycle: {
        mode: "owned",
        process_ownership: "provider-owned",
        cleanup: "terminated-owned-process",
      },
      completeness: { status: "complete_within_window" },
      limitations: expect.arrayContaining([
        expect.stringContaining("visible viewport"),
        expect.stringContaining("terminated after capture"),
      ]),
    });
  });

  it("honors the selected viewport", async () => {
    const fake = fakeContext({
      viewport: { width: 800, height: 600 },
      screenshotCall: async () => png(800, 600),
    });
    const result = await run(
      {
        url: "https://app.example.test/",
        viewport: { width: 800, height: 600 },
      },
      fake,
    );
    expect(fake.launchPersistentContext.mock.calls[0]![1]).toMatchObject({
      viewport: { width: 800, height: 600 },
    });
    expect(result.viewport).toEqual({ width: 800, height: 600 });
  });

  it("refuses a missing or relative executable before launching", async () => {
    for (const [selected, reason] of [
      [undefined, "missing_browser_executable"],
      ["relative/chrome", "invalid_browser_executable"],
    ] as const) {
      const fake = fakeContext();
      const failure = await captureOwnedPlaywrightScreenshot(
        captureWebScreenshotInputSchema.parse({
          url: "https://app.example.test/",
        }),
        selected === undefined ? {} : { REA_BROWSER_EXECUTABLE: selected },
        {
          launcher: { launchPersistentContext: fake.launchPersistentContext },
        },
      ).catch((cause: unknown) => cause);
      expect(fake.launchPersistentContext).not.toHaveBeenCalled();
      expect(failure).toBeInstanceOf(AnalysisCapabilityUnavailableError);
      expect(failure).toMatchObject({
        providerId: "rea-playwright-browser-scenario",
        operation: "capture_web_screenshot",
        reason,
        userMessage: expect.stringContaining("REA_BROWSER_EXECUTABLE"),
      });
    }
  });

  it("refuses a URL outside explicit allowed_origins before launching", async () => {
    const fake = fakeContext();
    const failure = await run(
      {
        url: "https://app.example.test/",
        allowed_origins: ["https://other.example.test"],
      },
      fake,
    ).catch((cause: unknown) => cause);
    expect(fake.launchPersistentContext).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(BrowserObservationError);
    expect(failure).toMatchObject({
      reason: "target_not_allowed",
      operation: "capture_web_screenshot",
    });
  });

  it("refuses a redirect outside the permitted origin and terminates the browser", async () => {
    const fake = fakeContext({
      finalUrl: "https://other.example.test/landing",
    });
    const failure = await run({ url: "https://app.example.test/" }, fake).catch(
      (cause: unknown) => cause,
    );
    expect(fake.close).toHaveBeenCalledOnce();
    expect(failure).toBeInstanceOf(BrowserObservationError);
    expect(failure).toMatchObject({
      reason: "target_not_allowed",
      operation: "capture_web_screenshot",
    });
  });

  it("rejects a captured image whose dimensions differ from the viewport", async () => {
    const fake = fakeContext({
      screenshotCall: async () => png(640, 480),
    });
    const failure = await run({ url: "https://app.example.test/" }, fake).catch(
      (cause: unknown) => cause,
    );
    expect(fake.close).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({
      reason: "protocol_error",
      operation: "capture_web_screenshot",
    });
  });

  it("cancels before launch and cancels navigation while terminating the browser", async () => {
    const aborted = new AbortController();
    aborted.abort("caller cancelled");
    const before = fakeContext();
    await expect(
      run({ url: "https://app.example.test/" }, before, {
        signal: aborted.signal,
      }),
    ).rejects.toMatchObject({
      reason: "cancelled",
      operation: "capture_web_screenshot",
    });
    expect(before.launchPersistentContext).not.toHaveBeenCalled();

    const controller = new AbortController();
    const during = fakeContext({
      goto: (_url, options) =>
        new Promise((_resolve, reject) => {
          const signal = (options as { signal?: AbortSignal }).signal;
          signal?.addEventListener("abort", () =>
            reject(new Error("navigation aborted")),
          );
          controller.abort("stop");
        }),
    });
    await expect(
      run({ url: "https://app.example.test/" }, during, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      reason: "cancelled",
      operation: "capture_web_screenshot",
    });
    expect(during.close).toHaveBeenCalledOnce();
  });

  it("returns an owned screenshot with incomplete cleanup and retains the lease when close fails", async () => {
    const fake = fakeContext();
    fake.close.mockRejectedValueOnce(new Error("close stuck"));
    const retained: AnalysisCleanupLease[] = [];
    const result = await run({ url: "https://app.example.test/" }, fake, {
      retainCleanup: (lease) => retained.push(lease),
    });
    expect(retained).toHaveLength(1);
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toContain("browser_transport");
    expect(result.lifecycle).toEqual({
      mode: "owned",
      process_ownership: "provider-owned",
      cleanup: "incomplete",
    });
    expect(result.limitations).toContainEqual(
      expect.stringContaining("cleanup could not be confirmed"),
    );
    expect(result.limitations).not.toContainEqual(
      expect.stringContaining("terminated after capture"),
    );
    await retained[0]!.release();
    expect(retained[0]!.released).toBe(true);
  });

  it("passes the command deadline to Playwright and closes a late launch before removing its profile", async () => {
    const events: string[] = [];
    let profilePath = "";
    let launchTimeout: unknown;
    const failure = await captureOwnedPlaywrightScreenshot(
      captureWebScreenshotInputSchema.parse({
        url: "https://app.example.test/",
        command_timeout_ms: 40,
      }),
      environment,
      {
        launcher: {
          launchPersistentContext: (profile, options) => {
            profilePath = profile;
            launchTimeout = options?.timeout;
            return new Promise((resolve) => {
              setTimeout(() => {
                resolve({
                  close: async () => {
                    events.push("context.close");
                  },
                } as unknown as BrowserContext);
              }, 80);
            });
          },
        },
        removeDirectory: async (path) => {
          events.push("removeDirectory");
          await rm(path, { recursive: true, force: true });
        },
      },
    ).catch((cause: unknown) => cause);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(launchTimeout).toBe(40);
    expect(failure).toMatchObject({
      reason: "timeout",
      operation: "capture_web_screenshot",
      diagnostics: expect.objectContaining({
        phase: "launch",
        command_timeout_ms: 40,
      }),
    });
    expect(events).toEqual(["context.close", "removeDirectory"]);
    await expect(access(profilePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("cancels a pending launch and removes its profile only after the late browser closes", async () => {
    const events: string[] = [];
    const controller = new AbortController();
    const retained: AnalysisCleanupLease[] = [];
    const close = vi.fn(async () => {
      events.push("context.close");
    });
    let profilePath = "";
    let settleLaunch!: (context: BrowserContext) => void;
    const launch = vi.fn<ScenarioBrowserLauncher["launchPersistentContext"]>(
      (profile) => {
        profilePath = profile;
        return new Promise<BrowserContext>((resolve) => {
          settleLaunch = resolve;
        });
      },
    );
    const capture = captureOwnedPlaywrightScreenshot(
      captureWebScreenshotInputSchema.parse({
        url: "https://app.example.test/",
        command_timeout_ms: 50,
      }),
      environment,
      {
        launcher: { launchPersistentContext: launch },
        platform: "linux",
        signal: controller.signal,
        retainCleanup: (lease) => retained.push(lease),
        removeDirectory: async (path) => {
          events.push("removeDirectory");
          await rm(path, { recursive: true, force: true });
        },
      },
    ).catch((cause: unknown) => cause);
    await waitFor(() => expect(launch).toHaveBeenCalledOnce());
    controller.abort("caller cancelled");
    await expect(capture).resolves.toMatchObject({
      reason: "cancelled",
      operation: "capture_web_screenshot",
    });
    await waitFor(() => expect(retained).toHaveLength(1));
    expect(retained[0]!.cleanupResources).toEqual([
      "browser_process",
      "browser_profile",
    ]);
    expect(close).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    await expect(access(profilePath)).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 80));
    settleLaunch({ close } as unknown as BrowserContext);
    await waitFor(() => expect(retained[0]!.released).toBe(true));
    expect(close).toHaveBeenCalledOnce();
    expect(events).toEqual(["context.close", "removeDirectory"]);
    await expect(access(profilePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("reports only the profile when a late browser closes before profile removal fails", async () => {
    const controller = new AbortController();
    const retained: AnalysisCleanupLease[] = [];
    const close = vi.fn(async () => undefined);
    let profilePath = "";
    let settleLaunch!: (context: BrowserContext) => void;
    const launch = vi.fn<ScenarioBrowserLauncher["launchPersistentContext"]>(
      (profile) => {
        profilePath = profile;
        return new Promise<BrowserContext>((resolve) => {
          settleLaunch = resolve;
        });
      },
    );
    let removalAttempts = 0;
    const removalFailure = new Error("profile busy");
    const removeDirectory = vi.fn(async (path: string) => {
      removalAttempts += 1;
      if (removalAttempts === 1) throw removalFailure;
      await rm(path, { recursive: true, force: true });
    });
    const capture = captureOwnedPlaywrightScreenshot(
      captureWebScreenshotInputSchema.parse({
        url: "https://app.example.test/",
        command_timeout_ms: 50,
      }),
      environment,
      {
        launcher: { launchPersistentContext: launch },
        platform: "linux",
        signal: controller.signal,
        retainCleanup: (lease) => retained.push(lease),
        removeDirectory,
      },
    ).catch((cause: unknown) => cause);
    await waitFor(() => expect(launch).toHaveBeenCalledOnce());
    controller.abort("caller cancelled");
    await expect(capture).resolves.toMatchObject({
      reason: "cancelled",
      operation: "capture_web_screenshot",
    });
    await waitFor(() => expect(retained).toHaveLength(1));
    settleLaunch({ close } as unknown as BrowserContext);
    await waitFor(() => expect(removeDirectory).toHaveBeenCalledOnce());
    expect(close).toHaveBeenCalledOnce();
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toEqual(["browser_profile"]);
    await expect(access(profilePath)).resolves.toBeUndefined();
    await expect(retained[0]!.release()).resolves.toBeUndefined();
    expect(retained[0]!.released).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(removeDirectory).toHaveBeenCalledTimes(2);
    await expect(access(profilePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses a main-frame navigation outside allowed_origins during screenshot capture", async () => {
    const fake = fakeContext();
    vi.mocked(fake.page.screenshot).mockImplementationOnce(async () => {
      fake.navigate("https://other.example.test/landing");
      return png();
    });
    const failure = await run({ url: "https://app.example.test/" }, fake).catch(
      (cause: unknown) => cause,
    );
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.page.off).toHaveBeenCalledWith(
      "framenavigated",
      expect.any(Function),
    );
    expect(failure).toMatchObject({
      reason: "target_not_allowed",
      operation: "capture_web_screenshot",
    });
  });

  it("rejects a main-frame document change within the allowed origin during screenshot capture", async () => {
    const fake = fakeContext();
    vi.mocked(fake.page.screenshot).mockImplementationOnce(async () => {
      fake.navigate("https://app.example.test/next");
      return png();
    });
    const failure = await run({ url: "https://app.example.test/" }, fake).catch(
      (cause: unknown) => cause,
    );
    expect(fake.close).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({
      reason: "target_changed",
      operation: "capture_web_screenshot",
    });
  });

  it("ignores child-frame navigation during screenshot capture", async () => {
    const fake = fakeContext();
    vi.mocked(fake.page.screenshot).mockImplementationOnce(async () => {
      fake.navigate("https://other.example.test/frame", fake.childFrame);
      return png();
    });
    const result = await run({ url: "https://app.example.test/" }, fake);
    expect(result.target.url).toBe("https://app.example.test/");
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("bounds CDP session attach and detaches a late session after the command deadline", async () => {
    const fake = fakeContext();
    let resolveAttach: ((session: CDPSession) => void) | undefined;
    fake.newCDPSession.mockImplementationOnce(
      () =>
        new Promise<CDPSession>((resolve) => {
          resolveAttach = resolve;
        }),
    );
    const retained: AnalysisCleanupLease[] = [];
    const failure = await run(
      { url: "https://app.example.test/", command_timeout_ms: 40 },
      fake,
      { retainCleanup: (lease) => retained.push(lease) },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      reason: "timeout",
      operation: "capture_web_screenshot",
      diagnostics: expect.objectContaining({
        phase: "command",
        method: "Target.attachToTarget",
        command_timeout_ms: 40,
      }),
    });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(retained).toHaveLength(1);
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toContain("browser_transport");
    resolveAttach?.(fake.cdp as unknown as CDPSession);
    await waitFor(() => expect(fake.cdp.detach).toHaveBeenCalledOnce());
    await waitFor(() => expect(retained[0]!.released).toBe(true));
  });

  it("bounds CDP session detach and retains the session until detach settles", async () => {
    const fake = fakeContext();
    let resolveDetach: (() => void) | undefined;
    fake.cdp.detach.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDetach = resolve;
        }),
    );
    const retained: AnalysisCleanupLease[] = [];
    const failure = await run(
      { url: "https://app.example.test/", command_timeout_ms: 40 },
      fake,
      { retainCleanup: (lease) => retained.push(lease) },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      reason: "timeout",
      operation: "capture_web_screenshot",
      diagnostics: expect.objectContaining({
        phase: "command",
        method: "Target.detachFromTarget",
        command_timeout_ms: 40,
      }),
    });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(retained).toHaveLength(1);
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toContain("browser_transport");
    resolveDetach?.();
    await waitFor(() => expect(retained[0]!.released).toBe(true));
  });

  it("cancels a hung CDP session detach and retains the session until detach settles", async () => {
    const fake = fakeContext();
    const controller = new AbortController();
    let resolveDetach: (() => void) | undefined;
    fake.cdp.detach.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDetach = resolve;
          controller.abort("stop");
        }),
    );
    const retained: AnalysisCleanupLease[] = [];
    const failure = await run(
      { url: "https://app.example.test/", command_timeout_ms: 4_000 },
      fake,
      {
        signal: controller.signal,
        retainCleanup: (lease) => retained.push(lease),
      },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      reason: "cancelled",
      operation: "capture_web_screenshot",
    });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(retained).toHaveLength(1);
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toContain("browser_transport");
    resolveDetach?.();
    await waitFor(() => expect(retained[0]!.released).toBe(true));
  });

  it("does not leave an unhandled rejection when cancellation precedes a failing detach", async () => {
    const fake = fakeContext();
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (cause: unknown): void => {
      unhandled.push(cause);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      fake.cdp.send.mockImplementationOnce(async () => {
        controller.abort("stop");
        throw new Error("version failed");
      });
      fake.cdp.detach.mockRejectedValueOnce(new Error("detach failed"));
      const failure = await run(
        { url: "https://app.example.test/", command_timeout_ms: 4_000 },
        fake,
        { signal: controller.signal },
      ).catch((cause: unknown) => cause);
      expect(failure).toMatchObject({
        reason: "cancelled",
        operation: "capture_web_screenshot",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("preserves a CDP command failure when detach also hangs and retains the session", async () => {
    const fake = fakeContext();
    fake.cdp.send.mockRejectedValueOnce(new Error("version failed"));
    let resolveDetach: (() => void) | undefined;
    fake.cdp.detach.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDetach = resolve;
        }),
    );
    const retained: AnalysisCleanupLease[] = [];
    const failure = await run(
      { url: "https://app.example.test/", command_timeout_ms: 40 },
      fake,
      { retainCleanup: (lease) => retained.push(lease) },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ message: "version failed" });
    expect(failure).not.toMatchObject({ reason: "timeout" });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(retained).toHaveLength(1);
    expect(retained[0]!.released).toBe(false);
    expect(retained[0]!.cleanupResources).toContain("browser_transport");
    resolveDetach?.();
    await waitFor(() => expect(retained[0]!.released).toBe(true));
  });

  it("records captured_at when the screenshot returns, before browser cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const fake = fakeContext({
      screenshotCall: async () => {
        vi.setSystemTime(new Date("2026-01-01T00:00:05.000Z"));
        return png();
      },
    });
    fake.close.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
    });
    const result = await run({ url: "https://app.example.test/" }, fake);
    expect(result.captured_at).toBe("2026-01-01T00:00:05.000Z");
  });
});

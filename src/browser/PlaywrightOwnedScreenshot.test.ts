import { access, rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { captureWebScreenshotInputSchema } from "../domain/webScreenshot.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import { pngFromIdat } from "../../tests/fixtures/pngChunk.js";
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
    context: () => contextRef,
  } as unknown as Page;
  const cdp = {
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
    newCDPSession: async () => cdp,
    close,
  } as unknown as BrowserContext;
  contextRef = context;
  const launchPersistentContext = vi.fn<
    ScenarioBrowserLauncher["launchPersistentContext"]
  >(async () => context);
  return { context, page, cdp, close, launchPersistentContext, requests };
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
    await retained[0]!.release();
    expect(retained[0]!.released).toBe(true);
  });

  it("closes a late launch before removing its profile when the command deadline expires", async () => {
    const { errors } = await import("playwright-core");
    const events: string[] = [];
    let profilePath = "";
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
            const timeout = options?.timeout ?? 0;
            if (timeout !== 0)
              return new Promise((_resolve, reject) => {
                setTimeout(() => {
                  events.push("native-timeout");
                  reject(new errors.TimeoutError("native launch deadline"));
                }, timeout);
                setTimeout(() => events.push("late-browser-write"), 80);
              });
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
    expect(failure).toMatchObject({
      reason: "timeout",
      operation: "capture_web_screenshot",
    });
    expect(events).toEqual(["context.close", "removeDirectory"]);
    await expect(access(profilePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

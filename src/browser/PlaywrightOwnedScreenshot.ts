import { isAbsolute } from "node:path";
import type { Page } from "playwright-core";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { DEFAULT_CDP_COMMAND_TIMEOUT_MS } from "../domain/browserDeadline.js";
import { classifyBrowserCompleteness } from "../domain/browserCompleteness.js";
import {
  BrowserObservationError,
  browserCleanupObservation,
} from "../domain/browserObservationError.js";
import {
  browserUrlTargetIdentity,
  sanitizeBrowserUrl,
} from "../domain/browserObservation.js";
import { readPngHeaderDimensions } from "../domain/pngHeader.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import {
  createWebScreenshotArtifact,
  type CaptureWebScreenshotInput,
  type WebScreenshot,
  webScreenshotSchema,
} from "../domain/webScreenshot.js";
import type { AnalysisCleanupLease } from "../resources/index.js";
import { cdpOriginScopeRefusal } from "./CdpOriginScopeError.js";
import { newPlaywrightCdpSession } from "./PlaywrightCdpSession.js";
import {
  failBrowserOpen,
  launchOwnedPlaywrightBrowser,
  throwIfOperationCancelled,
  type OpenedScenarioBrowser,
  type ScenarioBrowserLauncher,
} from "./PlaywrightScenarioBrowser.js";
import { withScenarioCommandDeadline } from "./ScenarioCommandDeadline.js";

const OPERATION = "capture_web_screenshot" as const;
const PROVIDER_ID = "rea-playwright-browser-scenario";
const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

export interface OwnedScreenshotOptions {
  readonly launcher?: Pick<ScenarioBrowserLauncher, "launchPersistentContext">;
  readonly signal?: AbortSignal | undefined;
  readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
  readonly platform?: NodeJS.Platform;
  readonly removeDirectory?: (path: string) => Promise<void>;
}

const allowedOriginsFor = (
  input: CaptureWebScreenshotInput,
): readonly string[] => {
  if (input.allowed_origins.length > 0) return input.allowed_origins;
  const url = input.url;
  return url === undefined ? [] : [new URL(url).origin];
};

const requireExecutable = (
  environment: Readonly<Record<string, string | undefined>>,
): string => {
  const executable = environment.REA_BROWSER_EXECUTABLE;
  if (
    executable !== undefined &&
    executable.length > 0 &&
    isAbsolute(executable)
  )
    return executable;
  throw new AnalysisCapabilityUnavailableError(
    PROVIDER_ID,
    OPERATION,
    executable === undefined || executable.length === 0
      ? "missing_browser_executable"
      : "invalid_browser_executable",
    {
      userMessage:
        "Provide an absolute REA_BROWSER_EXECUTABLE for a caller-supplied Chromium browser. REA installs no browser.",
      remediationAction: toolSetupRemediation(
        "chromium",
        "Set REA_BROWSER_EXECUTABLE to the absolute path of a Chromium-based browser.",
      ),
      ...(executable === undefined || executable.length === 0
        ? {}
        : { diagnostics: { executable } }),
    },
  );
};

const abortable = async <T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> => {
  throwIfOperationCancelled(signal, OPERATION);
  if (signal === undefined) return work();
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      try {
        throwIfOperationCancelled(signal, OPERATION);
      } catch (cause: unknown) {
        reject(cause);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    work().then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(cause);
      },
    );
  });
};

const protocolError = (cause?: unknown): BrowserObservationError =>
  new BrowserObservationError(OPERATION, "protocol_error", { cause });

const versionFacts = async (
  page: Page,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<WebScreenshot["browser"]> => {
  const session = await abortable(signal, () =>
    newPlaywrightCdpSession(page.context(), page, OPERATION),
  );
  try {
    const facts = await withScenarioCommandDeadline(
      () => abortable(signal, () => session.send("Browser.getVersion")),
      timeoutMs,
      "command",
      "Browser.getVersion",
      undefined,
      {},
      OPERATION,
    );
    return {
      product: facts.product,
      protocol_version: facts.protocolVersion,
      revision: facts.revision,
      user_agent: facts.userAgent,
      js_version: facts.jsVersion,
    };
  } finally {
    await session.detach().catch(() => undefined);
  }
};

const completeCapture = async (
  opened: OpenedScenarioBrowser,
  result: (cleanup: "terminated-owned-process" | "incomplete") => WebScreenshot,
  options: OwnedScreenshotOptions,
): Promise<WebScreenshot> => {
  try {
    await opened.cleanup.close();
    return result("terminated-owned-process");
  } catch (cause: unknown) {
    options.retainCleanup?.(opened.cleanup.cleanupLease);
    const observation = browserCleanupObservation(cause);
    const screenshot = result("incomplete");
    return webScreenshotSchema.parse({
      ...screenshot,
      limitations: [
        ...screenshot.limitations,
        `Owned browser cleanup could not be confirmed (${observation.reason}); the provider retains the owned process and profile for retry.`,
      ],
    });
  }
};

/** Launch a disposable Chromium, load one HTTP(S) URL, capture its viewport, and tear it down. */
export const captureOwnedPlaywrightScreenshot = async (
  input: CaptureWebScreenshotInput,
  environment: Readonly<Record<string, string | undefined>>,
  options: OwnedScreenshotOptions = {},
): Promise<WebScreenshot> => {
  const url = input.url;
  if (url === undefined) throw new Error("Owned screenshot requires a url");
  throwIfOperationCancelled(options.signal, OPERATION);
  const executablePath = requireExecutable(environment);
  const allowedOrigins = allowedOriginsFor(input);
  const inputOrigin = new URL(url).origin;
  if (!allowedOrigins.includes(inputOrigin))
    throw cdpOriginScopeRefusal(OPERATION);
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  const timeoutMs = input.command_timeout_ms ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
  const signal = options.signal;
  let opened: OpenedScenarioBrowser | undefined;
  try {
    opened = await launchOwnedPlaywrightBrowser(
      {
        operation: OPERATION,
        providerId: PROVIDER_ID,
        profilePrefix: "rea-web-screenshot-",
        executablePath,
        headless: true,
        viewport: { ...viewport, deviceScaleFactor: 1 },
        locale: "en-US",
        timezoneId: "UTC",
        colorScheme: "light",
        reducedMotion: "reduce",
        serviceWorkers: "block",
        commandTimeoutMs: timeoutMs,
      },
      environment,
      {
        ...(options.launcher === undefined
          ? {}
          : { launcher: options.launcher }),
        ...(signal === undefined ? {} : { signal }),
        ...(options.retainCleanup === undefined
          ? {}
          : { retainCleanup: options.retainCleanup }),
        ...(options.platform === undefined
          ? {}
          : { platform: options.platform }),
        ...(options.removeDirectory === undefined
          ? {}
          : { removeDirectory: options.removeDirectory }),
      },
    );
    const page = opened.page;
    const browser = await versionFacts(page, signal, timeoutMs);
    await withScenarioCommandDeadline(
      () =>
        abortable(signal, async () => {
          await page.goto(url, {
            waitUntil: "load",
            timeout: timeoutMs,
          });
        }),
      timeoutMs,
      "command",
      "Page.navigate",
      undefined,
      {},
      OPERATION,
    );
    throwIfOperationCancelled(signal, OPERATION);
    const finalUrl = page.url();
    const identity = browserUrlTargetIdentity(finalUrl);
    if (
      identity.kind !== "url" ||
      identity.origin === null ||
      !allowedOrigins.includes(identity.origin)
    )
      throw cdpOriginScopeRefusal(OPERATION);
    const png = await withScenarioCommandDeadline(
      () =>
        abortable(signal, async () => {
          throwIfOperationCancelled(signal, OPERATION);
          const captured = await page.screenshot({
            type: "png",
            fullPage: false,
          });
          throwIfOperationCancelled(signal, OPERATION);
          return captured;
        }),
      timeoutMs,
      "command",
      "Page.captureScreenshot",
      undefined,
      {},
      OPERATION,
    );
    const dimensions = readPngHeaderDimensions(png);
    if (
      dimensions === undefined ||
      dimensions.width !== viewport.width ||
      dimensions.height !== viewport.height
    )
      throw protocolError();
    const sanitized = sanitizeBrowserUrl(finalUrl);
    if (sanitized.origin === null || !allowedOrigins.includes(sanitized.origin))
      throw cdpOriginScopeRefusal(OPERATION);
    const artifact = createWebScreenshotArtifact(png);
    const completeness = classifyBrowserCompleteness({
      policyFilteredSections: new Set(),
      attachLimitedSections: new Set(),
      truncatedSections: new Set(),
      unavailableSections: new Set(),
      excluded: [],
      droppedEvents: {
        scripts: 0,
        network_requests: 0,
        console_events: 0,
        websocket_connections: 0,
        websocket_frames: 0,
        webmcp_tools: 0,
        timeline_events: 0,
      },
    });
    const openedBrowser = opened;
    return await completeCapture(
      openedBrowser,
      (cleanup) =>
        webScreenshotSchema.parse({
          browser,
          target: {
            target_id: "owned-page",
            url: sanitized.url,
            origin: sanitized.origin,
          },
          captured_at: new Date().toISOString(),
          viewport: { width: viewport.width, height: viewport.height },
          artifact,
          lifecycle: {
            mode: "owned",
            process_ownership: "provider-owned",
            cleanup,
          },
          completeness,
          limitations: [
            "The screenshot captures only the visible viewport after the load event; the operation does not scroll, run scenario actions, navigate beyond the requested URL, or send page-evaluation probes.",
            "The owned browser was launched by REA with a private profile and terminated after capture; its host platform and architecture are not reported in this Evidence.",
            "The owned browser runs headless at locale en-US, timezone UTC, light color scheme, reduced motion, device scale factor 1, and with service workers blocked.",
          ],
        }),
      options,
    );
  } catch (cause: unknown) {
    if (opened === undefined) throw cause;
    return await failBrowserOpen(
      opened.cleanup.cleanupLease,
      cause,
      options.retainCleanup,
      OPERATION,
    );
  }
};

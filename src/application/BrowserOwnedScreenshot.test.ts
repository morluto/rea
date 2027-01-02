import { describe, expect, it, vi } from "vitest";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { classifyBrowserCompleteness } from "../domain/browserCompleteness.js";
import { parseEvidence } from "../domain/evidence.js";
import { ok } from "../domain/result.js";
import {
  captureWebScreenshotInputSchema,
  createWebScreenshotArtifact,
  webScreenshotSchema,
  type CaptureWebScreenshotInput,
  type OwnedCaptureWebScreenshotInput,
  type WebScreenshot,
} from "../domain/webScreenshot.js";
import type { BrowserObservationPort } from "../ports/BrowserObservationPort.js";
import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import { pngFromIdat } from "../../tests/fixtures/pngChunk.js";
import {
  captureOwnedWebScreenshot,
  captureWebScreenshot,
} from "./BrowserObservationService.js";

const png = (width = 1280, height = 720): Buffer =>
  pngFromIdat(width, height, 6, Buffer.from([1, 2, 3]));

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

const defaultLifecycle: WebScreenshot["lifecycle"] = {
  mode: "owned",
  process_ownership: "provider-owned",
  cleanup: "terminated-owned-process",
};

const screenshot = (
  fields: Partial<Omit<WebScreenshot, "lifecycle">> & {
    readonly lifecycle?: WebScreenshot["lifecycle"] | null;
  } = {},
): WebScreenshot => {
  const { lifecycle = defaultLifecycle, ...rest } = fields;
  return webScreenshotSchema.parse({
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
    captured_at: "2026-12-16T00:00:00.000Z",
    viewport: { width: 800, height: 600 },
    artifact: createWebScreenshotArtifact(png(800, 600)),
    completeness,
    limitations: ["Owned screenshot limitation."],
    ...(lifecycle === null ? {} : { lifecycle }),
    ...rest,
  });
};

const ownedInput = (
  fields: Record<string, unknown> = {},
): OwnedCaptureWebScreenshotInput =>
  captureWebScreenshotInputSchema.parse({
    url: "https://app.example.test/dashboard",
    viewport: { width: 800, height: 600 },
    ...fields,
  }) as OwnedCaptureWebScreenshotInput;

const scenarioProvider = (
  captureScreenshot?: NonNullable<
    BrowserScenarioCapturePort["captureScreenshot"]
  >,
): BrowserScenarioCapturePort =>
  ({
    identity: () => ({
      id: "rea-playwright-browser-scenario",
      name: "Playwright scenario",
      version: "1",
    }),
    captureScenario: vi.fn(),
    ...(captureScreenshot === undefined ? {} : { captureScreenshot }),
  }) as unknown as BrowserScenarioCapturePort;

describe("captureOwnedWebScreenshot", () => {
  it("admits the provider result as owned Evidence with process isolation and no generic host limitation", async () => {
    const captured = screenshot();
    const capture = vi.fn<
      NonNullable<BrowserScenarioCapturePort["captureScreenshot"]>
    >(async () => ok(captured));
    const result = await captureOwnedWebScreenshot(
      scenarioProvider(capture),
      ownedInput(),
    );
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0]![0]).toMatchObject({
      url: "https://app.example.test/dashboard",
      viewport: { width: 800, height: 600 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const evidence = parseEvidence(result.value);
    expect(evidence).toMatchObject({
      predicate_type: "rea.web-screenshot",
      operation: "capture_web_screenshot",
      confidence: "observed",
      authority: "external-service",
      parameters: {
        mode: "owned",
        url: "https://app.example.test/dashboard",
        viewport: { width: 800, height: 600 },
        allowed_origins: ["https://app.example.test"],
      },
      normalized_result: captured,
      environment: {
        id: "HeadlessChrome/140.0.0.0@140.0",
        platform: "unknown",
        architecture: "unknown",
        isolation: "process",
      },
      limitations: ["Owned screenshot limitation."],
    });
    expect(evidence.parameters).not.toHaveProperty("lifecycle");
    expect(evidence.limitations).not.toContain(
      "Browser host platform and architecture were not observed.",
    );
  });

  it("records the default viewport, explicit allowed origins, and command timeout", async () => {
    const result = await captureOwnedWebScreenshot(
      scenarioProvider(async () =>
        ok(
          screenshot({
            viewport: { width: 1280, height: 720 },
            artifact: createWebScreenshotArtifact(png()),
          }),
        ),
      ),
      ownedInput({
        url: "https://app.example.test/",
        viewport: undefined,
        allowed_origins: [
          "https://app.example.test",
          "https://cdn.example.test",
        ],
        command_timeout_ms: 5000,
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        parameters: {
          mode: "owned",
          url: "https://app.example.test/",
          viewport: { width: 1280, height: 720 },
          allowed_origins: [
            "https://app.example.test",
            "https://cdn.example.test",
          ],
          command_timeout_ms: 5000,
        },
      },
    });
  });

  it("refuses when no owned screenshot opener is configured", async () => {
    const result = await captureOwnedWebScreenshot(
      scenarioProvider(),
      ownedInput(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
    expect(result.error).toMatchObject({
      providerId: "rea-playwright-browser-scenario",
      operation: "capture_web_screenshot",
      reason: "browser scenario provider is not configured",
    });
  });

  it("cancels before calling the provider when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort("stop");
    const capture = vi.fn(async () => ok(screenshot()));
    const result = await captureOwnedWebScreenshot(
      scenarioProvider(capture),
      ownedInput(),
      { signal: controller.signal },
    );
    expect(capture).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
  });

  it("rejects malformed provider output instead of wrapping it as Evidence", async () => {
    const malformed = screenshot();
    const result = await captureOwnedWebScreenshot(
      scenarioProvider(async () =>
        ok({
          ...malformed,
          viewport: { width: 0, height: 0 },
        } as WebScreenshot),
      ),
      ownedInput(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("AnalysisOutputError");
  });
});

describe("captureWebScreenshot passive mode", () => {
  const passiveInput = (): CaptureWebScreenshotInput =>
    captureWebScreenshotInputSchema.parse({
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page",
      allowed_origins: [],
    });

  it("rejects owned input with a passive provider before selecting a target", async () => {
    const captureScreenshot = vi.fn();
    const browser = {
      identity: () => ({ id: "cdp", name: "CDP", version: "1" }),
      captureScreenshot,
    } as unknown as BrowserObservationPort;
    const result = await captureWebScreenshot(browser, ownedInput());
    expect(captureScreenshot).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["cdp_endpoint"],
          message: "Passive mode requires cdp_endpoint and target_id",
        }),
      ],
    });
  });

  it("keeps passive Evidence without owned lifecycle, isolation, or mode", async () => {
    const passive = screenshot({
      target: {
        target_id: "page",
        url: "https://app.example.test/",
        origin: "https://app.example.test",
      },
      viewport: { width: 1280, height: 720 },
      artifact: createWebScreenshotArtifact(png()),
      lifecycle: null,
    });
    const captureScreenshot = vi.fn(async () => ok(passive));
    const browser = {
      identity: () => ({ id: "cdp", name: "CDP", version: "1" }),
      captureScreenshot,
    } as unknown as BrowserObservationPort;
    const result = await captureWebScreenshot(browser, passiveInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const evidence = parseEvidence(result.value);
    expect(evidence.environment?.isolation ?? "none").not.toBe("process");
    expect(evidence.parameters).not.toHaveProperty("mode");
    expect(evidence.parameters).toMatchObject({
      cdp_endpoint: "http://127.0.0.1:9222",
      target_id: "page",
      allowed_origins: ["https://app.example.test"],
    });
    expect(evidence.limitations).toContain(
      "Browser host platform and architecture were not observed.",
    );
  });
});

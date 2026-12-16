import { crc32 } from "node:zlib";
import { describe, expect, it, onTestFinished } from "vitest";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { captureWebScreenshotInputSchema } from "../../../src/domain/webScreenshot.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  startFakeCdpBrowser,
  type FakeOptions,
} from "../../fixtures/fakeCdpBrowser.js";

// These wire tests validate PNG headers; actual rendering has its own browser lane.
const screenshotData = (width: number, height: number) => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
    "base64",
  );
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
  return { data: bytes.toString("base64") };
};

const viewport = {
  pageX: 0,
  pageY: 0,
  clientWidth: 2,
  clientHeight: 2,
  scale: 1,
};

const metrics = (
  content?: { width: number; height: number },
  devicePixels = 1,
) => ({
  visualViewport: {
    ...viewport,
    clientWidth: viewport.clientWidth * devicePixels,
    clientHeight: viewport.clientHeight * devicePixels,
  },
  cssVisualViewport: viewport,
  ...(content === undefined
    ? {}
    : { cssContentSize: { x: 0, y: 0, ...content } }),
});

const capture = async (
  settings: Record<string, unknown>,
  options: {
    readonly content?: { width: number; height: number };
    readonly image?: { width: number; height: number };
    readonly failClear?: boolean;
    readonly devicePixels?: number;
  } = {},
) => {
  const fake: FakeOptions = {
    commandResult: ({ method }) => {
      if (method === "Page.getLayoutMetrics")
        return metrics(options.content, options.devicePixels);
      if (method === "Emulation.setDeviceMetricsOverride") return {};
      if (method === "Emulation.clearDeviceMetricsOverride")
        return options.failClear === true ? undefined : {};
      if (method === "Page.captureScreenshot")
        return screenshotData(
          options.image?.width ?? 2,
          options.image?.height ?? 2,
        );
      return undefined;
    },
    ...(options.failClear === true
      ? {
          commandError: ({ method }) =>
            method === "Emulation.clearDeviceMetricsOverride"
              ? { code: -32000, message: "Target closed" }
              : undefined,
        }
      : {}),
  };
  const browser = await startFakeCdpBrowser(fake);
  onTestFinished(() => browser.close());
  const result = await new CdpBrowserProvider().captureScreenshot(
    captureWebScreenshotInputSchema.parse({
      cdp_endpoint: browser.endpoint,
      allowed_origins: [browser.allowedOrigin],
      target_id: "allowed-page",
      ...settings,
    }),
  );
  const sent = browser.commands
    .map(({ method, params }) => ({ method, params }))
    .filter(
      ({ method }) =>
        method.startsWith("Emulation.") ||
        method === "Page.captureScreenshot" ||
        method === "Page.getLayoutMetrics",
    );
  return { result, sent };
};

describe("screenshot capture settings", () => {
  it("keeps an ordinary capture free of emulation and records its settings", async () => {
    const { result, sent } = await capture({});
    if (!result.ok) throw result.error;
    expect(sent.some(({ method }) => method.startsWith("Emulation."))).toBe(
      false,
    );
    expect(result.value).toMatchObject({
      settings: { full_page: false, viewport: null },
      page: null,
    });
  });

  it("emulates the caller's viewport for the capture and clears it afterwards", async () => {
    const { result, sent } = await capture({
      viewport: { width: 2, height: 2, device_scale_factor: 2 },
    });
    if (!result.ok) throw result.error;
    expect(sent[0]).toEqual({
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 2, height: 2, deviceScaleFactor: 2, mobile: false },
    });
    expect(sent.at(-1)).toEqual({
      method: "Emulation.clearDeviceMetricsOverride",
      params: {},
    });
    expect(result.value.settings).toEqual({
      full_page: false,
      viewport: { width: 2, height: 2, device_scale_factor: 2 },
    });
    expect(result.value.limitations).toContain(
      "The viewport override resizes the page layout during capture, and page scripts can observe the resize. Clearing it afterwards also clears any device metrics override set before the capture.",
    );
  });

  it("clears the override when the capture fails, and reports a failed clear", async () => {
    const failed = await capture(
      { viewport: { width: 2, height: 2 } },
      // A zero-width PNG header is an unreadable capture.
      { image: { width: 0, height: 2 } },
    );
    expect(failed.result.ok).toBe(false);
    expect(failed.sent.at(-1)?.method).toBe(
      "Emulation.clearDeviceMetricsOverride",
    );

    const { result } = await capture(
      { viewport: { width: 2, height: 2 } },
      { failClear: true },
    );
    if (!result.ok) throw result.error;
    expect(result.value.limitations).toContain(
      "REA could not clear its viewport override; the page keeps the emulated size until another override replaces it or the target closes.",
    );
  });

  it("keeps a failed clear beside the capture failure", async () => {
    const { result } = await capture(
      { viewport: { width: 2, height: 2 } },
      { image: { width: 0, height: 2 }, failClear: true },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({ reason: "protocol_error" });
    expect(result.error.secondaryFailures).toEqual([
      expect.objectContaining({
        reason: "cleanup_failed",
        detail:
          "REA could not clear its viewport override; the page keeps the emulated size until another override replaces it or the target closes.",
      }),
    ]);
  });

  it("runs one capture's override at a time on a target", async () => {
    const browser = await startFakeCdpBrowser({
      commandResult: ({ method }) => {
        if (method === "Page.getLayoutMetrics") return metrics();
        if (method.startsWith("Emulation.")) return {};
        if (method === "Page.captureScreenshot") return screenshotData(2, 2);
        return undefined;
      },
    });
    onTestFinished(() => browser.close());
    const input = (width: number) =>
      captureWebScreenshotInputSchema.parse({
        cdp_endpoint: browser.endpoint,
        allowed_origins: [browser.allowedOrigin],
        target_id: "allowed-page",
        viewport: { width, height: 2 },
      });
    const provider = new CdpBrowserProvider();
    const results = await Promise.all([
      provider.captureScreenshot(input(3)),
      provider.captureScreenshot(input(4)),
    ]);
    for (const result of results) if (!result.ok) throw result.error;
    const emulation = browser.commands
      .filter(({ method }) => method.startsWith("Emulation."))
      .map(({ method, params }) =>
        method === "Emulation.setDeviceMetricsOverride"
          ? `set ${String((params as { width: number }).width)}`
          : "clear",
      );
    expect(emulation).toEqual(["set 3", "clear", "set 4", "clear"]);
  });

  it("captures the whole page layout beyond the viewport", async () => {
    const { result, sent } = await capture(
      { full_page: true },
      { content: { width: 2, height: 6 }, image: { width: 2, height: 6 } },
    );
    if (!result.ok) throw result.error;
    expect(
      sent.filter(({ method }) => method === "Page.captureScreenshot"),
    ).toEqual([
      {
        method: "Page.captureScreenshot",
        params: {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: 2, height: 6, scale: 1 },
        },
      },
    ]);
    expect(result.value).toMatchObject({
      viewport: { width: 2, height: 6 },
      settings: { full_page: true, viewport: null },
      page: {
        content: { width: 2, height: 6 },
        captured: { width: 2, height: 6 },
      },
      completeness: { status: "complete_within_window" },
    });
  });

  it("cuts a page taller than one capture can render and reports it", async () => {
    const { result, sent } = await capture(
      { full_page: true },
      {
        content: { width: 2, height: 20_000 },
        image: { width: 2, height: 16_384 },
      },
    );
    if (!result.ok) throw result.error;
    expect(
      sent.find(({ method }) => method === "Page.captureScreenshot")?.params,
    ).toMatchObject({ clip: { width: 2, height: 16_384 } });
    expect(result.value.page).toEqual({
      content: { width: 2, height: 20_000 },
      captured: { width: 2, height: 16_384 },
    });
    expect(result.value.completeness).toMatchObject({
      status: "truncated",
      truncated_sections: ["screenshot"],
    });
    expect(result.value.limitations).toContain(
      "The page layout is 2 x 20000 CSS pixels; the capture covers 2 x 16384 from its top left, within 16384 device pixels per side.",
    );
  });

  it("cuts a full page at the device scale factor and returns device pixels", async () => {
    const { result, sent } = await capture(
      {
        full_page: true,
        viewport: { width: 2, height: 2, device_scale_factor: 2 },
      },
      {
        devicePixels: 2,
        content: { width: 2, height: 10_000 },
        image: { width: 4, height: 16_384 },
      },
    );
    if (!result.ok) throw result.error;
    expect(
      sent.find(({ method }) => method === "Page.captureScreenshot")?.params,
    ).toMatchObject({
      clip: { x: 0, y: 0, width: 2, height: 8_192, scale: 1 },
    });
    expect(result.value).toMatchObject({
      viewport: { width: 4, height: 16_384 },
      page: {
        content: { width: 2, height: 10_000 },
        captured: { width: 2, height: 8_192 },
      },
      completeness: { status: "truncated", truncated_sections: ["screenshot"] },
    });
  });

  it("refuses a full-page image narrower than the requested area", async () => {
    const { result } = await capture(
      { full_page: true },
      { content: { width: 6, height: 2 }, image: { width: 3, height: 2 } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(projectAnalysisError(result.error))).toContain(
      "The screenshot does not cover the requested page area.",
    );
  });

  it("refuses a full-page image shorter than the requested area", async () => {
    const { result } = await capture(
      { full_page: true },
      { content: { width: 2, height: 6 }, image: { width: 2, height: 3 } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(projectAnalysisError(result.error))).toContain(
      "The screenshot does not cover the requested page area.",
    );
  });
});

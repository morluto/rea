import { describe, expect, it } from "vitest";
import {
  captureWebScreenshotInputSchema,
  webScreenshotSchema,
} from "./webScreenshot.js";

const artifact = {
  sha256: "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  bytes: 1,
  media_type: "image/png",
  data_base64: "AA==",
} as const;

describe("captureWebScreenshotInputSchema", () => {
  it("admits owned mode with a normalized URL and default-free viewport", () => {
    const parsed = captureWebScreenshotInputSchema.parse({
      url: "https://App.Example.test/path",
      allowed_origins: ["https://app.example.test"],
    });
    expect(parsed).toMatchObject({
      url: "https://app.example.test/path",
      allowed_origins: ["https://app.example.test"],
    });
    expect(parsed.cdp_endpoint).toBeUndefined();
    expect(parsed.target_id).toBeUndefined();
    expect(parsed.viewport).toBeUndefined();
  });

  it("admits owned mode with an explicit viewport", () => {
    expect(
      captureWebScreenshotInputSchema.parse({
        url: "https://app.example.test/",
        viewport: { width: 800, height: 600 },
      }).viewport,
    ).toEqual({ width: 800, height: 600 });
  });

  it("keeps passive mode unchanged", () => {
    expect(
      captureWebScreenshotInputSchema.parse({
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: "page-1",
      }),
    ).toMatchObject({
      cdp_endpoint: { recorded: "http://127.0.0.1:9222" },
      target_id: "page-1",
    });
  });

  it("refuses mixed, incomplete, and cross-mode fields", () => {
    expect(
      captureWebScreenshotInputSchema.safeParse({
        url: "https://app.example.test/",
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: "page-1",
        viewport: { width: 1, height: 1 },
      }).success,
    ).toBe(false);
    expect(
      captureWebScreenshotInputSchema.safeParse({
        url: "https://app.example.test/",
        allowed_file_paths: ["/tmp/page.html"],
      }).success,
    ).toBe(false);
    expect(
      captureWebScreenshotInputSchema.safeParse({
        url: "https://app.example.test/",
        discovery_timeout_ms: 1000,
      }).success,
    ).toBe(false);
    expect(
      captureWebScreenshotInputSchema.safeParse({
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: "page-1",
        viewport: { width: 1, height: 1 },
      }).success,
    ).toBe(false);
    expect(
      captureWebScreenshotInputSchema.safeParse({
        cdp_endpoint: "http://127.0.0.1:9222",
      }).success,
    ).toBe(false);
    expect(captureWebScreenshotInputSchema.safeParse({}).success).toBe(false);
    expect(
      captureWebScreenshotInputSchema.safeParse({
        url: "https://user:secret@app.example.test/",
      }).success,
    ).toBe(false);
  });
});

describe("webScreenshotSchema", () => {
  const base = {
    browser: {
      product: "Chromium",
      protocol_version: "1.3",
      revision: "1",
      user_agent: "ua",
      js_version: "1",
    },
    target: {
      target_id: "owned-page",
      url: "https://app.example.test/",
      origin: "https://app.example.test",
    },
    captured_at: "2026-01-01T00:00:00.000Z",
    viewport: { width: 1, height: 1 },
    artifact,
    completeness: {
      status: "complete_within_window",
      conditions: ["complete_within_window"],
      policy_filtered_sections: [],
      attach_limited_sections: [],
      truncated_sections: [],
      unavailable_sections: [],
      excluded: [],
      dropped_events: {
        scripts: 0,
        network_requests: 0,
        console_events: 0,
        websocket_connections: 0,
        websocket_frames: 0,
        webmcp_tools: 0,
        timeline_events: 0,
        total: 0,
      },
    },
    limitations: [],
  };

  it("accepts owned lifecycle and passive omission", () => {
    expect(webScreenshotSchema.parse(base).lifecycle).toBeUndefined();
    expect(
      webScreenshotSchema.parse({
        ...base,
        lifecycle: {
          mode: "owned",
          process_ownership: "provider-owned",
          cleanup: "terminated-owned-process",
        },
      }).lifecycle,
    ).toEqual({
      mode: "owned",
      process_ownership: "provider-owned",
      cleanup: "terminated-owned-process",
    });
  });

  it("refuses lifecycle states that do not describe an owned process", () => {
    expect(
      webScreenshotSchema.safeParse({
        ...base,
        lifecycle: {
          mode: "owned",
          process_ownership: "external",
          cleanup: "terminated-owned-process",
        },
      }).success,
    ).toBe(false);
    expect(
      webScreenshotSchema.safeParse({
        ...base,
        lifecycle: {
          mode: "owned",
          process_ownership: "provider-owned",
          cleanup: "released",
        },
      }).success,
    ).toBe(false);
  });
});

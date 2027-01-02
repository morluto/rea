import { describe, expect, onTestFinished, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { err, ok } from "../../../src/domain/result.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { classifyBrowserCompleteness } from "../../../src/domain/browserCompleteness.js";
import { AnalysisCapabilityUnavailableError } from "../../../src/domain/analysisErrorCore.js";
import type { BrowserObservationPort } from "../../../src/ports/BrowserObservationPort.js";
import type { BrowserScenarioCapturePort } from "../../../src/ports/BrowserScenarioCapturePort.js";
import type { OptionalProviderLoadFailures } from "../../../src/ports/OptionalObservationProviders.js";
import { createServer } from "../../../src/server/createServer.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { pngFromIdat } from "../../fixtures/pngChunk.js";
import { createTestMcp, mcpTest } from "../../support/mcp/mcpFixture.js";
import {
  createWebScreenshotArtifact,
  webScreenshotSchema,
  type OwnedCaptureWebScreenshotInput,
  type WebScreenshot,
} from "../../../src/domain/webScreenshot.js";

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

const screenshot = (
  target: { target_id: string; url: string; origin: string },
  lifecycle: WebScreenshot["lifecycle"] = undefined,
): WebScreenshot =>
  webScreenshotSchema.parse({
    browser: {
      product: "HeadlessChrome/140.0.0.0",
      protocol_version: "1.3",
      revision: "140.0",
      user_agent: "Mozilla/5.0 fixture",
      js_version: "14.0",
    },
    target,
    captured_at: "2026-12-16T00:00:00.000Z",
    viewport: { width: 800, height: 600 },
    artifact: createWebScreenshotArtifact(
      pngFromIdat(800, 600, 6, Buffer.from([1, 2, 3])),
    ),
    ...(lifecycle === undefined ? {} : { lifecycle }),
    completeness,
    limitations: [
      lifecycle === undefined ? "Passive limitation." : "Owned limitation.",
    ],
  });

const ownedShot = screenshot(
  {
    target_id: "owned-page",
    url: "https://app.example.test/dashboard",
    origin: "https://app.example.test",
  },
  {
    mode: "owned",
    process_ownership: "provider-owned",
    cleanup: "terminated-owned-process",
  },
);

const passiveShot = screenshot({
  target_id: "page",
  url: "https://app.example.test/",
  origin: "https://app.example.test",
});

const fakeBrowser = () => {
  const captureScreenshot = vi.fn<
    NonNullable<BrowserObservationPort["captureScreenshot"]>
  >(async () => ok(passiveShot));
  return {
    port: {
      identity: () => ({
        id: "rea-cdp-browser",
        name: "CDP browser fixture",
        version: "1",
      }),
      listTargets: vi.fn(),
      inspectPage: vi.fn(),
      analyzeBundle: vi.fn(),
      observeSession: vi.fn(),
      discoverWebMcpTools: vi.fn(),
      captureScreenshot,
    } as unknown as BrowserObservationPort,
    captureScreenshot,
  };
};

const fakeScenario = () => {
  const captureScreenshot = vi.fn<
    NonNullable<BrowserScenarioCapturePort["captureScreenshot"]>
  >(async () => ok(ownedShot));
  const close = vi.fn(async () => {});
  return {
    port: {
      identity: () => ({
        id: "rea-playwright-browser-scenario",
        name: "Playwright scenario fixture",
        version: "1",
      }),
      captureScenario: vi.fn(async () =>
        err(
          new AnalysisCapabilityUnavailableError(
            "fixture",
            "capture_browser_scenario",
            "unused",
          ),
        ),
      ),
      captureScreenshot,
      close,
    } as unknown as BrowserScenarioCapturePort,
    captureScreenshot,
    close,
  };
};

const connect = async (
  mcp: ReturnType<typeof createTestMcp>,
  options: {
    readonly browser?: BrowserObservationPort;
    readonly scenario?: BrowserScenarioCapturePort;
    readonly failures?: OptionalProviderLoadFailures;
  } = {},
): Promise<Client> => {
  const session = createTestBinarySession(() => ({
    execute: () => Promise.resolve(observed(null)),
    close: () => Promise.resolve(ok(null)),
  }));
  onTestFinished(async () => {
    await session.close();
  });
  const server = createServer(
    { kind: "session", session },
    {
      environment: { ...process.env },
      ...(options.browser === undefined
        ? {}
        : { browserObservation: options.browser }),
      ...(options.scenario === undefined
        ? {}
        : { browserScenarioCapture: options.scenario }),
      ...(options.failures === undefined
        ? {}
        : { optionalProviderLoadFailures: options.failures }),
      availabilityPolicy: () => ({
        processCaptureEnabled: false,
        browserObservationEnabled: true,
        browserScenarioEnabled: true,
      }),
    },
  );
  return mcp.connect(server);
};

const ownedArgs = {
  url: "https://app.example.test/dashboard",
  viewport: { width: 800, height: 600 },
};

const passiveArgs = {
  cdp_endpoint: "http://127.0.0.1:9222",
  target_id: "page",
  allowed_origins: ["https://app.example.test"],
};

describe("owned capture_web_screenshot through MCP", () => {
  mcpTest(
    "routes owned input to the scenario provider and passive input to the browser provider",
    async ({ mcp }) => {
      const browser = fakeBrowser();
      const scenario = fakeScenario();
      const client = await connect(mcp, {
        browser: browser.port,
        scenario: scenario.port,
      });

      const owned = await client.callTool({
        name: "capture_web_screenshot",
        arguments: ownedArgs,
      });
      expect(owned.isError).not.toBe(true);
      expect(scenario.captureScreenshot).toHaveBeenCalledOnce();
      expect(browser.captureScreenshot).not.toHaveBeenCalled();
      const ownedCall = scenario.captureScreenshot.mock.calls[0]![0];
      expect(ownedCall).toMatchObject(ownedArgs);
      const ownedEvidence = parseEvidence(owned.structuredContent);
      expect(ownedEvidence).toMatchObject({
        operation: "capture_web_screenshot",
        parameters: {
          mode: "owned",
          url: ownedArgs.url,
          viewport: ownedArgs.viewport,
          allowed_origins: ["https://app.example.test"],
        },
        normalized_result: {
          lifecycle: {
            mode: "owned",
            process_ownership: "provider-owned",
            cleanup: "terminated-owned-process",
          },
        },
        environment: { isolation: "process" },
        limitations: ["Owned limitation."],
      });

      const passive = await client.callTool({
        name: "capture_web_screenshot",
        arguments: passiveArgs,
      });
      expect(passive.isError).not.toBe(true);
      expect(browser.captureScreenshot).toHaveBeenCalledOnce();
      expect(scenario.captureScreenshot).toHaveBeenCalledOnce();
      const passiveEvidence = parseEvidence(passive.structuredContent);
      expect(passiveEvidence.parameters).not.toHaveProperty("mode");
      expect(passiveEvidence.normalized_result).not.toHaveProperty("lifecycle");
      expect(passiveEvidence.limitations).toContain("Passive limitation.");
    },
  );

  mcpTest(
    "reports the scenario provider load failure for owned input while passive capture still works",
    async ({ mcp }) => {
      const browser = fakeBrowser();
      const failure = {
        providerId: "rea-playwright-browser-scenario",
        reason: "scenario import failed",
      };
      const client = await connect(mcp, {
        browser: browser.port,
        failures: { browserScenarioCapture: failure },
      });
      const owned = await client.callTool({
        name: "capture_web_screenshot",
        arguments: ownedArgs,
      });
      expect(parseMcpToolError(owned)).toMatchObject({
        error: {
          code: "capability_unavailable",
          details: {
            provider_id: failure.providerId,
            operation: "capture_web_screenshot",
            reason: `Adapter could not load: ${failure.reason}`,
          },
        },
      });
      expect(browser.captureScreenshot).not.toHaveBeenCalled();
      const passive = await client.callTool({
        name: "capture_web_screenshot",
        arguments: passiveArgs,
      });
      expect(passive.isError).not.toBe(true);
      expect(browser.captureScreenshot).toHaveBeenCalledOnce();
    },
  );

  mcpTest(
    "reports the browser observation load failure for passive input while owned capture still works",
    async ({ mcp }) => {
      const scenario = fakeScenario();
      const failure = {
        providerId: "rea-cdp-browser",
        reason: "browser import failed",
      };
      const client = await connect(mcp, {
        scenario: scenario.port,
        failures: { browserObservation: failure },
      });
      const passive = await client.callTool({
        name: "capture_web_screenshot",
        arguments: passiveArgs,
      });
      expect(parseMcpToolError(passive)).toMatchObject({
        error: {
          code: "capability_unavailable",
          details: {
            provider_id: failure.providerId,
            operation: "capture_web_screenshot",
            reason: `Adapter could not load: ${failure.reason}`,
          },
        },
      });
      expect(scenario.captureScreenshot).not.toHaveBeenCalled();
      const owned = await client.callTool({
        name: "capture_web_screenshot",
        arguments: ownedArgs,
      });
      expect(owned.isError).not.toBe(true);
      expect(scenario.captureScreenshot).toHaveBeenCalledOnce();
      expect(parseEvidence(owned.structuredContent).parameters).toMatchObject({
        mode: "owned",
      });
    },
  );

  mcpTest(
    "reports capture_web_screenshot unavailable only when both providers failed",
    async ({ mcp }) => {
      const observation = {
        providerId: "rea-cdp-browser",
        reason: "browser import failed",
      };
      const scenario = {
        providerId: "rea-playwright-browser-scenario",
        reason: "scenario import failed",
      };
      const client = await connect(mcp, {
        failures: {
          browserObservation: observation,
          browserScenarioCapture: scenario,
        },
      });
      const status = await client.callTool({
        name: "binary_session",
        arguments: {},
      });
      const sessionStatus = toolContract("binary_session").outputSchema.parse(
        status.structuredContent,
      );
      const availability = expandToolAvailability(
        sessionStatus.result.tool_availability,
      );
      expect(availability).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "capture_web_screenshot",
            available: false,
            reason: "provider_unavailable",
            remediation: expect.stringContaining(observation.reason),
          }),
        ]),
      );
    },
  );
});

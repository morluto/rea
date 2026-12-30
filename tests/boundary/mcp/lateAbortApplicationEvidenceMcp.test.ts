import { expect, it, onTestFinished } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { GoBinaryService } from "../../../src/application/go/GoBinaryService.js";
import type { GoBinary } from "../../../src/domain/go/goBinary.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { ok } from "../../../src/domain/result.js";
import type { JavaScriptRuntimeObservationPort } from "../../../src/ports/javascript/JavaScriptRuntimeObservationPort.js";
import type { BrowserObservationPort } from "../../../src/ports/BrowserObservationPort.js";
import type { BrowserTargetList } from "../../../src/domain/browserObservationSchemas.js";
import type { JavaScriptRuntimeTargetList } from "../../../src/domain/javascript/javascriptRuntimeObservation.js";
import { waitFor } from "../../support/testWait.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";
import type { ExecutionOptions } from "../../../src/ports/AnalysisProvider.js";

type HoldObservation = (options?: ExecutionOptions) => Promise<void>;

const report: GoBinary = {
  artifact: { path: "/artifacts/example", sha256: "a".repeat(64), bytes: 10 },
  format: "elf",
  architecture: "amd64",
  bits: 64,
  byte_order: "little",
  build_info: null,
  limitations: [],
};
const goBinary = (hold: HoldObservation) =>
  new GoBinaryService({
    close: async () => {},
    identity: { id: "fixture", name: "fixture", version: "1" },
    inspect: async (_input, options) => {
      await hold(options);
      return ok(report);
    },
  });

const runtimeTargets: JavaScriptRuntimeTargetList = {
  runtime: { product: "Node.js", protocol_version: "1.0", v8_version: null },
  targets: [],
  excluded: { unsupported_location: 0, unconnectable: 0 },
  limitations: [],
};
const inspector = (
  hold: HoldObservation,
): JavaScriptRuntimeObservationPort => ({
  identity: () => ({ id: "fixture-inspector", name: "fixture", version: "1" }),
  listTargets: async (_input, options) => {
    await hold(options);
    return ok(runtimeTargets);
  },
  observe: async () => {
    throw new Error("Unexpected observe call");
  },
});

const browserTargets: BrowserTargetList = {
  browser: {
    product: "Chromium",
    protocol_version: "1.3",
    revision: "fixture",
    user_agent: "fixture",
    js_version: "fixture",
  },
  targets: [],
  excluded: { disallowed_origin: 0, unsupported_url: 0, non_page: 0 },
  limitations: [],
};
const unexpected = async (): Promise<never> => {
  throw new Error("Unexpected browser call");
};
const browser = (hold: HoldObservation): BrowserObservationPort => ({
  identity: () => ({ id: "fixture-browser", name: "fixture", version: "1" }),
  listTargets: async (_input, options) => {
    await hold(options);
    return ok(browserTargets);
  },
  inspectPage: unexpected,
  analyzeBundle: unexpected,
  observeSession: unexpected,
  discoverWebMcpTools: unexpected,
  captureScreenshot: unexpected,
});

it.each([
  {
    name: "inspect_go_binary",
    arguments: { path: report.artifact.path },
    provide: (hold: HoldObservation) => ({ goBinary: goBinary(hold) }),
    observed: report,
  },
  {
    name: "list_javascript_runtime_targets",
    arguments: { inspector_endpoint: "http://127.0.0.1:9222" },
    provide: (hold: HoldObservation) => ({
      javascriptRuntimeObservation: inspector(hold),
    }),
    observed: runtimeTargets,
  },
  {
    name: "list_browser_targets",
    arguments: { cdp_endpoint: "http://127.0.0.1:9222", allowed_origins: [] },
    provide: (hold: HoldObservation) => ({ browserObservation: browser(hold) }),
    observed: browserTargets,
  },
])(
  "retains late-cancelled $name Evidence through MCP and keeps the server usable",
  async ({ name, arguments: input, provide, observed }) => {
    const observation = phaseGate();
    const controller = new AbortController();
    const session = createTestBinarySession(() => {
      throw new Error("unexpected binary admission");
    });
    const server = createServer(
      { kind: "session", session },
      {
        logger: silentLogger,
        ...provide(async (options) => {
          await observation.hold();
          if (!options?.signal)
            throw new Error("MCP did not forward its signal");
        }),
      },
    );
    const client = await linkFixtureClient(server, {
      name: "late-abort",
      version: "1",
    });
    onTestFinished(async () => {
      observation.release();
      controller.abort();
      await client.close();
      await server.close();
      await session.close();
    });
    const call = client.callTool(
      { name, arguments: input },
      { signal: controller.signal },
    );
    await observation.reached(call, "MCP observation");
    controller.abort();
    observation.release();
    await expect(call).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining("AbortError"),
    });
    await waitFor(() => {
      expect(session.exportEvidenceBundle().records).toContainEqual(
        expect.objectContaining({
          operation: name,
          normalized_result: observed,
        }),
      );
    });
    await expect(client.ping()).resolves.toEqual({});
  },
);

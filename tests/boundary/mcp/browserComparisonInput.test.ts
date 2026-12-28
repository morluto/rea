import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  McpServer,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from "@modelcontextprotocol/server";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { compareWebCaptureEvidence } from "../../../src/application/BrowserObservationService.js";
import * as evidenceInput from "../../../src/application/EvidenceInputResolver.js";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  browserCaptureComparisonInputSchema,
  compareBrowserCaptures,
} from "../../../src/domain/browserCaptureComparison.js";
import { maximumResponseMatchWork } from "../../../src/domain/webCaptureResponseMatching.js";
import { inspectWebPageInputSchema } from "../../../src/domain/browserObservation.js";
import { browserScenarioCaptureSchema } from "../../../src/domain/browserScenarioCapture.js";
import { CDP_BROWSER_PROVIDER_IDENTITY } from "../../../src/domain/comparisonEvidenceIdentity.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { toolRegistrationOptions } from "../../../src/server/toolRegistrationOptions.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { lazyLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { servedToolCatalog } from "../../fixtures/servedToolCatalog.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const sharedMcp = lazyLocalToolsMcp();

const delivery = createToolResultDelivery(STDIO_DEFAULT_MAX_BUFFER_SIZE);

const contract = toolContract("compare_web_captures");

async function capturePassivePair(
  provider: CdpBrowserProvider,
  browser: Awaited<ReturnType<typeof startFakeCdpBrowser>>,
) {
  const produced = await provider.inspectPage(
    inspectWebPageInputSchema.parse({
      cdp_endpoint: browser.endpoint,
      target_id: "allowed-page",
      allowed_origins: [browser.allowedOrigin, "https://private.example.test"],
      observation_ms: 0,
      include_json_body_shapes: true,
      include_websocket_shapes: true,
    }),
  );
  if (!produced.ok) throw produced.error;
  produced.value.frames = [null, browser.allowedOrigin, ""].map(
    (origin, index) => ({
      frame_id: String(index),
      parent_frame_id: null,
      url: "about:blank",
      origin,
    }),
  );
  const reordered = structuredClone(produced.value);
  reordered.frames.reverse();
  return {
    before: { inspection: produced.value },
    after: { inspection: reordered },
  };
}

function invalidComparisonInputs(
  passive: Awaited<ReturnType<typeof capturePassivePair>>,
  scenario: (typeof contract.examples)[number]["input"],
) {
  const scenarioCapture = browserScenarioCaptureSchema.parse(
    scenario.before_scenario,
  );
  const runtimeOnlyInvalid = [
    { before: { inspection: {} }, after: passive.after },
    { before: passive.before, after: { ...passive.after, webmcp: {} } },
    { before_scenario: {}, after_scenario: {} },
    { ...scenario, before_scenario: { ...scenarioCapture, steps: [{}] } },
    {},
    { before: passive.before },
    { before_scenario: scenario.before_scenario },
  ];
  const advertisedInvalid = [
    { before: { inspection: "{}" }, after: passive.after },
    {
      before: passive.before,
      after: { ...passive.after, webmcp: "{}" },
    },
    { before_scenario: "{}", after_scenario: scenarioCapture },
    { ...passive, unexpected: true },
    {
      ...scenario,
      normalization: {
        rules: [
          { rule_id: "bad", artifacts: [], match: "x", replacement: "y" },
        ],
      },
    },
  ];
  return { advertisedInvalid, runtimeOnlyInvalid };
}

describe("browser comparison input boundary", () => {
  it("advertises producer captures and agrees with SDK validation on both comparison families", async () => {
    const browser = await startFakeCdpBrowser({ sensitiveShapes: true });
    const server = new McpServer({ name: "capture-input", version: "0" });
    const client = new Client(
      { name: "capture-input", version: "0" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    let calls = 0;
    const provider = new CdpBrowserProvider();
    server.registerTool(
      contract.name,
      toolRegistrationOptions(contract),
      async (input) => {
        calls += 1;
        const compared = await compareWebCaptureEvidence(input);
        return compared.ok
          ? delivery.toEvidenceToolResult(compared.value, contract, undefined)
          : delivery.toErrorToolResult(
              compared.error,
              contract.returnsTargetContent,
            );
      },
    );
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const advertised = (await servedToolCatalog()).find(
        ({ name }) => name === contract.name,
      );
      if (advertised === undefined) throw new Error("Missing comparison tool");
      expect(
        Buffer.byteLength(JSON.stringify(advertised.inputSchema)),
      ).toBeLessThanOrEqual(65_536);
      expect(advertised.inputSchema.type).toBe("object");
      expect(advertised.inputSchema).not.toHaveProperty("anyOf");
      const ajv = new Ajv2020({ strict: false, validateFormats: false });
      expect(ajv.validateSchema(advertised.inputSchema)).toBe(true);
      const validate = ajv.compile(advertised.inputSchema);
      const passive = await capturePassivePair(provider, browser);
      const defaultFilledPassive = structuredClone(passive);
      const fillDefaults = new Ajv2020({
        strict: false,
        validateFormats: false,
        useDefaults: true,
      }).compile(advertised.inputSchema);
      expect(fillDefaults(defaultFilledPassive)).toBe(true);
      expect(defaultFilledPassive).not.toHaveProperty("normalization");
      const scenario = contract.examples[0]?.input;
      if (scenario === undefined) throw new Error("Missing scenario example");
      const withoutNormalization = Object.fromEntries(
        Object.entries(scenario).filter(([key]) => key !== "normalization"),
      );
      const invalid = invalidComparisonInputs(passive, scenario);
      expect(advertised.inputSchema).toMatchObject({
        properties: {
          layout_change_offset: { type: "integer", minimum: 0 },
          max_response_match_work: { type: "integer", minimum: 1 },
        },
      });
      expect(defaultFilledPassive).not.toHaveProperty(
        "max_response_match_work",
      );
      expect(advertised.description).toContain(
        "before + after + [layout_change_offset] + [max_response_match_work]; before_scenario + after_scenario + [normalization]",
      );
      const runtimeOnlyInvalid = [
        ...invalid.runtimeOnlyInvalid,
        { ...passive, ...scenario },
        { ...scenario, max_response_match_work: 10 },
        { ...passive, normalization: { rules: [] } },
        {
          before_scenario: scenario.before_scenario,
          normalization: { rules: [] },
        },
        {
          after_scenario: scenario.after_scenario,
          normalization: { rules: [] },
        },
      ];
      for (const { input, advertisedValid, runtimeValid } of [
        ...[
          passive,
          { ...passive, max_response_match_work: 10, layout_change_offset: 0 },
          defaultFilledPassive,
          scenario,
          withoutNormalization,
        ].map((input) => ({
          input,
          advertisedValid: true,
          runtimeValid: true,
        })),
        ...[
          ...invalid.advertisedInvalid,
          { ...passive, layout_change_offset: -1 },
          ...[0, 1.5, maximumResponseMatchWork + 1].map(
            (max_response_match_work) => ({
              ...passive,
              max_response_match_work,
            }),
          ),
        ].map((input) => ({
          input,
          advertisedValid: false,
          runtimeValid: false,
        })),
        ...runtimeOnlyInvalid.map((input) => ({
          input,
          advertisedValid: true,
          runtimeValid: false,
        })),
      ]) {
        expect(validate(input), JSON.stringify(validate.errors)).toBe(
          advertisedValid,
        );
        expect(
          browserCaptureComparisonInputSchema.safeParse(input).success,
        ).toBe(runtimeValid);
        const beforeCalls = calls;
        const result = await client.callTool({
          name: contract.name,
          arguments: input,
        });
        expect(calls - beforeCalls).toBe(runtimeValid ? 1 : 0);
        expect(result.isError === true).toBe(!runtimeValid);
        if (runtimeValid && "max_response_match_work" in input)
          expect(result.structuredContent).toMatchObject({
            parameters: {
              max_response_match_work: input.max_response_match_work,
            },
          });
        if (input === scenario)
          expect(result.structuredContent).toMatchObject({
            normalized_result: { overall_status: "unknown" },
          });
        if (runtimeValid)
          expect(result.structuredContent).toMatchObject({
            operation: contract.name,
            normalized_result: compareBrowserCaptures(
              browserCaptureComparisonInputSchema.parse(input),
            ),
          });
      }
      const parsedPassive = browserCaptureComparisonInputSchema.parse(passive);
      expect(parsedPassive).toEqual({
        before: { ...passive.before, webmcp: null },
        after: { ...passive.after, webmcp: null },
      });
      expect(compareBrowserCaptures(parsedPassive)).toMatchObject({
        dimensions: { dom_structure: { status: "unchanged" } },
      });
      expect(compareBrowserCaptures(parsedPassive).overall_status).toBe(
        "unknown",
      );
      const parsedScenario =
        browserCaptureComparisonInputSchema.parse(withoutNormalization);
      expect(parsedScenario).toHaveProperty("normalization", { rules: [] });
      expect(compareBrowserCaptures(parsedScenario)).toMatchObject({
        comparison_kind: "browser_scenario",
        overall_status: "unknown",
      });
    } finally {
      await Promise.allSettled([
        client.close(),
        server.close(),
        browser.close(),
      ]);
    }
  });
});

it("asks for one comparison pair when neither is supplied", async () => {
  const { call } = await sharedMcp();
  const response = await call("compare_web_captures", {});
  expect(parseMcpToolError(response).error.details?.issues).toEqual([
    {
      path: [],
      reason: "missing_argument",
      expected: [
        ["before", "after"],
        ["before_scenario", "after_scenario"],
      ],
      message:
        "Provide before and after, or before_scenario and after_scenario.",
    },
  ]);
});

it("asks for one comparison pair when both are supplied", async () => {
  const { call } = await sharedMcp();
  const reference = (digit: string) => ({
    kind: "retained-evidence",
    evidence_id: `ev_${digit.repeat(64)}`,
  });
  const passive = {
    before: { inspection: reference("1") },
    after: { inspection: reference("2") },
  };
  const scenario = {
    before_scenario: reference("3"),
    after_scenario: reference("4"),
  };
  const issues = [
    {
      path: [],
      reason: "invalid_value",
      expected: [
        ["before", "after"],
        ["before_scenario", "after_scenario"],
      ],
      message:
        "Provide only one of these argument sets: before and after, or before_scenario and after_scenario.",
    },
  ];
  for (const input of [
    { ...passive, ...scenario },
    { ...scenario, ...passive },
  ]) {
    const response = await call("compare_web_captures", input);
    expect(parseMcpToolError(response).error.details?.issues).toEqual(issues);
  }
});

it.each(["compare_web_captures", "compare_web_screenshots"] as const)(
  "runs %s and reports invalid input without a browser observation provider",
  async (name) => {
    const { client } = await createApplicationMcpHarness();
    const comparison = toolContract(name);
    const fixture = comparison.examples[0];
    if (fixture === undefined) throw new Error("Expected a comparison fixture");
    const valid = await client.callTool({ name, arguments: fixture.input });
    expect(valid.isError, JSON.stringify(valid.content)).not.toBe(true);
    expect(
      comparison.outputSchema.parse(valid.structuredContent),
    ).toMatchObject({
      operation: name,
      provider: { id: "rea-cdp-browser", version: "2" },
    });
    const invalid = await client.callTool({ name, arguments: {} });
    expect(parseMcpToolError(invalid).error).toMatchObject({
      code: "invalid_request",
      details: { operation: name, issues: expect.any(Array) },
    });
  },
);

it("cancels a comparison after resolving its retained captures and before computing the result", async () => {
  const { client, session } = await createApplicationMcpHarness();
  const fixture = contract.examples[0];
  if (fixture === undefined) throw new Error("Expected a comparison fixture");
  const retain = (side: "before_scenario" | "after_scenario") => {
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      CDP_BROWSER_PROVIDER_IDENTITY,
      {
        predicateType: "rea.browser-scenario-capture",
        operation: "capture_browser_scenario",
        parameters: { side },
        result: browserScenarioCaptureSchema.parse(fixture.input[side]),
      },
    );
    expect(session.recordEvidence(evidence)).toEqual({
      ok: true,
      value: "added",
    });
    return { kind: "retained-evidence", evidence_id: evidence.evidence_id };
  };
  const before = retain("before_scenario");
  const after = retain("after_scenario");
  const request = {
    name: contract.name,
    arguments: {
      before_scenario: before,
      after_scenario: after,
      normalization: fixture.input.normalization,
    },
  };
  const controller = new AbortController();
  const reason = new Error("stop before comparing the two selected captures");
  const resolve = evidenceInput.resolveEvidenceInput;
  const sources = vi.spyOn(evidenceInput, "resolveEvidenceInput");
  sources.mockImplementation((input, ...rest) => {
    const resolved = resolve(input, ...rest);
    if (resolved.ok && input.evidence_id === after.evidence_id)
      queueMicrotask(() => controller.abort(reason));
    return resolved;
  });
  const compared = vi.spyOn(
    await import("../../../src/domain/browserCaptureComparison.js"),
    "compareBrowserCaptures",
  );
  const observed = observeToolCall(request.name, { kind: "none" });
  onTestFinished(() => {
    sources.mockRestore();
    compared.mockRestore();
    observed.restore();
  });

  await expect(
    client.callTool(request, { signal: controller.signal }),
  ).rejects.toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  const serverSide = new Promise<never>(() => undefined);
  await observed.cancelled(serverSide, request.name);
  await observed.settled(serverSide, request.name);
  expect(sources.mock.calls.map(([input]) => input.evidence_id)).toEqual([
    before.evidence_id,
    after.evidence_id,
  ]);
  expect({
    comparisons: compared.mock.calls.length,
    retained: session.evidenceInspectionRecords(contract.name).records.length,
    replies: observed.replies.length,
  }).toEqual({ comparisons: 0, retained: 0, replies: 0 });

  sources.mockRestore();
  await expect(client.ping()).resolves.toEqual({});
  const retried = await client.callTool(request);
  expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
  const result = contract.outputSchema.parse(retried.structuredContent);
  expect(result).toMatchObject({
    operation: contract.name,
    evidence_links: [before.evidence_id, after.evidence_id],
    normalized_result: {
      comparison_kind: "browser_scenario",
      overall_status: "unknown",
    },
  });
  expect(compared).toHaveBeenCalledTimes(1);
  expect(
    session
      .evidenceInspectionRecords(contract.name)
      .records.map(({ evidence_id }) => evidence_id),
  ).toEqual([result.evidence_id]);
});

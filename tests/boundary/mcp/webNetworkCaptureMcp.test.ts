import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { WebNetworkCaptureService } from "../../../src/application/WebNetworkCaptureService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { sessionOutputSchemas } from "../../../src/contracts/toolOutputSchemaGroups.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ok } from "../../../src/domain/result.js";
import { webNetworkCaptureSchema } from "../../../src/domain/webNetworkCapture.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import {
  createDeferred,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import {
  createTestMcp,
  linkFixtureClient,
} from "../../support/mcp/mcpFixture.js";

const syntheticCaptureService = () =>
  new WebNetworkCaptureService({
    inspect: () =>
      Promise.resolve(
        ok({
          artifact: { path: "/capture.har", sha256: "a".repeat(64), bytes: 10 },
          format: "har",
          decoder: { id: "test-capture-port", name: "test port", version: "1" },
          container: {
            reported: { creator: "fixture", ["__proto__"]: { preserved: 7 } },
            numeric_literals: [],
            redactions: [],
            records_pointer: "/log/entries",
          },
          total_records: 0,
          records: [],
          runtime_attribution: "unknown",
          limitations: ["synthetic application port, no real decoder claim"],
        }),
      ),
  });

it("retains completed capture evidence when the client cancels its summary", async () => {
  const service = syntheticCaptureService();
  const session = createTestBinarySession(() => {
    throw new Error("Binary provider must not start");
  });
  const server = createServer(
    { kind: "session", session },
    { webNetworkCapture: service },
  );
  const client = await linkFixtureClient(server, {
    name: "capture-summary-cancellation",
    version: "1",
  });
  const controller = new AbortController();
  const inspect = service.inspect.bind(service);
  const observed = vi
    .spyOn(service, "inspect")
    .mockImplementationOnce(async (input, options) => {
      const result = await inspect(input, options);
      if (!result.ok) return result;
      const signal = options?.signal;
      if (signal === undefined)
        throw new Error("Expected an MCP request signal");
      controller.abort();
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return result;
    });
  const finished = createDeferred<CallToolResult>();
  const deliverError = ToolResultDelivery.prototype.toPartialErrorToolResult;
  const deliverSuccess =
    ToolResultDelivery.prototype.toSummarizableEvidenceToolResult;
  const error = vi
    .spyOn(ToolResultDelivery.prototype, "toPartialErrorToolResult")
    .mockImplementation(async function (this: ToolResultDelivery, ...args) {
      const result = await deliverError.apply(this, args);
      if (this === server.delivery) finished.resolve(result);
      return result;
    });
  const success = vi
    .spyOn(ToolResultDelivery.prototype, "toSummarizableEvidenceToolResult")
    .mockImplementation(async function (this: ToolResultDelivery, ...args) {
      const result = await deliverSuccess.apply(this, args);
      if (this === server.delivery) finished.resolve(result);
      return result;
    });
  onTestFinished(async () => {
    controller.abort();
    observed.mockRestore();
    error.mockRestore();
    success.mockRestore();
    await client.close();
    await server.close();
    await session.close();
  });
  await expect(
    client.callTool(
      {
        name: "inspect_web_network_capture",
        arguments: {
          capture_path: "/capture.har",
          format: "har",
          detail: "summary",
        },
      },
      { signal: controller.signal },
    ),
  ).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
  const response = await finished.promise;
  expect(success).not.toHaveBeenCalled();
  const failure = parseMcpToolError(response).error;
  expect(failure.code).toBe("cancelled");
  const reference = z
    .object({
      partial_observation: z.object({
        kind: z.literal("retained-evidence"),
        evidence_id: z.string(),
      }),
    })
    .parse(failure.details).partial_observation;
  expect(session.evidenceById(reference.evidence_id)).toMatchObject({
    operation: "inspect_web_network_capture",
    normalized_result: { format: "har", total_records: 0, records: [] },
  });
  await expect(client.ping()).resolves.toEqual({});
});

it("publishes valid SDK schemas and retains historical inline Evidence with the supplied session", async () => {
  const service = syntheticCaptureService();
  const session = createTestBinarySession(() => {
    throw new Error("Binary provider must not start");
  });
  const server = createServer(
    { kind: "session", session },
    { webNetworkCapture: service },
  );
  const client = await linkFixtureClient(server, {
    name: "historical-capture-contract",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.close();
  });
  const advertised = (await client.listTools()).tools.find(
    (tool) => tool.name === "inspect_web_network_capture",
  );
  if (advertised === undefined)
    throw new Error("Capture inspection must advertise both schemas");
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const inputSchema: Record<string, unknown> = advertised.inputSchema;
  const outputSchema: Record<string, unknown> = canonicalOutputSchema(
    advertised.name,
  );
  expect(ajv.validateSchema(inputSchema)).toBe(true);
  expect(ajv.validateSchema(outputSchema)).toBe(true);
  const args = { capture_path: "/capture.har", format: "har" };
  expect(ajv.validate(inputSchema, args)).toBe(true);
  const response = await client.callTool(
    { name: "inspect_web_network_capture", arguments: args },
    { toolDefinition: withCanonicalOutputSchema(advertised) },
  );
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_web_network_capture").outputSchema.parse(
    response.structuredContent,
  );
  const evidence = parseEvidence(parsed);
  const capture = webNetworkCaptureSchema.parse(parsed.normalized_result);
  expect(capture.container.reported).toEqual({
    creator: "fixture",
    ["__proto__"]: { preserved: 7 },
  });
  expect(Object.getPrototypeOf(capture.container.reported)).toBe(
    Object.prototype,
  );
  expect(Reflect.get(Object.prototype, "preserved")).toBeUndefined();
  expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  const invalid = await client.callTool({
    name: "inspect_web_network_capture",
    arguments: { ...args, capture_path: "relative.har" },
  });
  expect(parseMcpToolError(invalid).error).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
  });
  const invalidSensitive = await client.callTool({
    name: "inspect_web_network_capture",
    arguments: { ...args, sensitive_values: ["secret"], mysecret: true },
  });
  expect(parseMcpToolError(invalidSensitive)).toMatchObject({
    error: {
      code: "invalid_request",
      category: "invalid_input",
      details: { issues: [{ path: [] }] },
    },
  });
  expect(JSON.stringify(invalidSensitive)).not.toContain("secret");
  expect(ajv.validate(inputSchema, { ...args, mysecret: true })).toBe(false);
});

it.each([false, true])(
  "advertises offline capture inspection without a browser provider (browser load failure %s)",
  async (failed) => {
    const session = createTestBinarySession(() => {
      throw new Error("Binary provider must not start");
    });
    const mcp = createTestMcp();
    onTestFinished(async () => {
      await mcp.close();
      await session.close();
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          webNetworkCapture: syntheticCaptureService(),
          ...(failed
            ? {
                optionalProviderLoadFailures: {
                  browserObservation: {
                    providerId: "rea-cdp-browser",
                    reason: "synthetic browser import failure",
                  },
                },
              }
            : {}),
        },
      ),
    );
    const status = await client.callTool({
      name: "binary_session",
      arguments: {},
    });
    const availability = expandToolAvailability(
      sessionOutputSchemas.binary_session.parse(status.structuredContent).result
        .tool_availability,
    );
    const entry = (name: string) =>
      availability.find((tool) => tool.name === name);
    expect(entry("inspect_web_network_capture")).toMatchObject({
      available: true,
      reason: "available",
    });
    expect(entry("list_browser_targets")).toMatchObject({
      available: false,
      reason: failed ? "provider_unavailable" : "provider_missing",
    });

    const response = await client.callTool({
      name: "inspect_web_network_capture",
      arguments: { capture_path: "/capture.har", format: "har" },
    });
    expect(response.isError).not.toBe(true);
    const capture = webNetworkCaptureSchema.parse(
      toolContract("inspect_web_network_capture").outputSchema.parse(
        response.structuredContent,
      ).normalized_result,
    );
    expect(capture).toMatchObject({ format: "har", total_records: 0 });
    const live = await client.callTool({
      name: "list_browser_targets",
      arguments: { cdp_endpoint: "http://127.0.0.1:9222" },
    });
    expect(live.isError).toBe(true);
  },
);

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ok as resultOk } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { webBundleContainmentSource } from "../../fixtures/webBundleAnalysis.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { cliTest } from "../../support/cli/cliFixture.js";
cliTest(
  "retains an aggregate web-analysis timeout and analyzes the next CLI request",
  async ({ cli }) => {
    const browser = await startFakeCdpBrowser({
      scriptSource: webBundleContainmentSource,
    });
    const baseArguments = [
      "analyze-web-bundle",
      browser.endpoint,
      "allowed-page",
      "--allowed-origins",
      browser.allowedOrigin,
      "--observation-ms",
      "0",
      "--json",
    ];
    try {
      const interrupted = await cli.run({
        arguments: [
          ...baseArguments,
          "--max-heap-mb",
          "128",
          "--analysis-timeout-ms",
          "1",
          "--total-analysis-timeout-ms",
          "1",
        ],
      });
      expect(
        interrupted.exitCode,
        interrupted.stdout + interrupted.stderr,
      ).toBe(1);
      const timeout = z
        .object({
          code: z.literal("provider_timeout"),
          details: z.object({ partial_observation: z.unknown() }),
        })
        .parse(interrupted.json);
      expect(interrupted.json).toMatchObject({
        details: {
          limit: {
            control_kind: "parameter",
            parameter: "total_analysis_timeout_ms",
            cli_flag: "--total-analysis-timeout-ms",
          },
        },
      });
      const partial = parseEvidence(timeout.details.partial_observation);
      expect(partial.parameters).toMatchObject({
        max_heap_mb: 128,
        analysis_timeout_ms: 1,
        total_analysis_timeout_ms: 1,
      });
      expect(partial.normalized_result).toMatchObject({
        completeness: { status: "partial", parse_failures: 0 },
        unknowns: expect.arrayContaining([
          expect.objectContaining({ affected_script_keys: expect.any(Array) }),
        ]),
      });

      const recovered = await cli.run({
        arguments: baseArguments,
      });
      expect(recovered.exitCode, recovered.stdout + recovered.stderr).toBe(0);
      expect(recovered.json).toMatchObject({
        normalized_result: {
          observations: {
            endpoints: [expect.objectContaining({ value: "/api/orders" })],
            webmcp_declarations: [
              expect.objectContaining({
                name: "search_orders",
                trust: "page-declared-untrusted",
              }),
            ],
          },
        },
      });
      expect(browser.activeConnectionCount()).toBe(0);
    } finally {
      await browser.close();
    }
  },
);

const resources: Array<{ close(): Promise<unknown> }> = [];
const browsers: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  await Promise.all(resources.splice(0).map((resource) => resource.close()));
  await Promise.all(browsers.splice(0).map((browser) => browser.close()));
});

cliTest(
  "retains timeout Evidence and recovers on the same MCP server",
  async ({ cli }) => {
    const browser = await startFakeCdpBrowser({
      scriptSource: webBundleContainmentSource,
    });
    browsers.push(browser);
    const session = createTestBinarySession(() => ({
      execute: () => Promise.resolve(observed(null)),
      close: () => Promise.resolve(resultOk(null)),
    }));
    const server = createServer(
      { kind: "session", session },
      {
        browserObservation: new CdpBrowserProvider(),
        availabilityPolicy: () => ({
          processCaptureEnabled: false,
          investigationInputRoots: 0,
        }),
      },
    );
    const client = new Client(
      {
        name: "web-bundle-containment-test",
        version: "1",
      },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(client, server, session);
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const interrupted = await client.callTool({
      name: "analyze_web_bundle",
      arguments: {
        cdp_endpoint: browser.endpoint,
        allowed_origins: [browser.allowedOrigin],
        target_id: "allowed-page",
        observation_ms: 0,
        max_heap_mb: 128,
        analysis_timeout_ms: 1,
        total_analysis_timeout_ms: 1,
      },
    });
    const timeout = parseMcpToolError(interrupted).error;
    expect(timeout).toMatchObject({
      code: "provider_timeout",
      message: expect.stringContaining("total_analysis_timeout_ms"),
      remediation: {
        action: expect.stringContaining("total_analysis_timeout_ms"),
      },
      recovery: {
        kind: "inspect_timeout_state",
        operation: "analyze_web_bundle",
        timeout_ms: 1,
      },
    });
    const timeoutDetails = z
      .object({ partial_observation: z.unknown() })
      .passthrough()
      .parse(timeout.details);
    const partialReference = z
      .object({
        kind: z.literal("retained-evidence"),
        evidence_id: z.string(),
      })
      .parse(timeoutDetails.partial_observation);

    const retainedReply = await client.callTool({
      name: "get_evidence_bundle",
      arguments: {
        detail: "complete",
      },
    });
    expect(
      retainedReply.isError,
      JSON.stringify(retainedReply.content),
    ).not.toBe(true);
    const retainedBundle = toolContract(
      "get_evidence_bundle",
    ).outputSchema.parse(retainedReply.structuredContent).result;
    if ("kind" in retainedBundle)
      throw new Error("Expected complete retained Evidence");
    const retained = parseEvidence(
      retainedBundle.records.find(
        (record) => record.evidence_id === partialReference.evidence_id,
      ),
    );
    expect(retained.evidence_id).toBe(partialReference.evidence_id);
    expect(retained.parameters).toMatchObject({
      max_heap_mb: 128,
      analysis_timeout_ms: 1,
      total_analysis_timeout_ms: 1,
    });
    expect(retained.normalized_result).toMatchObject({
      completeness: { status: "partial", parse_failures: 0 },
      unknowns: expect.arrayContaining([
        expect.objectContaining({ affected_script_keys: expect.any(Array) }),
      ]),
    });

    const recovered = await client.callTool({
      name: "analyze_web_bundle",
      arguments: {
        cdp_endpoint: browser.endpoint,
        allowed_origins: [browser.allowedOrigin],
        target_id: "allowed-page",
        observation_ms: 0,
      },
    });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    expect(recovered.structuredContent).toMatchObject({
      normalized_result: {
        observations: {
          endpoints: [expect.objectContaining({ value: "/api/orders" })],
          webmcp_declarations: [
            expect.objectContaining({
              name: "search_orders",
              trust: "page-declared-untrusted",
            }),
          ],
        },
      },
    });
    await client.ping();
    expect(browser.activeConnectionCount()).toBe(0);

    // The CLI adapter on the same fixture returns the same normalized result.
    const cliRun = await cli.run({
      arguments: [
        "analyze-web-bundle",
        browser.endpoint,
        "allowed-page",
        "--allowed-origins",
        browser.allowedOrigin,
        "--observation-ms",
        "0",
        "--json",
      ],
    });
    expect(cliRun.exitCode, cliRun.stdout + cliRun.stderr).toBe(0);
    expect(parseEvidence(cliRun.json).normalized_result).toEqual(
      parseEvidence(recovered.structuredContent).normalized_result,
    );
  },
);

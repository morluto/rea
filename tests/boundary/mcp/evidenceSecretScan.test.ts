import { createHash } from "node:crypto";

import type { CallToolResult } from "@modelcontextprotocol/server";
import { fc } from "@fast-check/vitest";
import { expect, it } from "vitest";

import type { BrowserScenario } from "../../../src/domain/browserScenario.js";
import { ok } from "../../../src/domain/result.js";
import type { BrowserScenarioCapturePort } from "../../../src/ports/BrowserScenarioCapturePort.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { scenarioCaptureFor } from "../../fixtures/browserScenarioCapture.js";

// Canary credentials planted in a browser scenario must not reach serialized
// Evidence in any encoding: the tool result, the retained record, or the
// exported bundle. A literal transport credential is a credential by protocol,
// so it is redacted unless the caller retains it; a literal in an ordinary
// header is caller data and stays visible, which is the scan's control.

type Planted = "authorization" | "cookie" | "ordinary_header";

/** Every serialized form a canary could take in Evidence. */
const encodings = (canary: string): Readonly<Record<string, string>> => ({
  raw: canary,
  base64: Buffer.from(canary).toString("base64"),
  sha256: createHash("sha256").update(canary).digest("hex"),
});

const scenarioWith = (
  canaries: Readonly<Record<Planted, string>>,
  retain = false,
) => ({
  retain_literal_credentials: retain,
  browser: { mode: "launch", executable_path: process.execPath },
  start_url: { url: "https://app.example.test/", query: [] },
  storage: {
    cookies: [
      {
        name: "session",
        value: { source: "literal", value: canaries.cookie },
        destination: { url: "https://app.example.test/" },
        http_only: true,
        secure: true,
        same_site: "Lax",
      },
    ],
  },
  actions: [
    {
      step_id: "call",
      action: "request",
      method: "GET",
      path: "/api/items",
      headers: [
        {
          name: "Authorization",
          value: {
            source: "literal",
            value: `Bearer ${canaries.authorization}`,
          },
        },
        {
          name: "X-Trace",
          value: { source: "literal", value: canaries.ordinary_header },
        },
      ],
    },
  ],
});

const openScanMcp = async () => {
  const provider: BrowserScenarioCapturePort = {
    identity: () => ({ id: "secret-scan", name: "Secret scan", version: "1" }),
    captureScenario: (scenario: BrowserScenario) =>
      Promise.resolve(ok(scenarioCaptureFor(scenario))),
  };
  const session = createTestBinarySession(() => ({
    execute: () => Promise.resolve(observed(null)),
    close: () => Promise.resolve(ok(null)),
  }));
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "evidence-secret-scan", version: "1" },
    serverOptions: { browserScenarioCapture: provider },
  });
  return { client, session };
};

it("keeps planted credentials out of serialized scenario Evidence", async () => {
  const { client, session } = await openScanMcp();
  const canary = fc
    .stringMatching(/^[A-Za-z0-9]{24,40}$/u)
    .map((value) => `canary${value}`);
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        authorization: canary,
        cookie: canary,
        ordinary_header: canary,
      }),
      async (canaries) => {
        const result = (await client.callTool({
          name: "capture_browser_scenario",
          arguments: scenarioWith(canaries),
        })) as CallToolResult;
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const evidenceId = (result.structuredContent as { evidence_id: string })
          .evidence_id;
        const record = session.evidenceById(evidenceId);
        const bundle = session.exportEvidenceBundle();
        // Every output must hold the current record, or the scan proves nothing.
        expect(record?.evidence_id).toBe(evidenceId);
        expect(bundle.records.map((entry) => entry.evidence_id)).toContain(
          evidenceId,
        );
        const outputs = [
          JSON.stringify(result),
          JSON.stringify(record),
          JSON.stringify(bundle),
        ];
        // Control: caller data in an ordinary header is recorded as given.
        for (const output of outputs)
          expect(output).toContain(canaries.ordinary_header);
        const serialized = outputs.join("\n");
        const leaks: string[] = [];
        for (const planted of ["authorization", "cookie"] as const)
          for (const [encoding, value] of Object.entries(
            encodings(canaries[planted]),
          ))
            if (serialized.includes(value))
              leaks.push(`${planted} ${encoding}`);
        expect(leaks, "planted credentials found in Evidence").toEqual([]);
      },
    ),
    { seed: 15_340, numRuns: 50, interruptAfterTimeLimit: 20_000 },
  );
});

it("records literal credentials as given when the caller retains them", async () => {
  const { client, session } = await openScanMcp();
  const canaries = {
    authorization: "canaryRetainedAuthorization0123456789",
    cookie: "canaryRetainedCookie0123456789abcd",
    ordinary_header: "canaryRetainedOrdinary0123456789ab",
  };
  const result = (await client.callTool({
    name: "capture_browser_scenario",
    arguments: scenarioWith(canaries, true),
  })) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const evidenceId = (result.structuredContent as { evidence_id: string })
    .evidence_id;
  const record = JSON.stringify(session.evidenceById(evidenceId));
  // Retention is the caller's choice; the recorded scenario keeps each value.
  for (const value of Object.values(canaries)) expect(record).toContain(value);
});

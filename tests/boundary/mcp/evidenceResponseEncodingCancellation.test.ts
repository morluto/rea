import { InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished, vi } from "vitest";

import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import { createEvidence } from "../../../src/domain/evidence.js";
import * as jsonSerialization from "../../../src/domain/jsonSerialization.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { createSchemaClient } from "../../support/mcp/mcpFixture.js";

it("stops encoding a cancelled Evidence response and returns the complete bundle on retry", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("A bundle read must not start an analysis provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: {} },
  );
  server.enableRequestTracking();
  const client = createSchemaClient("evidence-response-encoding-cancellation");
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    vi.restoreAllMocks();
    await closeVerifierResources([
      () => client.close(),
      () => server.close(),
      async () => {
        const closed = await session.close();
        if (!closed.ok) throw closed.error;
      },
    ]);
  });
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "fixture_observation",
      parameters: {},
      result: { text: '雪😀"\\\n'.repeat(80 * 1_024) },
    },
  );
  expect(session.recordEvidence(evidence).ok).toBe(true);
  const snapshot = session.immutableEvidenceBundle();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const submitted = vi.spyOn(clientTransport, "send");
  const published = vi.spyOn(serverTransport, "send");
  const refusal = vi.spyOn(ToolResultDelivery.prototype, "toErrorToolResult");

  const started = phaseArrival();
  const finished = vi.fn();
  const jsonParts = jsonSerialization.jsonParts;
  const encoding = vi
    .spyOn(jsonSerialization, "jsonParts")
    .mockImplementation(function* (value, pretty) {
      const requested =
        isRecord(value) &&
        value.result === snapshot &&
        !controller.signal.aborted;
      if (requested) {
        started.arrive();
        controller.abort(new Error("Cancelled during Evidence encoding"));
      }
      yield* jsonParts(value, pretty);
      if (requested) finished();
    });
  const request = { name: "get_evidence_bundle", arguments: {} };
  const running = client.callTool(request, { signal: controller.signal });
  const cancelled = expect(running).rejects.toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining("Cancelled during Evidence encoding"),
  });
  await started.reached(running, "Evidence response encoding");
  await cancelled;
  expect(await server.drainRequests()).toBe(true);
  expect(finished).not.toHaveBeenCalled();
  expect(refusal.mock.calls.map(([error]) => error)).toContainEqual(
    expect.objectContaining({
      _tag: "AnalysisCancelledError",
      operation: "get_evidence_bundle",
    }),
  );
  const sent = submitted.mock.calls[0]?.[0];
  expect(sent).toMatchObject({ method: "tools/call" });
  expect(
    published.mock.calls.some(
      ([message]) =>
        sent !== undefined &&
        "id" in sent &&
        "id" in message &&
        message.id === sent.id,
    ),
  ).toBe(false);
  expect(session.immutableEvidenceBundle()).toBe(snapshot);

  encoding.mockRestore();
  await client.ping();
  const reply = await client.callTool(request);
  expect(parseMcpEvidenceBundle(reply)).toEqual(snapshot);
  const text = reply.content[0];
  if (text?.type !== "text") throw new Error("Missing Evidence response text");
  expect(JSON.parse(text.text)).toEqual(reply.structuredContent);
});

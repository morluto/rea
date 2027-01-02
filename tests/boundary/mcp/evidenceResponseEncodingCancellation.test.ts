import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import { AnalysisInputError } from "../../../src/domain/analysisErrorCore.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import * as jsonSerialization from "../../../src/domain/jsonSerialization.js";
import { recordUnknownInputSchema } from "../../../src/domain/residualUnknown.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { ErrorEvidenceTransport } from "../../../src/server/ErrorEvidenceTransport.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import {
  createSchemaClient,
  linkFixtureClient,
} from "../../support/mcp/mcpFixture.js";

const cancelDuringEncoding = async (
  server: EvidenceMcpServer,
  client: Client,
  request: Parameters<Client["callTool"]>[0],
  matches: (
    payload: Record<string, unknown>,
  ) => boolean | "queued" | "queued-after-measurement" | "queued-at-end",
) => {
  const controller = new AbortController();

  const started = phaseArrival();
  const finished = vi.fn();
  let attempts = 0;
  let finishesBeforeCancellation = 0;
  const offers = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
  const jsonParts = jsonSerialization.jsonParts;
  const encoding = vi
    .spyOn(jsonSerialization, "jsonParts")
    .mockImplementation(function* (value, pretty) {
      const requested = isRecord(value) && matches(value);
      const first = requested && ++attempts === 1;
      const abort = () =>
        controller.abort(new Error("Cancelled during response encoding"));
      if (first) {
        started.arrive();
        finishesBeforeCancellation = Number(
          requested === "queued-after-measurement" ||
            requested === "queued-at-end",
        );
        if (requested === true) abort();
        else if (requested !== "queued-at-end") setImmediate(abort);
      }
      yield* jsonParts(value, pretty);
      if (requested) finished();
      if (first && requested === "queued-at-end") setImmediate(abort);
    });
  try {
    const running = client.callTool(request, { signal: controller.signal });
    const settled = running.then(
      () => "fulfilled",
      (error: unknown) => error,
    );
    await started.reached(running, "response encoding");
    expect(await settled).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining("Cancelled during response encoding"),
    });
    expect(await server.drainRequests()).toBe(true);
    for (const sent of offers.mock.results) {
      if (sent.type === "return") await sent.value;
    }
    expect(attempts).toBe(1);
    expect(finished).toHaveBeenCalledTimes(finishesBeforeCancellation);
  } finally {
    controller.abort();
    offers.mockRestore();
    encoding.mockRestore();
  }
  await client.ping();
};

const errorDetails = (payload: Record<string, unknown>) =>
  isRecord(payload.error) && isRecord(payload.error.details)
    ? payload.error.details
    : undefined;

const checkBundleCancellation = async (
  phase: "during encoding" | "at the final chunk",
) => {
  const atEnd = phase === "at the final chunk";
  const session = createTestBinarySession(() => {
    throw new Error("A bundle read must not start an analysis provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: {} },
  );
  server.enableRequestTracking();
  const client = createSchemaClient("evidence-response-encoding-cancellation");
  onTestFinished(async () => {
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
      result: { text: '雪😀"\\\n'.repeat(atEnd ? 32 : 80 * 1_024) },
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

  const request = { name: "get_evidence_bundle", arguments: {} };
  await cancelDuringEncoding(
    server,
    client,
    request,
    (payload) =>
      payload.result === snapshot && (atEnd ? "queued-at-end" : true),
  );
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

  const reply = await client.callTool(request);
  expect(parseMcpEvidenceBundle(reply)).toEqual(snapshot);
  const text = reply.content[0];
  if (text?.type !== "text") throw new Error("Missing Evidence response text");
  expect(JSON.parse(text.text)).toEqual(reply.structuredContent);
};

it.each(["during encoding", "at the final chunk"] as const)(
  "cancels an Evidence response %s and returns the complete bundle on retry",
  checkBundleCancellation,
);

const errorClient = async () => {
  const session = createTestBinarySession(() => {
    throw new Error("An error response must not start a provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: { REA_AGENT_RESULT_BUDGET_BYTES: "2097152" } },
  );
  server.enableRequestTracking();
  const client = await linkFixtureClient(server, {
    name: "error-encoding-cancellation",
    version: "1",
  });
  onTestFinished(async () => {
    await closeVerifierResources([
      () => client.close(),
      () => server.close(),
      async () => {
        const closed = await session.close();
        if (!closed.ok) throw closed.error;
      },
    ]);
  });
  return { session, server, client };
};

it("stops encoding a cancelled Unknown page and returns the same page on retry", async () => {
  const { session, server, client } = await errorClient();
  const recorded = session.recordUnknown(
    recordUnknownInputSchema.parse({
      question: `Fixture question ${"x".repeat(384 * 1_024)}`,
      severity: "medium",
      domain: "encoding-fixture",
    }),
  );
  if (!recorded.ok) throw recorded.error;
  const request = {
    name: "list_unknowns",
    arguments: { offset: 0, limit: 1, domain: "encoding-fixture" },
  };
  const expected = session.listUnknownsPage(request.arguments);
  expect(expected).toMatchObject({ items: [recorded.value], total: 1 });

  const frames = vi.spyOn(InMemoryTransport.prototype, "send");
  try {
    await cancelDuringEncoding(server, client, request, ({ result }) => {
      if (!isRecord(result) || !Array.isArray(result.items)) return false;
      const first: unknown = result.items[0];
      return isRecord(first) && first.unknown_id === recorded.value.unknown_id;
    });
    const submitted = frames.mock.calls
      .map(([message]) => message)
      .find(
        (message) => "method" in message && message.method === "tools/call",
      );
    if (submitted === undefined || !("id" in submitted))
      throw new Error("Missing list_unknowns request");
    expect(
      frames.mock.calls.some(
        ([message]) =>
          "id" in message &&
          message.id === submitted.id &&
          ("result" in message || "error" in message),
      ),
    ).toBe(false);
  } finally {
    frames.mockRestore();
  }

  expect(session.listUnknownsPage(request.arguments)).toEqual(expected);
  const reply = await client.callTool(request);
  expect(reply.isError).not.toBe(true);
  expect(reply.structuredContent).toEqual({ result: expected });
});

it("does not restart a cancelled input error during reply recovery", async () => {
  const { server, client } = await errorClient();
  const unknown = "x".repeat(384 * 1024);
  const request = {
    name: "get_evidence_bundle",
    arguments: { detail: "complete", [unknown]: true },
  };
  await cancelDuringEncoding(server, client, request, (payload) =>
    Array.isArray(errorDetails(payload)?.issues),
  );
  const { error } = parseMcpToolError(await client.callTool(request));
  expect(error).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: [unknown], reason: "unknown_argument" }] },
  });
});

const checkComparisonErrorCancellation = async (
  phase: "during encoding" | "at the final chunk",
) => {
  const atEnd = phase === "at the final chunk";
  const { session, server, client } = await errorClient();
  const fixture = ARTIFACT_COMPARISON_EXAMPLE.left;
  const inventory = createEvidence(
    { path: "fixture-left", sha256: "0".repeat(64), format: "file" },
    fixture.provider,
    {
      operation: fixture.operation,
      parameters: {},
      result: fixture.normalized_result,
      confidence: "observed",
      authority: "shipped-artifact",
      limitations: atEnd
        ? ["Retained fixture observation."]
        : Array.from({ length: 640 }, () => "fixture ".repeat(128)),
    },
  );
  expect(session.recordEvidence(inventory).ok).toBe(true);
  const missing = ARTIFACT_COMPARISON_EXAMPLE.right.evidence_id;
  const request = {
    name: "compare_artifacts",
    arguments: {
      left: { kind: "retained-evidence", evidence_id: inventory.evidence_id },
      right: { kind: "retained-evidence", evidence_id: missing },
      ...(atEnd ? { detail: "complete" } : {}),
    },
  };
  const wire = vi.spyOn(InMemoryTransport.prototype, "send");
  try {
    await cancelDuringEncoding(
      server,
      client,
      request,
      (payload) =>
        Array.isArray(errorDetails(payload)?.argument_observations) &&
        (atEnd ? "queued-at-end" : true),
    );
    const sent = wire.mock.calls.find(
      ([message]) => "method" in message && message.method === "tools/call",
    )?.[0];
    if (sent === undefined || !("id" in sent))
      throw new Error("Missing compare_artifacts request");
    expect(
      wire.mock.calls.some(
        ([message]) =>
          !("method" in message) && "id" in message && message.id === sent.id,
      ),
    ).toBe(false);
  } finally {
    wire.mockRestore();
  }
  expect(parseMcpToolError(await client.callTool(request)).error).toMatchObject(
    {
      code: "invalid_request",
      details: {
        reason: "missing",
        evidence_id: missing,
        argument_observations: [{ argument: "left", observation: inventory }],
      },
    },
  );
};

it.each(["during encoding", "at the final chunk"] as const)(
  "cancels a comparison error %s and preserves the normal retry",
  checkComparisonErrorCancellation,
);

const checkCancelledOmission = async (
  phase: "first candidate" | "last candidate" | "omission retry",
) => {
  const delivery = createToolResultDelivery(1024 * 1024, {
    REA_AGENT_RESULT_BUDGET_BYTES: "unbudgeted",
  });
  const server = new EvidenceMcpServer(
    { name: "omission-retry", version: "1" },
    { capabilities: {} },
    undefined,
    delivery,
  );
  const observation = (size: number) =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "fixture_observation",
        parameters: {},
        result: { text: "x".repeat(size * 1024) },
      },
    );
  const lastCandidate = phase === "last candidate";
  const partial = observation(lastCandidate ? 1_152 : 540);
  const completed = observation(lastCandidate ? 32 : 640);
  const kept = lastCandidate
    ? {
        field: "completed_observation",
        kind: "inline-evidence",
        evidence: completed,
      }
    : {
        field: "partial_observation",
        kind: "unretained-evidence",
        evidence: partial,
      };
  const omitted = lastCandidate
    ? { field: "partial_observation", evidence: partial }
    : { field: "completed_observation", evidence: completed };
  const request = { name: "inline_failure", arguments: {} };
  server.registerTool(request.name, { inputSchema: z.object({}) }, async () =>
    delivery.toDetailedErrorToolResult(
      new AnalysisInputError(request.name),
      {
        partial_observation: {
          kind: "unretained-evidence",
          evidence: partial,
        },
        completed_observation: {
          kind: "inline-evidence",
          evidence: completed,
        },
      },
      true,
    ),
  );
  server.enableRequestTracking();
  const client = await linkFixtureClient(server, {
    name: "omission-client",
    version: "1",
  });
  onTestFinished(async () => {
    await closeVerifierResources([() => client.close(), () => server.close()]);
  });
  const passes: string[] = [];
  const wire = vi.spyOn(InMemoryTransport.prototype, "send");
  try {
    await cancelDuringEncoding(server, client, request, (payload) => {
      if (
        phase !== "omission retry" &&
        (payload.kind === "unretained-evidence" ||
          payload.kind === "inline-evidence")
      ) {
        passes.push(payload.kind);
        if (phase === "first candidate") return "queued";
        return payload.kind === "inline-evidence" && "queued-after-measurement";
      }
      const details = errorDetails(payload);
      if (details === undefined) return false;
      const compact = isRecord(details[`${omitted.field}_omitted`]);
      passes.push(compact ? "compact" : "full");
      return (
        phase === "omission retry" && compact && isRecord(details[kept.field])
      );
    });
    const submitted = wire.mock.calls.find(
      ([message]) => "method" in message && message.method === "tools/call",
    )?.[0];
    if (submitted === undefined || !("id" in submitted))
      throw new Error("Expected an MCP tool request");
    expect(
      wire.mock.calls.some(
        ([message]) =>
          !("method" in message) &&
          "id" in message &&
          message.id === submitted.id,
      ),
    ).toBe(false);
  } finally {
    wire.mockRestore();
  }
  expect(passes).toEqual(
    {
      "first candidate": ["full", "unretained-evidence"],
      "last candidate": ["full", "unretained-evidence", "inline-evidence"],
      "omission retry": ["full", "compact"],
    }[phase],
  );
  const response = await client.callTool(request);
  expect(response._meta).toMatchObject({
    provenance: { untrusted_content: true, source: "analysis_target" },
  });
  const error = parseMcpToolError(response).error;
  expect(error).toMatchObject({
    code: "invalid_request",
    details: {
      [kept.field]: { kind: kept.kind, evidence: kept.evidence },
      [`${omitted.field}_omitted`]: {
        reason: "mcp-response-limit",
        constraint: "receive-buffer",
        evidence_id: omitted.evidence.evidence_id,
        ...(lastCandidate
          ? { retention: "unretained" }
          : { retention: "unknown", source_closure: "not-established" }),
      },
    },
  });
  expect(error.details).not.toHaveProperty(omitted.field);
  expect(error.details).not.toHaveProperty(`${kept.field}_omitted`);
};

it.each(["first candidate", "last candidate", "omission retry"] as const)(
  "stops work on an oversized inline observation error during %s",
  checkCancelledOmission,
);

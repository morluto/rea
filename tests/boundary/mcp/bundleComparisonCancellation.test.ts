import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import * as bundleFiles from "../../../src/application/EvidenceBundleFiles.js";

import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  serializeEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { JsonKeyEncoder } from "../../../src/domain/jsonSerialization.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { holdFirstFileRead } from "../../support/holdFirstFileRead.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createSchemaClient } from "../../support/mcp/mcpFixture.js";

it("leaves the session unchanged after bundle comparison cancellation and permits a retry", async () => {
  const root = await createTestTempDirectory("rea-mcp-compare-cancel-");
  const leftPath = join(root, "left.json");
  const rightPath = join(root, "right.json");
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const left = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "observation",
    parameters: { side: "left" },
    result: { side: "left" },
  });
  const right = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "observation",
    parameters: { side: "right" },
    result: { side: "right" },
  });
  const leftContents =
    " ".repeat(8 * 1024 * 1024) +
    serializeEvidenceBundle(createEvidenceBundle([left]));
  await Promise.all([
    writeFile(leftPath, leftContents),
    writeFile(
      rightPath,
      serializeEvidenceBundle(createEvidenceBundle([right])),
    ),
  ]);

  const session = createTestBinarySession(() => {
    throw new Error("Bundle comparison must not start a binary provider");
  });
  const existing = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "existing_observation",
    parameters: {},
    result: { retained: true },
  });
  const recorded = session.recordEvidence(existing);
  if (!recorded.ok) throw recorded.error;
  const before = session.exportEvidenceBundle();
  const server = createServer({ kind: "session", session });
  const client = new Client(
    {
      name: "bundle-comparison-cancellation",
      version: "1",
    },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const controller = new AbortController();
  let releaseRead: (() => void) | undefined;
  onTestFinished(async () => {
    controller.abort();
    releaseRead?.();
    vi.restoreAllMocks();
    await client.close();
    await server.close();
    await session.close();
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const reader = await holdFirstFileRead(leftPath);
  releaseRead = reader.release;

  const dispatch = phaseArrival();
  const send = clientTransport.send.bind(clientTransport);
  vi.spyOn(clientTransport, "send").mockImplementation(
    async (message, ...args) => {
      await send(message, ...args);
      if ("method" in message && message.method === "tools/call")
        dispatch.arrive();
    },
  );
  let resolveCompleted: (() => void) | undefined;
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve;
  });
  let settledResult: unknown;
  const deliver = ToolResultDelivery.prototype.toCallToolResult;
  vi.spyOn(ToolResultDelivery.prototype, "toCallToolResult").mockImplementation(
    function (this: ToolResultDelivery, result, contract) {
      const reply = deliver.call(this, result, contract);
      if (contract.name === "compare_bundles") {
        settledResult = result;
        resolveCompleted?.();
      }
      return reply;
    },
  );

  const args = {
    left_bundle_path: leftPath,
    right_bundle_path: rightPath,
    record_pairs: [
      {
        left_evidence_id: left.evidence_id,
        right_evidence_id: right.evidence_id,
      },
    ],
  };
  const cancellation = client
    .callTool(
      { name: "compare_bundles", arguments: args },
      { signal: controller.signal },
    )
    .then(
      () => "completed",
      (error: unknown) => error,
    );
  await dispatch.reached(cancellation, "compare_bundles dispatch");
  await reader.reached(cancellation, "first file read");
  await client.ping();
  controller.abort(new Error("SDK bundle comparison cancellation"));
  reader.release();
  expect(await cancellation).toMatchObject({
    message: expect.stringContaining("SDK bundle comparison cancellation"),
  });
  await completed;
  expect(settledResult).toMatchObject({
    ok: false,
    error: expect.any(AnalysisCancelledError),
  });
  expect(reader.readCount).toBe(1);
  expect(reader.totalReadBytes).toBeLessThan(leftContents.length);
  expect(session.exportEvidenceBundle()).toEqual(before);

  await client.ping();
  const retry = await client.callTool({
    name: "compare_bundles",
    arguments: args,
  });
  expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
  expect(retry.structuredContent).toMatchObject({
    normalized_result: { status: "changed" },
  });
  const after = session.exportEvidenceBundle();
  expect(after.unknowns).toEqual(before.unknowns);
  expect(after.records).toEqual(
    expect.arrayContaining([
      ...before.records,
      left,
      right,
      expect.objectContaining({
        operation: "compare_bundles",
        evidence_links: [left.evidence_id, right.evidence_id],
      }),
    ]),
  );
});

it("stops hashing an authenticated comparison bundle when its SDK caller cancels", async () => {
  const root = await createTestTempDirectory("rea-compare-cancel-digest-");
  const leftPath = join(root, "left.json");
  const rightPath = join(root, "right.json");
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const large = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_observation",
    parameters: {},
    result: {
      a_comparison_digest_start: "雪😀".repeat(86 * 1_024),
      z_comparison_digest_tail: true,
    },
  });
  const small = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_observation",
    parameters: {},
    result: true,
  });
  const bundle = createEvidenceBundle([large, small]);
  const expectedDigest = digestCanonicalValue(bundle);
  const contents = serializeEvidenceBundle(bundle);
  await Promise.all([
    writeFile(leftPath, contents),
    writeFile(rightPath, contents),
  ]);

  const session = createTestBinarySession(() => {
    throw new Error("Bundle comparison must not start a binary provider");
  });
  const before = session.exportEvidenceBundle();
  const server = createServer(
    { kind: "session", session },
    { environment: {} },
  );
  server.enableRequestTracking();
  const client = createSchemaClient("bundle-comparison-digest-cancellation");
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    vi.restoreAllMocks();
    await client.close();
    await server.close();
    await session.close();
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  let authenticated = false;
  const read = bundleFiles.readComparisonEvidenceBundles;
  const reader = vi
    .spyOn(bundleFiles, "readComparisonEvidenceBundles")
    .mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      authenticated = result.ok;
      return result;
    });
  const started = phaseArrival();
  const readTail = vi.fn();
  const originalEncode = JsonKeyEncoder.prototype.encode;
  const encoder = vi
    .spyOn(JsonKeyEncoder.prototype, "encode")
    .mockImplementation(function (this: JsonKeyEncoder, key) {
      if (authenticated && key === "a_comparison_digest_start") {
        started.arrive();
        controller.abort(
          new Error("Cancelled during bundle comparison hashing"),
        );
      }
      if (authenticated && key === "z_comparison_digest_tail") readTail();
      return originalEncode.call(this, key);
    });
  const request = {
    name: "compare_bundles",
    arguments: { left_bundle_path: leftPath, right_bundle_path: rightPath },
  };
  const running = client.callTool(request, { signal: controller.signal });
  const cancelled = expect(running).rejects.toMatchObject({
    message: expect.stringContaining(
      "Cancelled during bundle comparison hashing",
    ),
  });
  await started.reached(running, "comparison bundle hashing");
  await cancelled;
  expect(await server.drainRequests()).toBe(true);
  expect(readTail).not.toHaveBeenCalled();
  expect(session.exportEvidenceBundle()).toEqual(before);

  encoder.mockRestore();
  reader.mockRestore();
  await client.ping();
  const retry = await client.callTool(request);
  expect(retry.isError, JSON.stringify(retry.structuredContent)).not.toBe(true);
  expect(retry.structuredContent).toMatchObject({
    normalized_result: {
      status: "unchanged",
      left_bundle_sha256: expectedDigest,
      right_bundle_sha256: expectedDigest,
    },
  });
});

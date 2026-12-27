import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import * as bundleFiles from "../../../src/application/EvidenceBundleFiles.js";

import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { bundleComparisonResultSchema } from "../../../src/domain/bundleComparison.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  serializeEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { JsonKeyEncoder } from "../../../src/domain/jsonSerialization.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createServer } from "../../../src/server/createServer.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { holdFirstFileRead } from "../../support/holdFirstFileRead.js";
import { createSchemaClient } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const comparisonFixture = async () => {
  const session = createTestBinarySession(() => {
    throw new Error("Bundle comparison must not start a binary provider");
  });
  const server = createServer(
    { kind: "session", session },
    { environment: {} },
  );
  server.enableRequestTracking();
  const client = createSchemaClient("bundle-comparison-cancellation");
  const controller = new AbortController();
  let releaseRead: (() => void) | undefined;
  onTestFinished(() =>
    closeVerifierResources([
      () => controller.abort(),
      () => releaseRead?.(),
      () => server.drainRequests(),
      () => vi.restoreAllMocks(),
      () => client.close(),
      () => server.close(),
      () => session.close(),
    ]),
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const delivery = vi.spyOn(ToolResultDelivery.prototype, "toErrorToolResult");
  return {
    session,
    client,
    clientTransport,
    controller,
    async holdRead(path: string) {
      const reader = await holdFirstFileRead(path);
      releaseRead = reader.release;
      return reader;
    },
    async expectCancellation() {
      expect(await server.drainRequests()).toBe(true);
      const failures = delivery.mock.calls
        .filter((_, index) => delivery.mock.contexts[index] === server.delivery)
        .map(([error]) => error);
      expect(failures).toMatchObject([{ operation: "compare_bundles" }]);
      expect(failures[0]).toBeInstanceOf(AnalysisCancelledError);
    },
  };
};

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

  const {
    session,
    client,
    clientTransport,
    controller,
    expectCancellation,
    holdRead,
  } = await comparisonFixture();
  const existing = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "existing_observation",
    parameters: {},
    result: { retained: true },
  });
  const recorded = session.recordEvidence(existing);
  if (!recorded.ok) throw recorded.error;
  const before = session.exportEvidenceBundle();
  const reader = await holdRead(leftPath);

  const dispatch = phaseArrival();
  const send = clientTransport.send.bind(clientTransport);
  vi.spyOn(clientTransport, "send").mockImplementation(
    async (message, ...args) => {
      await send(message, ...args);
      if ("method" in message && message.method === "tools/call")
        dispatch.arrive();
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
  await expectCancellation();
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

  const { session, client, controller, expectCancellation } =
    await comparisonFixture();
  const before = session.exportEvidenceBundle();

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
  const running = client.callTool(request, { signal: controller.signal }).then(
    () => "completed",
    (error: unknown) => error,
  );
  await started.reached(running, "comparison bundle hashing");
  expect(await running).toMatchObject({
    message: expect.stringContaining(
      "Cancelled during bundle comparison hashing",
    ),
  });
  await expectCancellation();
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

it("stops validating bundle comparison summary rows after SDK cancellation", async () => {
  const root = await createTestTempDirectory("rea-mcp-bundle-summary-");
  const leftPath = join(root, "left.json");
  const rightPath = join(root, "right.json");
  const count = 260;
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const records = Array.from({ length: count }, (_, index) =>
    createEvidence(unknownTarget("not-observed"), provider, {
      operation: "observation",
      parameters: { index },
      result: { index },
    }),
  );
  await Promise.all([
    writeFile(leftPath, serializeEvidenceBundle(createEvidenceBundle([]))),
    writeFile(
      rightPath,
      serializeEvidenceBundle(createEvidenceBundle(records)),
    ),
  ]);

  const { client, session } = await createApplicationMcpHarness();
  const request = {
    name: "compare_bundles",
    arguments: {
      left_bundle_path: leftPath,
      right_bundle_path: rightPath,
      detail: "summary",
    },
  };
  const observer = observeToolCall(request.name, { kind: "none" });
  const controller = new AbortController();
  const reason = new Error("cancel bundle comparison summary");
  const queued = phaseArrival();
  const row = bundleComparisonResultSchema.shape.changes.element;
  const parse = row.safeParse.bind(row);
  const parseRow = vi
    .spyOn(row, "safeParse")
    .mockImplementationOnce((value) => {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
      return parse(value);
    });
  onTestFinished(() => {
    controller.abort();
    parseRow.mockRestore();
    observer.restore();
  });

  const pending = client.callTool(request, { signal: controller.signal }).then(
    () => "fulfilled",
    (cause: unknown) => cause,
  );
  await queued.reached(
    pending,
    "queue cancellation during bundle row validation",
  );
  expect(await pending).toMatchObject({
    message: expect.stringContaining(reason.message),
  });
  await observer.settled(
    new Promise<never>(() => undefined),
    "cancelled bundle summary",
  );
  expect.soft(parseRow.mock.calls.length).toBeLessThan(count);
  expect(observer.replies).toEqual([]);
  parseRow.mockRestore();
  observer.restore();

  const saved = session.recordsForAnalysis();
  expect(saved.map(({ operation }) => operation)).not.toContain(
    "inspect_analysis_view",
  );
  const parent = saved.find(({ operation }) => operation === "compare_bundles");
  if (parent === undefined)
    throw new Error("Missing retained bundle comparison");
  expect(
    bundleComparisonResultSchema.parse(parent.normalized_result).changes,
  ).toHaveLength(count);
  await expect(client.ping()).resolves.toEqual({});
  const summary = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view: { kind: "summary" },
    },
  });
  expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
  expect(
    parseEvidence(summary.structuredContent).normalized_result,
  ).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    kind: "summary",
    summary: { retained_changes: count, counts: { unresolved: count } },
  });
});

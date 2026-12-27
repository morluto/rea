import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { ServerContext, ToolCallback } from "@modelcontextprotocol/server";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import * as retentionSizing from "../../../src/application/investigation/InvestigationRetention.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import * as evidenceModule from "../../../src/domain/evidence.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import {
  createEvidenceBundle,
  type EvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import {
  snapshotBinding,
  snapshotTarget,
} from "../../../src/domain/analysisSnapshot.js";
import {
  ANALYSIS_SNAPSHOT_PROFILE,
  ANALYSIS_SNAPSHOT_TARGET,
} from "../../../src/domain/analysisSnapshot.fixture.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createServer } from "../../../src/server/createServer.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import * as evidenceBundleFiles from "../../../src/application/EvidenceBundleFiles.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const bundleInput = (bundle: EvidenceBundle, snapshot: boolean) =>
  snapshot
    ? {
        target: snapshotTarget(ANALYSIS_SNAPSHOT_TARGET),
        binding: snapshotBinding(ANALYSIS_SNAPSHOT_PROFILE),
        entries: [],
        workflow_entries: [],
        evidence_bundle: bundle,
      }
    : bundle;

it.each([
  { queued: false, snapshot: false },
  { queued: true, snapshot: false },
  { queued: true, snapshot: true },
])(
  "retains abort reason (queued: $queued, snapshot: $snapshot)",
  async ({ queued, snapshot }) => {
    const root = await createTestTempDirectory(
      "rea-mcp-import-post-read-cancel-",
    );
    const path = join(root, "bundle.json");
    const session = createTestBinarySession(() => {
      throw new Error("Evidence import must not start a binary provider");
    });
    const evidence = createEvidence(
      snapshot ? ANALYSIS_SNAPSHOT_TARGET : unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "imported_observation",
        parameters: {},
        result: { retained: true },
      },
    );
    await writeFile(
      path,
      JSON.stringify(bundleInput(createEvidenceBundle([evidence]), snapshot)),
    );
    const registration = vi.spyOn(EvidenceMcpServer.prototype, "registerTool");
    const server = createServer({ kind: "session", session });
    onTestFinished(async () => {
      vi.restoreAllMocks();
      await server.close();
      await session.close();
    });
    const contract = toolContract("import_evidence_bundle");
    const registered = registration.mock.calls.find(
      ([name]) => name === contract.name,
    );
    if (registered === undefined)
      throw new Error("Missing bundle import handler");
    const handler = registered[2] as unknown as ToolCallback<
      typeof contract.inputSchema
    >;
    const reason = { request: "cancel after authenticated bundle read" };
    const controller = new AbortController();
    const before = session.exportEvidenceBundle();
    const read = evidenceBundleFiles.readEvidenceImport;
    const authenticatedRead = vi
      .spyOn(evidenceBundleFiles, "readEvidenceImport")
      .mockImplementationOnce(async (...args) => {
        const loaded = await read(...args);
        if (queued) setImmediate(() => controller.abort(reason));
        else controller.abort(reason);
        return loaded;
      });
    const imported = vi.spyOn(session, "importEvidenceBundle");
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );

    const response = await handler(
      contract.inputSchema.parse({ path, snapshot }),
      {
        mcpReq: { signal: controller.signal },
      } as ServerContext,
    );
    expect(imported).not.toHaveBeenCalled();
    expect(session.exportEvidenceBundle()).toEqual(before);
    const delivered = delivery.mock.calls[0]?.[0];
    if (delivered === undefined)
      throw new Error("Expected import cancellation at delivery");
    expect(response.isError).toBe(true);
    expect(delivered._tag).toBe("AnalysisCancelledError");
    expect(delivered.cause).toBe(reason);
    expect(authenticatedRead).toHaveBeenCalledOnce();
  },
);

it("keeps the complete session unchanged after SDK import cancellation and permits a retry", async () => {
  const root = await createTestTempDirectory("rea-mcp-import-cancel-");
  const path = join(root, "bundle.json");
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not start a binary provider");
  });
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const existing = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "existing_observation",
    parameters: {},
    result: { retained: true },
  });
  const recorded = session.recordEvidence(existing);
  if (!recorded.ok) throw recorded.error;
  const imported = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "imported_observation",
    parameters: {},
    result: { retained: "雪😀" },
  });
  const bundle = createEvidenceBundle([imported]);
  await writeFile(path, " ".repeat(9 * 1024 * 1024) + JSON.stringify(bundle));
  const server = createServer({ kind: "session", session });
  const client = new Client(
    {
      name: "evidence-import-cancellation",
      version: "1",
    },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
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
  const unknown = await client.callTool({
    name: "record_unknown",
    arguments: {
      question: "Which boundary remains unknown?",
      domain: "fixture",
      severity: "medium",
      required_authority: null,
      required_confidence: "derived",
      required_environment: null,
      recommended_probes: [],
      relationships: [],
    },
  });
  expect(unknown.isError, JSON.stringify(unknown)).not.toBe(true);
  const before = session.exportEvidenceBundle();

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
  let settledFailure: unknown;
  const deliver = ToolResultDelivery.prototype.toPartialErrorToolResult;
  vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  ).mockImplementation(function (
    this: ToolResultDelivery,
    error,
    targetContent,
    recordEvidence,
  ) {
    const reply = deliver.call(this, error, targetContent, recordEvidence);
    settledFailure = error;
    resolveCompleted?.();
    return reply;
  });
  const cancellation = client
    .callTool(
      { name: "import_evidence_bundle", arguments: { path } },
      { signal: controller.signal },
    )
    .then(
      () => "completed",
      (error: unknown) => error,
    );
  await dispatch.reached(cancellation, "import_evidence_bundle dispatch");
  await client.ping();
  controller.abort(new Error("SDK import cancellation verification"));
  expect(await cancellation).toMatchObject({
    message: expect.stringContaining("SDK import cancellation verification"),
  });
  await completed;
  expect(session.exportEvidenceBundle()).toEqual(before);
  expect(settledFailure).toBeInstanceOf(AnalysisCancelledError);
  await client.ping();
  const retry = await client.callTool({
    name: "import_evidence_bundle",
    arguments: { path },
  });
  expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
  expect(retry.structuredContent).toMatchObject({
    result: {
      imported: 1,
      unknowns_added: 0,
      total: before.records.length + 1,
    },
  });
  const after = session.exportEvidenceBundle();
  expect(after.unknowns).toEqual(before.unknowns);
  expect(after.records).toHaveLength(before.records.length + 1);
  expect(after.records).toEqual(
    expect.arrayContaining([...before.records, imported]),
  );
  await client.ping();
});

it("interrupts heap admission of a plain Evidence bundle before committing", async () => {
  const root = await createTestTempDirectory("rea-mcp-import-headroom-cancel-");
  const path = join(root, "bundle.json");
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not start a binary provider");
  });
  const rows = Array.from({ length: 8192 }, (_, index) => ({
    bundle_headroom_fixture: index,
    key: `fixture-${String(index)}`,
    value: "x".repeat(64),
  }));
  const record = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    { operation: "fixture_observation", parameters: {}, result: { rows } },
  );
  await writeFile(path, JSON.stringify(createEvidenceBundle([record])));

  const server = createServer({ kind: "session", session });
  server.enableRequestTracking();
  const client = await linkFixtureClient(server, {
    name: "evidence-import-headroom-cancellation",
    version: "1",
  });
  const controller = new AbortController();
  const reason = new Error("cancel bundle heap admission");
  const visited = new Set<object>();
  const originalKeys = Object.keys;
  const estimate = vi.spyOn(Object, "keys").mockImplementation((value) => {
    if (
      typeof value === "object" &&
      value !== null &&
      Object.hasOwn(value, "bundle_headroom_fixture")
    ) {
      if (visited.size === 0) setImmediate(() => controller.abort(reason));
      visited.add(value);
    }
    return originalKeys(value);
  });
  const commit = vi.spyOn(session, "importEvidenceBundle");
  const observed = observeToolCall("import_evidence_bundle", { kind: "none" });
  const request = { name: "import_evidence_bundle", arguments: { path } };
  try {
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toThrow(reason.message);
    await observed.settled(
      server.drainRequests(),
      "cancelled bundle heap admission",
    );
    expect(visited.size).toBeGreaterThan(0);
    expect.soft(visited.size).toBeLessThan(rows.length);
    expect(observed.replies).toEqual([]);
    expect(commit).not.toHaveBeenCalled();
    expect(session.recordsForAnalysis()).toEqual([]);

    estimate.mockRestore();
    const retry = await client.callTool(request);
    expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
    expect(retry.structuredContent).toMatchObject({
      result: { imported: 1, total: 1 },
    });
    expect(session.recordsForAnalysis()).toEqual([record]);
  } finally {
    controller.abort();
    estimate.mockRestore();
    commit.mockRestore();
    observed.restore();
    await client.close();
    await server.close();
    await session.close();
  }
});

it("interrupts authentication of a plain bundle before committing imported Evidence", async () => {
  const root = await createTestTempDirectory(
    "rea-mcp-import-authentication-cancel-",
  );
  const path = join(root, "bundle.json");
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not start a binary provider");
  });
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const record = (index: number) =>
    createEvidence(unknownTarget("not-observed"), provider, {
      operation: "fixture_observation",
      parameters: { index },
      result: { index },
    });
  const records = Array.from({ length: 520 }, (_, index) => record(index));
  const ids = new Set(records.map(({ evidence_id }) => evidence_id));
  const existing = record(records.length);
  expect(session.recordEvidence(existing).ok).toBe(true);
  await writeFile(path, JSON.stringify(createEvidenceBundle(records)));

  const server = createServer({ kind: "session", session });
  server.enableRequestTracking();
  const client = await linkFixtureClient(server, {
    name: "evidence-import-authentication-cancellation",
    version: "1",
  });
  const controller = new AbortController();
  const original = evidenceModule.authenticateParsedEvidence;
  const visited = vi.fn();
  const authenticate = vi
    .spyOn(evidenceModule, "authenticateParsedEvidence")
    .mockImplementation((record, ...args) => {
      if (ids.has(record.evidence_id)) {
        visited(record.evidence_id);
        if (visited.mock.calls.length === 1)
          setImmediate(() =>
            controller.abort(new Error("cancel bundle authentication")),
          );
      }
      return original(record, ...args);
    });
  const commit = vi.spyOn(session, "importEvidenceBundle");
  const observed = observeToolCall("import_evidence_bundle", { kind: "none" });
  const request = { name: "import_evidence_bundle", arguments: { path } };
  try {
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toThrow("cancel bundle authentication");
    await observed.settled(
      server.drainRequests(),
      "cancelled bundle authentication",
    );
    expect(visited.mock.calls.length).toBeGreaterThan(0);
    expect.soft(visited.mock.calls.length).toBeLessThan(records.length);
    expect(observed.replies).toEqual([]);
    expect(commit).not.toHaveBeenCalled();
    expect(session.recordsForAnalysis()).toEqual([existing]);

    authenticate.mockRestore();
    const retry = await client.callTool(request);
    expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
    expect(retry.structuredContent).toMatchObject({
      result: { imported: records.length, total: records.length + 1 },
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(session.exportEvidenceBundle()).toEqual(
      createEvidenceBundle([existing, ...records]),
    );
  } finally {
    controller.abort();
    observed.restore();
    commit.mockRestore();
    authenticate.mockRestore();
    await client.close();
    await server.close();
    await session.close();
  }
});

it.each([
  { mode: "cancel during staging", count: 520 },
  { mode: "cancel before commit", count: 1 },
  { mode: "record during staging", count: 520 },
] as const)(
  "keeps Evidence import atomic when callers $mode",
  async ({ mode, count }) => {
    const directory = await createTestTempDirectory("rea-mcp-import-staging-");
    const path = join(directory, "bundle.json");
    const session = createTestBinarySession(() => {
      throw new Error("Evidence import must not start a binary provider");
    });
    const provider = { id: "fixture", name: "Fixture", version: "1" };
    const record = (index: number) =>
      createEvidence(unknownTarget("not-observed"), provider, {
        operation: "fixture_observation",
        parameters: { index },
        result: { index },
      });
    const records = Array.from({ length: count }, (_, index) => record(index));
    const ids = new Set(records.map(({ evidence_id }) => evidence_id));
    const existing = record(count);
    expect(session.recordEvidence(existing).ok).toBe(true);
    const before = session.exportEvidenceBundle();
    const expected = createEvidenceBundle([existing, ...records]);
    await writeFile(path, JSON.stringify(createEvidenceBundle(records)));

    const server = createServer({ kind: "session", session });
    server.enableRequestTracking();
    const client = await linkFixtureClient(server, {
      name: "evidence-import-staging",
      version: "1",
    });
    const controller = new AbortController();
    const reason = new Error("cancel Evidence import after measuring a record");
    const publish = vi.fn();
    const unsubscribe = session.onAnalysisSnapshotChanged(publish);
    const recordConcurrently = vi.fn(() => session.recordEvidence(records[0]!));
    const original = retentionSizing.investigationValueBytes;
    let visited = 0;
    const measure = vi
      .spyOn(retentionSizing, "investigationValueBytes")
      .mockImplementation((value, budget) => {
        if (
          typeof value === "object" &&
          value !== null &&
          "evidence_id" in value &&
          typeof value.evidence_id === "string" &&
          ids.has(value.evidence_id) &&
          ++visited === 1
        ) {
          setImmediate(() => {
            if (mode === "record during staging") recordConcurrently();
            else controller.abort(reason);
          });
        }
        return original(value, budget);
      });
    const observed = observeToolCall("import_evidence_bundle", {
      kind: "none",
    });
    const request = { name: "import_evidence_bundle", arguments: { path } };
    const call = client.callTool(request, { signal: controller.signal });
    const outcome = settledCause(call);
    try {
      if (mode === "record during staging") {
        const response = await call;
        await observed.settled(
          server.drainRequests(),
          "import with a concurrent record",
        );
        await client.ping();
        expect(recordConcurrently.mock.results[0]?.value).toMatchObject({
          ok: true,
        });
        expect(response.isError).not.toBe(true);
        expect(response.structuredContent).toMatchObject({
          result: { imported: count - 1, total: count + 1 },
        });
        expect(session.exportEvidenceBundle()).toEqual(expected);
        expect(publish).toHaveBeenCalledTimes(2);
        return;
      }

      expect.soft(await outcome).toMatchObject({
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(
        server.drainRequests(),
        "cancelled import staging",
      );
      expect(visited).toBeGreaterThan(0);
      if (count > 1) expect.soft(visited).toBeLessThan(count);
      expect.soft(session.exportEvidenceBundle()).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
      expect(observed.replies).toEqual([]);

      measure.mockRestore();
      await client.ping();
      const retry = await client.callTool(request);
      expect(retry.isError).not.toBe(true);
      expect(retry.structuredContent).toMatchObject({
        result: { imported: count, total: count + 1 },
      });
      expect(session.exportEvidenceBundle()).toEqual(expected);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await outcome;
      unsubscribe();
      measure.mockRestore();
      observed.restore();
      await client.close();
      await server.close();
      await session.close();
    }
  },
);

it.each([false, true])(
  "retains a failed import close through SDK error projection (snapshot: %s)",
  async (snapshot) => {
    const root = await createTestTempDirectory("rea-mcp-import-close-");
    const path = join(root, "bundle.json");
    const session = createTestBinarySession(() => {
      throw new Error("Evidence import must not start a binary provider");
    });
    const provider = { id: "fixture", name: "Fixture", version: "1" };
    const existing = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "existing_observation",
      parameters: {},
      result: { retained: true },
    });
    const imported = createEvidence(
      snapshot ? ANALYSIS_SNAPSHOT_TARGET : unknownTarget("not-observed"),
      provider,
      {
        operation: "imported_observation",
        parameters: {},
        result: { retained: "close failure" },
      },
    );
    const recorded = session.recordEvidence(existing);
    if (!recorded.ok) throw recorded.error;
    await writeFile(
      path,
      JSON.stringify(bundleInput(createEvidenceBundle([imported]), snapshot)),
    );

    let allowClose = false;
    let retainedOwner: OwnedFileHandle | undefined;
    const originalClose = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        retainedOwner ??= this;
        if (!allowClose) throw new Error("persistent file close failure");
        return originalClose.call(this);
      });

    const server = createServer({ kind: "session", session });
    const client = await linkFixtureClient(server, {
      name: "evidence-import-close-failure",
      version: "1",
    });
    onTestFinished(async () => {
      allowClose = true;
      close.mockRestore();
      await client.close();
      await server.close();
      await session.close();
    });
    const before = session.exportEvidenceBundle();

    const result = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path, snapshot },
    });
    expect(result.isError).toBe(true);
    expect(session.exportEvidenceBundle()).toEqual(before);
    expect(retainedOwner).toBeDefined();
    expect(retainedOwner?.handle.fd).toBeGreaterThanOrEqual(0);

    await client.close();
    await expect(server.close()).rejects.toThrow("REA session cleanup failed");
    expect(retainedOwner?.handle.fd).toBeGreaterThanOrEqual(0);
    allowClose = true;
    close.mockRestore();
    await server.close();
    expect(retainedOwner?.handle.fd).toBe(-1);
    await session.close();
  },
);

it("retries a transient import close failure before admitting the bundle", async () => {
  const root = await createTestTempDirectory("rea-mcp-import-close-retry-");
  const path = join(root, "bundle.json");
  const session = createTestBinarySession(() => {
    throw new Error("Evidence import must not start a binary provider");
  });
  const imported = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "imported_observation",
      parameters: {},
      result: { retained: "retry succeeded" },
    },
  );
  await writeFile(path, JSON.stringify(createEvidenceBundle([imported])));

  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async () => {
      throw new Error("one transient file close failure");
    });
  const server = createServer({ kind: "session", session });
  const client = await linkFixtureClient(server, {
    name: "evidence-import-close-retry",
    version: "1",
  });
  onTestFinished(async () => {
    close.mockRestore();
    await client.close();
    await server.close();
    await session.close();
  });

  const result = await client.callTool({
    name: "import_evidence_bundle",
    arguments: { path },
  });
  close.mockRestore();
  expect(result.isError).not.toBe(true);
  expect(session.exportEvidenceBundle().records).toContainEqual(imported);
  await client.ping();
});

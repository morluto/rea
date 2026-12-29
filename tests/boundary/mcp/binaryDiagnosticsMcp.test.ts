import { createHash } from "node:crypto";
import { open, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { byteEntropySchema } from "../../../src/domain/native/byteEntropy.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import {
  advertisedMcpToolSchemas,
  assertRecordedMcpEvidence,
} from "../../fixtures/advertisedMcpTool.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { BinaryLayoutService } from "../../../src/application/binaryDiagnostics/BinaryLayoutService.js";
import { ByteEntropyService } from "../../../src/application/binaryDiagnostics/ByteEntropyService.js";
import { FileStringsService } from "../../../src/application/binaryDiagnostics/FileStringsService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { ok } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { withAdmittedAnalysis } from "../../../src/server/analysisAdmission.js";
import { silentLogger } from "../../../src/logger.js";
import { ArtifactResourceScope } from "../../../src/resources/index.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createDeferred } from "../../fixtures/deferred.js";
import {
  binaryLayoutFixture,
  BINARY_LAYOUT_TEST_PROVIDER,
} from "../../fixtures/binaryDiagnostics/layout.js";
import { inspectionTestProvider } from "../../fixtures/binaryDiagnostics/inspectionProvider.js";
import {
  elfExportImage,
  peStoredExportTableImage,
  peRepeatedExportNamesImage,
} from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { parseNativeExports } from "../../../src/domain/native/nativeExportParser.js";
import { createNativeExportsService } from "../../../src/composition/binaryDiagnostics/nativeExports.js";
import {
  connectFixtureClient,
  linkFixtureClient,
} from "../../support/mcp/mcpFixture.js";

it("reports the exhausted native export allowance through MCP", async () => {
  const root = await createTestTempDirectory("rea-native-export-mcp-limits-");
  const session = createTestBinarySession(() => {
    throw new Error("deep provider must not start");
  });
  const server = createServer({ kind: "session", session });
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    server,
    { name: "native-export-limits", version: "1" },
    resources,
  );

  const cases = [
    {
      filename: "byte-limit.dll",
      bytes: peRepeatedExportNamesImage(0x3000),
      boundary: "retained_text",
      maximum: 16777216,
      parameter: "max_text_bytes",
      excluded: "max_entries",
      unit: "bytes",
    },
    {
      filename: "count-limit.dll",
      bytes: peStoredExportTableImage(0x40001),
      boundary: "rows",
      maximum: 262144,
      parameter: "max_entries",
      excluded: "max_text_bytes",
      unit: "count",
    },
  ];
  for (const fixture of cases) {
    const path = join(root, fixture.filename);
    await writeFile(path, fixture.bytes);
    const response = await client.callTool({
      name: "inspect_native_exports",
      arguments: { path },
    });
    const { error } = parseMcpToolError(response);
    expect(error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: fixture.parameter,
          effective_value: fixture.maximum,
          unit: fixture.unit,
          applies_at: "next_call",
        },
        reported_limits: {
          boundary: fixture.boundary,
          maximum: fixture.maximum,
        },
      },
    });
    expect(error.remediation.action).toContain(fixture.parameter);
    expect(error.remediation.action).not.toContain(fixture.excluded);
  }
});

it.each(["inspect_native_exports", "inspect_byte_entropy"] as const)(
  "refuses %s summary before file admission when retention is unavailable",
  async (name) => {
    const service =
      name === "inspect_native_exports"
        ? createNativeExportsService()
        : new ByteEntropyService();
    const server = new EvidenceMcpServer(
      { name: "exports-preflight", version: "1" },
      {},
      undefined,
      createToolResultDelivery(undefined),
    );
    registerServiceTools(
      server,
      service instanceof ByteEntropyService
        ? { byteEntropy: service }
        : { nativeExports: service },
      { logger: silentLogger },
    );
    const client = await linkFixtureClient(server, {
      name: "exports-preflight-client",
      version: "1",
    });
    onTestFinished(async () => {
      await client.close();
      await server.close();
      await service.close();
    });
    const schemas = await advertisedMcpToolSchemas(client, name);
    expect(
      schemas.ajv.validate(schemas.inputSchema, {
        path: "/absent/native-library.so",
        detail: "summary",
      }),
    ).toBe(true);
    const refused = await client.callTool({
      name,
      arguments: { path: "/absent/native-library.so", detail: "summary" },
    });
    expect(parseMcpToolError(refused).error).toMatchObject({
      code: "capability_unavailable",
    });
    const complete = await client.callTool({
      name,
      arguments: { path: "/absent/native-library.so" },
    });
    expect(parseMcpToolError(complete).error.code).toBe("invalid_request");
  },
);

it.each([false, true])(
  "preserves a completed byte report through MCP cleanup failure and retry (retained=%s)",
  async (retained) => {
    const root = await createTestTempDirectory("rea-entropy-mcp-cleanup-");
    const path = join(root, "bytes.bin");
    const bytes = Buffer.alloc(512);
    await writeFile(path, bytes);
    let failClose = true;
    let closes = 0;
    const service = new ByteEntropyService({
      stat,
      open: async (...args) => {
        const file = await open(...args);
        const close = file.close.bind(file);
        file.close = async () => {
          closes++;
          if (failClose) throw new Error("injected descriptor close failure");
          await close();
        };
        return file;
      },
    });
    const session = createTestBinarySession(() => {
      throw new Error("deep provider must not start");
    });
    const recordEvidence = retained
      ? (evidence: Evidence) => session.recordEvidence(evidence)
      : undefined;
    const evidenceById = (id: string) => session.evidenceById(id);
    const admission = withAdmittedAnalysis({ kind: "session", session });
    const server = new EvidenceMcpServer(
      { name: "entropy-cleanup", version: "1" },
      {},
      recordEvidence,
      createToolResultDelivery(undefined),
    );
    registerServiceTools(
      server,
      { byteEntropy: service },
      {
        logger: silentLogger,
        recordEvidence,
        evidenceById,
        withAdmittedAnalysis: admission,
      },
    );
    registerServiceTools(
      server,
      { analysisView: {} },
      {
        logger: silentLogger,
        evidenceById,
        recordEvidence,
        withAdmittedAnalysis: admission,
      },
    );
    const client = await linkFixtureClient(server, {
      name: "entropy-cleanup-client",
      version: "1",
    });
    onTestFinished(async () => {
      failClose = false;
      try {
        await service.close();
      } finally {
        await client.close();
        await server.close();
        await session.close();
      }
    });
    const response = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: { path, block_size: 256 },
    });
    const failure = parseMcpToolError(response).error;
    expect(failure).toMatchObject({
      code: "cleanup_incomplete",
      retryable: false,
      details: { cleanup: "incomplete" },
    });
    expect(closes).toBe(1);
    const partial = failure.details?.partial_observation;
    let evidence;
    if (retained) {
      expect(partial).toEqual({
        kind: "retained-evidence",
        evidence_id: expect.any(String),
      });
      const reference = partial as { evidence_id: string };
      evidence = parseEvidence(evidenceById(reference.evidence_id));
      const viewed = await client.callTool({
        name: "inspect_analysis_view",
        arguments: { source: partial, view: { kind: "summary" } },
      });
      expect(viewed.isError).not.toBe(true);
      expect(
        parseEvidence(viewed.structuredContent).normalized_result,
      ).toMatchObject({
        kind: "summary",
        parent_evidence_id: evidence.evidence_id,
      });
      expect(closes).toBe(1);
    } else {
      evidence = parseEvidence(partial);
      expect(evidenceById(evidence.evidence_id)).toBeUndefined();
    }
    expect(evidence.operation).toBe("inspect_byte_entropy");
    expect(byteEntropySchema.parse(evidence.normalized_result)).toMatchObject({
      artifact: {
        path,
        bytes: 512,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      window: { offset: 0, length: 512 },
      file_entropy: 0,
      blocks: [
        { offset: 0, length: 256, entropy: 0 },
        { offset: 256, length: 256, entropy: 0 },
      ],
    });
    failClose = false;
    await service.close();
    expect(closes).toBe(2);
    if (retained) expect(evidenceById(evidence.evidence_id)).toEqual(evidence);
  },
);

it.each(["inspect_byte_entropy", "inspect_file_strings"] as const)(
  "cancels %s while an earlier file close is retried for a live request",
  async (name) => {
    const root = await createTestTempDirectory("rea-windowed-cleanup-mcp-");
    const earlier = join(root, "earlier.bin");
    const next = join(root, "next.bin");
    await writeFile(earlier, "earlier fixture\0");
    await writeFile(next, "next fixture\0");
    const resources = new ArtifactResourceScope();
    const retryStarted = createDeferred<void>();
    const releaseRetry = createDeferred<void>();
    const opened: string[] = [];
    let earlierCloses = 0;
    const files = {
      stat,
      open: async (...args: Parameters<typeof open>) => {
        const file = await open(...args);
        opened.push(String(args[0]));
        if (args[0] === earlier) {
          const close = file.close.bind(file);
          file.close = async () => {
            earlierCloses += 1;
            if (earlierCloses === 1)
              throw new Error("controlled close failure");
            retryStarted.resolve();
            await releaseRetry.promise;
            await close();
          };
        }
        return file;
      },
    };
    const byteEntropy = new ByteEntropyService(files, resources);
    const fileStrings = new FileStringsService(files, resources);
    const service = name === "inspect_byte_entropy" ? byteEntropy : fileStrings;
    const server = new EvidenceMcpServer(
      { name: "windowed-cleanup", version: "1" },
      {},
      undefined,
      createToolResultDelivery(undefined),
    );
    registerServiceTools(
      server,
      { byteEntropy, fileStrings },
      { logger: silentLogger },
    );
    const client = await linkFixtureClient(server, {
      name: "windowed-cleanup-client",
      version: "1",
    });
    onTestFinished(async () => {
      releaseRetry.resolve();
      await resources.close();
      await client.close();
      await server.close();
    });
    const first = await client.callTool({ name, arguments: { path: earlier } });
    expect(parseMcpToolError(first).error.code).toBe("cleanup_incomplete");
    expect(resources.cleanupResources).toEqual([earlier]);

    const live = client.callTool({ name, arguments: { path: next } });
    try {
      await retryStarted.promise;
      const reached = createDeferred<AbortSignal>();
      const finished =
        createDeferred<Awaited<ReturnType<ByteEntropyService["inspect"]>>>();
      const inspect = service.inspect.bind(service);
      const observed = vi.spyOn(service, "inspect");
      observed.mockImplementationOnce(async (input, options) => {
        const result = inspect(input, options);
        if (options?.signal === undefined)
          throw new Error("Expected an MCP request signal");
        reached.resolve(options.signal);
        const settled = await result;
        finished.resolve(settled);
        return settled;
      });
      onTestFinished(() => void observed.mockRestore());
      const controller = new AbortController();
      const cancelled = client
        .callTool(
          { name, arguments: { path: next } },
          { signal: controller.signal },
        )
        .then(
          () => "fulfilled",
          () => "rejected",
        );
      const signal = await reached.promise;
      const notified = createDeferred<void>();
      signal.addEventListener("abort", () => notified.resolve(), {
        once: true,
      });
      controller.abort();
      await notified.promise;
      expect(await cancelled).toBe("rejected");
      expect(
        await Promise.race([
          finished.promise,
          setImmediate("still waiting for retained cleanup"),
        ]),
      ).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisCancelledError", operation: name },
      });
      expect(opened).toEqual([earlier]);
      expect(earlierCloses).toBe(2);
      expect(resources.cleanupResources).toEqual([earlier]);
    } finally {
      releaseRetry.resolve();
      const response = await live;
      expect(response.isError).not.toBe(true);
      expect(parseEvidence(response.structuredContent).operation).toBe(name);
    }
    expect(opened).toEqual([earlier, next]);
    expect(earlierCloses).toBe(2);
    expect(resources.cleanupResources).toEqual([]);
  },
);

it("records inline layout with compact schemas and canonical path checks", async () => {
  const value = binaryLayoutFixture();
  let providerClosed = false;
  let providerCalls = 0;
  const service = new BinaryLayoutService({
    ...inspectionTestProvider(BINARY_LAYOUT_TEST_PROVIDER, () => {
      providerCalls++;
      return Promise.resolve(ok(value));
    }),
    close: async () => {
      providerClosed = true;
    },
  });
  const session = createTestBinarySession(() => {
    throw new Error("deep provider must not start");
  });
  const server = createServer(
    { kind: "session", session },
    { binaryLayout: service },
  );
  const client = await linkFixtureClient(server, {
    name: "binary-layout-contract",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    expect(providerClosed).toBe(true);
    await session.close();
  });
  const schemas = await advertisedMcpToolSchemas(
    client,
    "inspect_binary_layout",
  );
  const { ajv, inputSchema } = schemas;
  expect(ajv.validate(inputSchema, { path: value.artifact.path })).toBe(true);
  expect(
    ajv.validate(inputSchema, {
      path: value.artifact.path,
      approval: true,
    }),
  ).toBe(false);
  const response = await client.callTool(
    { name: "inspect_binary_layout", arguments: { path: value.artifact.path } },
    { toolDefinition: schemas.toolDefinition },
  );
  const evidence = assertRecordedMcpEvidence(
    response,
    toolContract("inspect_binary_layout"),
    session,
    value,
    "observed",
  );
  const viewed = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: {
        kind: "retained-evidence",
        evidence_id: evidence.evidence_id,
      },
      view: { kind: "summary" },
    },
  });
  expect(viewed.isError).not.toBe(true);
  expect(
    toolContract("inspect_analysis_view").outputSchema.parse(
      viewed.structuredContent,
    ).normalized_result,
  ).toMatchObject({
    kind: "summary",
    parent_evidence_id: evidence.evidence_id,
    summary: { format: "elf", bytes: value.artifact.bytes },
  });
  const relative = await client.callTool({
    name: "inspect_binary_layout",
    arguments: { path: "relative.elf" },
  });
  expect(parseMcpToolError(relative).error.code).toBe("invalid_request");
  expect(providerCalls).toBe(1);
});

it("profiles real bytes with exact offsets, valid advertised schemas and read-only effects", async () => {
  const root = await createTestTempDirectory("rea-entropy-mcp-");
  const path = join(root, "firmware.bin");
  await writeFile(
    path,
    Buffer.concat([
      Buffer.alloc(4096),
      Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256)),
      Buffer.from("ordinary text ".repeat(400)),
    ]),
  );
  const session = createTestBinarySession(() => {
    throw new Error("No provider needed");
  });
  const server = createServer({ kind: "session", session });
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    server,
    { name: "entropy-contract", version: "1" },
    resources,
  );
  for (const [options, field, reason] of [
    [{ detail: "summary", surprise: true }, "surprise", "unknown_argument"],
    [{ block_size: 257 }, "block_size", "invalid_value"],
  ] as const) {
    const rejected = await client.callTool({
      name: "inspect_byte_entropy",
      arguments: { path, ...options },
    });
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: [field], reason }] },
    });
  }
  const { ajv, inputSchema, toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_byte_entropy",
  );
  expect(ajv.validate(inputSchema, { path, surprise: true })).toBe(false);
  const response = await client.callTool(
    { name: "inspect_byte_entropy", arguments: { path } },
    { toolDefinition },
  );
  expect(response.isError).not.toBe(true);
  const evidence = parseEvidence(response.structuredContent);
  const report = byteEntropySchema.parse(evidence.normalized_result);
  expect(report.runs).toEqual([
    { offset: 0, length: 4096, classification: "low" },
    { offset: 4096, length: 4096, classification: "high" },
  ]);
  expect(
    report.blocks.map(({ offset, length }) => ({ offset, length })),
  ).toEqual([
    { offset: 0, length: 4096 },
    { offset: 4096, length: 4096 },
    { offset: 8192, length: 4096 },
    { offset: 12288, length: 1504 },
  ]);
  expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  expect(toolContract("inspect_byte_entropy").effects).toMatchObject({
    launchesProcess: false,
    writesFilesystem: false,
    accessesNetwork: false,
    mutatesTarget: false,
  });
  expect(
    (
      await client.callTool({
        name: "inspect_byte_entropy",
        arguments: { path, offset: 999999 },
      })
    ).isError,
  ).toBe(true);
});

it("records a portable export inventory through MCP without a binary target", async () => {
  const root = await createTestTempDirectory("rea-native-exports-mcp-");
  const path = join(root, "libfixture.so");
  const bytes = elfExportImage({
    symbols: [
      { name: "exported_fn" },
      { name: "hidden_fn", visibility: 2 },
      { name: "versioned_fn", version: 2 },
    ],
    versionDefinitions: ["libfixture.so", "libcafÃ©.so"],
  });
  await writeFile(path, bytes);
  const session = createTestBinarySession(() => {
    throw new Error("deep provider must not start");
  });
  const server = createServer({ kind: "session", session });
  const resources: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    for (const resource of resources) await resource.close();
    await session.close();
  });
  const client = await connectFixtureClient(
    server,
    { name: "native-exports-contract", version: "1" },
    resources,
  );
  const schemas = await advertisedMcpToolSchemas(
    client,
    "inspect_native_exports",
  );
  expect(schemas.ajv.validate(schemas.inputSchema, { path })).toBe(true);
  const response = await client.callTool(
    { name: "inspect_native_exports", arguments: { path } },
    { toolDefinition: schemas.toolDefinition },
  );
  expect(
    parseEvidence(response.structuredContent).normalized_result,
  ).toMatchObject({
    format: "elf",
    exports: [
      { name: "exported_fn", version: null },
      {
        name: "versioned_fn",
        version: {
          name: "libcafé.so",
          name_bytes_base64: "bGliY2Fmw6kuc28=",
          name_utf8_decodable: true,
        },
      },
    ],
  });
  assertRecordedMcpEvidence(
    response,
    toolContract("inspect_native_exports"),
    session,
    parseNativeExports(bytes, {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    }),
    "observed",
  );
  const relative = await client.callTool({
    name: "inspect_native_exports",
    arguments: { path: "relative.so" },
  });
  expect(parseMcpToolError(relative).error).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["path"], reason: "invalid_format" }] },
  });
});

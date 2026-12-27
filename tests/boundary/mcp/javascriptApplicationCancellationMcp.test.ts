import { createPackage } from "@electron/asar";
import type { Client } from "@modelcontextprotocol/client";
import {
  isCallToolResult,
  isJSONRPCResultResponse,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { access, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { defaultTreeAdapter } from "parse5";
import pino from "pino";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import * as canonicalInventory from "../../../src/artifacts/inventory/scanCanonical.js";
import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import * as applicationEvidence from "../../../src/application/javascript/JavaScriptApplicationEvidence.js";
import { JavaScriptJsonDocuments } from "../../../src/application/javascript/JavaScriptJsonDocuments.js";
import {
  ArtifactResourceScope,
  DirectoryArtifactReader,
} from "../../../src/resources/index.js";
import { JavaScriptAnalysisWorker } from "../../../src/javascript/analysis/JavaScriptAnalysisWorker.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import * as applicationAnalysis from "../../../src/domain/javascript/javascriptApplicationAnalysis.js";
import * as sourceMapPaths from "../../../src/domain/javascript/javascriptSourceMapPaths.js";
import * as jsonSerialization from "../../../src/domain/jsonSerialization.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createDeferred } from "../../fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
  retainedEvidenceDetailsSchema,
} from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import {
  observeToolCall,
  type HeldToolCallMessage,
} from "../../support/mcpToolCallObserver.js";

const TOOL = "analyze_javascript_application";
const TERMINAL_PROGRESS = `${TOOL}: Application graph and Electron boundaries reconstructed`;

const SERVER_SIDE: Promise<never> = new Promise<never>(() => undefined);

const analysisCall = (
  root: string,
  format: "directory" | "asar" = "directory",
) => ({
  name: TOOL,
  arguments: { input_path: root, format },
});

const writeFunctions = (path: string, count: number, prefix: string) =>
  writeFile(
    path,
    Array.from(
      { length: count },
      (_, index) =>
        `function ${prefix}_${String(index)}(value) { const next = JSON.stringify(value); return next + 'item-${String(index)}'; }`,
    ).join("\n"),
  );

const oneFileApplication = async () => {
  const root = await createTestTempDirectory("rea-js-mcp-cancel-");
  await writeFile(join(root, "main.js"), "export const observed = 1;\n");
  return root;
};

const completionSchema = z.object({
  tool: z.string(),
  status: z.string(),
  msg: z.string(),
});

const fixture = async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const roots: string[] = [];
  const create = PrivateRuntimeRoot.create.bind(PrivateRuntimeRoot);
  vi.spyOn(PrivateRuntimeRoot, "create").mockImplementation(async (...args) => {
    const root = await create(...args);
    if (basename(root.path).startsWith("rea-javascript-analysis-"))
      roots.push(root.path);
    return root;
  });
  const deliveries: CallToolResult[] = [];
  const delivery = createDeferred<CallToolResult>();
  const deliver = ToolResultDelivery.prototype.toPartialErrorToolResult;
  vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  ).mockImplementation(async function (this: ToolResultDelivery, ...args) {
    const result = await deliver.apply(this, args);
    deliveries.push(result);
    delivery.resolve(result);
    return result;
  });
  const statuses: string[] = [];
  const completed = createDeferred<string>();
  const logger = pino(
    { level: "info" },
    {
      write(line) {
        const entry = completionSchema.safeParse(JSON.parse(line));
        if (
          entry.success &&
          entry.data.tool === TOOL &&
          entry.data.msg === "MCP tool execution completed"
        ) {
          statuses.push(entry.data.status);
          completed.resolve(entry.data.status);
        }
      },
    },
  );
  const harness = await createApplicationMcpHarness({
    serverOptions: { logger },
  });
  return {
    ...harness,
    roots,
    deliveries,
    statuses,
    delivered: () =>
      awaitAcknowledgement(
        delivery.promise,
        SERVER_SIDE,
        "cancelled delivery",
      ).then(() => delivery.promise),
    completion: () =>
      awaitAcknowledgement(
        completed.promise,
        SERVER_SIDE,
        "completion log",
      ).then(() => completed.promise),
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

const removed = async (paths: readonly string[]) => {
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths)
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
};

const partialStatisticsSchema = z.object({
  statistics: z.object({
    relevant_files: z.number(),
    parsed_javascript_files: z.number(),
    parse_failures: z.number(),
  }),
});

const partialStatistics = (test: Fixture, result: CallToolResult) => {
  const error = parseCancelledMcpDelivery(result);
  const reference = retainedEvidenceDetailsSchema.parse(
    error.details,
  ).partial_observation;
  const evidence = test.session.evidenceById(reference.evidence_id);
  expect(evidence?.operation).toBe(TOOL);
  return {
    error,
    evidenceId: reference.evidence_id,
    statistics: partialStatisticsSchema.parse(evidence?.normalized_result)
      .statistics,
  };
};

const startCall = (
  client: Client,
  root: string,
  signal: AbortSignal,
  format?: "asar",
): Promise<unknown> =>
  client
    .callTool(analysisCall(root, format), {
      signal,
      onprogress: () => undefined,
    })
    .then(
      (reply) => reply,
      (cause: unknown) => cause,
    );

const retainedEvidenceIds = z
  .object({
    result: z.object({
      kind: z.literal("evidence-bundle-summary"),
      records: z.array(z.object({ evidence_id: z.string() })),
    }),
  })
  .transform(({ result }) =>
    result.records.map((record) => record.evidence_id),
  );

const expectRetainedAndServing = async (test: Fixture, evidenceId: string) => {
  await expect(test.client.ping()).resolves.toEqual({});
  const bundle = await test.client.callTool({
    name: "get_evidence_bundle",
    arguments: { detail: "summary" },
  });
  expect(bundle.isError, JSON.stringify(bundle.content)).not.toBe(true);
  expect(retainedEvidenceIds.parse(bundle.structuredContent)).toEqual([
    evidenceId,
  ]);
  const next = await oneFileApplication();
  const reply = await test.client.callTool(analysisCall(next));
  expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
  expect(parseEvidence(reply.structuredContent).operation).toBe(TOOL);
};

const teardown = async (
  controller: AbortController,
  observed: ReturnType<typeof observeToolCall>,
  call: Promise<unknown>,
) => {
  controller.abort();
  observed.release();
  await call;
  observed.restore();
};

const cancelHeld = async (held: {
  readonly test: Fixture;
  readonly controller: AbortController;
  readonly observed: ReturnType<typeof observeToolCall>;
  readonly call: Promise<unknown>;
  readonly reason: Error;
  readonly boundary: string;
}) => {
  const { test, controller, observed, call, reason, boundary } = held;
  await observed.reached(call, boundary);
  controller.abort(reason);
  await observed.cancelled(SERVER_SIDE, `${boundary} cancellation delivery`);
  await test.client.ping();
  expect(await call).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining(reason.message),
  });
  observed.release();
};

const cancelOneFileAt = async (
  held: HeldToolCallMessage,
  reason: Error,
  boundary: string,
) => {
  const test = await fixture();
  const observed = observeToolCall(TOOL, held);
  const controller = new AbortController();
  const call = startCall(
    test.client,
    await oneFileApplication(),
    controller.signal,
  );
  try {
    await cancelHeld({ test, controller, observed, call, reason, boundary });
    expect(await test.completion()).toBe("error");
    const partial = partialStatistics(test, await test.delivered());
    await observed.settled(SERVER_SIDE, "cancelled call settlement");
    expect(observed.replies).toEqual([]);
    return { test, progress: [...observed.progress], ...partial };
  } finally {
    await teardown(controller, observed, call);
  }
};

it("cancels one large source at its first worker boundary through the SDK and serves the next call", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-js-mcp-cancel-large-");
  await writeFunctions(join(root, "main.js"), 1200, "selected");
  const observed = observeToolCall(TOOL, {
    kind: "progress",
    matches: (message) => message.startsWith("javascript_worker_"),
  });
  const controller = new AbortController();
  const call = startCall(test.client, root, controller.signal);
  try {
    await cancelHeld({
      test,
      controller,
      observed,
      call,
      reason: new Error("cancel at the first worker boundary"),
      boundary: "first worker boundary",
    });
    expect(await test.completion()).toBe("error");
    const result = await test.delivered();
    const { error, evidenceId, statistics } = partialStatistics(test, result);
    expect(error).toMatchObject({
      category: "cancelled",
      retryable: true,
      details: { operation: TOOL, cleanup: "complete" },
    });
    const parsed = statistics.parsed_javascript_files;
    expect([0, 1]).toContain(parsed);
    expect(statistics).toMatchObject({ relevant_files: 1, parse_failures: 0 });
    const evidence = test.session.evidenceById(evidenceId);
    expect(evidence?.normalized_result).toMatchObject({
      route_inventory: {
        sources: [
          {
            path: "main.js",
            status: parsed === 1 ? "complete" : "unavailable",
          },
        ],
      },
    });
    await observed.settled(SERVER_SIDE, "cancelled call settlement");
    expect(observed.replies).toEqual([]);
    expect(observed.progress.at(-1)).toBe(
      "javascript_worker_parse: JavaScript worker parse: main.js",
    );
    expect(test.roots).toHaveLength(1);
    await removed(test.roots);
    await expectRetainedAndServing(test, evidenceId);
  } finally {
    await teardown(controller, observed, call);
  }
});

it("stops indexing inventoried sources before reopening the directory traversal", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-js-mcp-cancel-index-");
  const files = 320;
  for (let start = 0; start < files; start += 32)
    await Promise.all(
      Array.from({ length: 32 }, (_, offset) => {
        const index = start + offset;
        return writeFile(
          join(root, `source-${String(index)}.js`),
          `exports.answer = ${String(index)};`,
        );
      }),
    );
  const controller = new AbortController();
  const reason = new Error("cancel during inventoried source indexing");
  const observed = observeToolCall(TOOL, { kind: "none" });
  let classifications = 0;
  const entries = vi.spyOn(DirectoryArtifactReader.prototype, "entries");
  const scan = canonicalInventory.scanCanonicalArtifactInventoryInScope;
  vi.spyOn(
    canonicalInventory,
    "scanCanonicalArtifactInventoryInScope",
  ).mockImplementationOnce(async (...args) => {
    const snapshot = await scan(...args);
    return {
      ...snapshot,
      occurrences: snapshot.occurrences.map((occurrence) => ({
        ...occurrence,
        get artifact_format() {
          if (occurrence.entry_kind === "file" && ++classifications === 1)
            setImmediate(() => controller.abort(reason));
          return occurrence.artifact_format;
        },
      })),
    };
  });
  const call = startCall(test.client, root, controller.signal);
  try {
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect(await test.completion()).toBe("error");
    await observed.settled(SERVER_SIDE, "cancelled inventory index settlement");
    expect(classifications).toBeGreaterThan(0);
    expect(classifications).toBeLessThan(files);
    expect(entries).toHaveBeenCalledTimes(1);
    expect(test.roots).toEqual([]);
    expect(observed.replies).toEqual([]);
    await expect(test.client.ping()).resolves.toEqual({});
  } finally {
    await teardown(controller, observed, call);
  }
});

it("stops source-map declaration projection on cancellation", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  const mapPath = "z-active.js.map";
  const sources = Array.from(
    { length: 1_024 },
    (_, index) => `source-${String(index)}.ts`,
  );
  await writeFile(
    join(root, mapPath),
    JSON.stringify({ version: 3, names: [], sources, mappings: "" }),
  );
  const controller = new AbortController();
  const reason = new Error("cancel during source-map declaration projection");
  const observed = observeToolCall(TOOL, { kind: "none" });
  const release = vi.spyOn(ArtifactResourceScope.prototype, "release");
  let resolutions = 0;
  let elapsed = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
  const resolve = sourceMapPaths.resolveJavaScriptSourceMapReference;
  vi.spyOn(
    sourceMapPaths,
    "resolveJavaScriptSourceMapReference",
  ).mockImplementation((...args) => {
    if (args[2] === mapPath && ++resolutions === 1) {
      setImmediate(() => controller.abort(reason));
      elapsed = 16;
    }
    return resolve(...args);
  });
  const call = startCall(test.client, root, controller.signal);
  try {
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect(await test.completion()).toBe("error");
    await observed.settled(
      SERVER_SIDE,
      "cancelled source-map projection settlement",
    );
    expect(resolutions).toBe(1);
    const { evidenceId, statistics } = partialStatistics(
      test,
      await test.delivered(),
    );
    expect(statistics.parsed_javascript_files).toBe(1);
    expect(observed.replies).toEqual([]);
    expect(test.roots).toHaveLength(1);
    const analyzerRelease = release.mock.calls.findIndex(
      ([owner]) => owner.kind === "javascript-source-analysis",
    );
    expect(release.mock.settledResults[analyzerRelease]).toEqual({
      type: "fulfilled",
      value: { kind: "released" },
    });
    await expectRetainedAndServing(test, evidenceId);
    await test.close();
    await removed(test.roots);
  } finally {
    await teardown(controller, observed, call);
  }
});

it("reports cancellation during ASAR reader close before classifying an empty source set", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-js-mcp-cancel-close-");
  const source = join(root, "source");
  const archive = join(root, "notes.asar");
  await mkdir(source);
  await writeFile(join(source, "notes.txt"), "No application sources.");
  await createPackage(source, archive);

  const observed = observeToolCall(TOOL, { kind: "none" });
  const closing = phaseGate();
  const close = AsarArtifactReader.prototype.close;
  let closes = 0;
  const intercepted = vi
    .spyOn(AsarArtifactReader.prototype, "close")
    .mockImplementation(async function (this: AsarArtifactReader) {
      if (
        observed.progress.some((message) =>
          message.startsWith("read_javascript_artifacts:"),
        )
      ) {
        closes += 1;
        await closing.hold();
      }
      await close.call(this);
    });
  const controller = new AbortController();
  const reason = new Error("cancel while releasing the source reader");
  const call = startCall(test.client, archive, controller.signal, "asar");
  try {
    await closing.reached(call, "source reader close");
    controller.abort(reason);
    await observed.cancelled(
      SERVER_SIDE,
      "source reader close cancellation delivery",
    );
    closing.release();
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(SERVER_SIDE, "source reader close settlement");
    parseCancelledMcpDelivery(await test.delivered());
    expect(closes).toBe(1);
    expect(test.roots).toEqual([]);
    expect(observed.replies).toEqual([]);
    await expect(test.client.ping()).resolves.toEqual({});
  } finally {
    closing.release();
    await teardown(controller, observed, call);
    intercepted.mockRestore();
  }

  const control = await test.client.callTool(analysisCall(archive, "asar"));
  expect(parseMcpToolError(control).error.code).toBe("unsupported_target");
});

it("stops scanning preload package scopes before acquiring a source worker", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-js-mcp-cancel-preloads-");
  const packages = 24;
  await Promise.all(
    Array.from({ length: packages }, async (_, index) => {
      const directory = join(root, `package-${String(index)}`);
      await mkdir(directory);
      await Promise.all([
        writeFile(join(directory, "package.json"), '{"type":"commonjs"}'),
        writeFile(join(directory, "index.js"), "exports.answer = 42;"),
      ]);
    }),
  );
  const controller = new AbortController();
  const reason = new Error("cancel during preload package scope scan");
  const observed = observeToolCall(TOOL, { kind: "none" });
  let reads = 0;
  let elapsed = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
  const read = JavaScriptJsonDocuments.prototype.read;
  vi.spyOn(JavaScriptJsonDocuments.prototype, "read").mockImplementation(
    function (this: JavaScriptJsonDocuments, file) {
      if (file.kind === "package-json" && ++reads === 1) {
        setImmediate(() => controller.abort(reason));
        elapsed = 16;
      }
      return read.call(this, file);
    },
  );
  const call = startCall(test.client, root, controller.signal);
  try {
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect(await test.completion()).toBe("error");
    await observed.settled(SERVER_SIDE, "cancelled preload scan settlement");
    expect(reads).toBe(1);
    expect(test.roots).toEqual([]);
    expect(observed.replies).toEqual([]);
    await expect(test.client.ping()).resolves.toEqual({});
  } finally {
    await teardown(controller, observed, call);
  }
});

it("cancels after preload analyzer cleanup without acquiring the main analyzer", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  const closing = phaseGate();
  const release = ArtifactResourceScope.prototype.release;
  const releases: Array<{ resource: string; outcome: string }> = [];
  vi.spyOn(ArtifactResourceScope.prototype, "release").mockImplementation(
    async function (this: ArtifactResourceScope, owner) {
      if (owner.kind !== "javascript-source-analysis")
        return release.call(this, owner);
      if (releases.length === 0) await closing.hold();
      const outcome = await release.call(this, owner);
      releases.push({ resource: owner.resource, outcome: outcome.kind });
      return outcome;
    },
  );
  const observed = observeToolCall(TOOL, { kind: "none" });
  const controller = new AbortController();
  const reason = new Error("cancel during preload analyzer cleanup");
  const call = startCall(test.client, root, controller.signal);
  try {
    await closing.reached(call, "preload analyzer cleanup");
    controller.abort(reason);
    await observed.cancelled(
      SERVER_SIDE,
      "preload cleanup cancellation delivery",
    );
    closing.release();
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(SERVER_SIDE, "preload cleanup settlement");
    parseCancelledMcpDelivery(await test.delivered());
    expect(releases).toEqual([
      { resource: "JavaScript preload discovery", outcome: "released" },
    ]);
    expect(observed.replies).toEqual([]);
    await expect(test.client.ping()).resolves.toEqual({});
  } finally {
    closing.release();
    await teardown(controller, observed, call);
  }

  const control = await test.client.callTool(analysisCall(root));
  expect(parseEvidence(control.structuredContent).operation).toBe(TOOL);
  expect(releases.slice(1)).toEqual([
    { resource: "JavaScript preload discovery", outcome: "released" },
    {
      resource: expect.stringMatching(/^JavaScript source analyzer for /u),
      outcome: "released",
    },
  ]);
});

it("cancels between files of a multi-file application, keeping the parsed files", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-js-mcp-cancel-files-");
  const files = 40;
  const cancelledFile = 12;
  await mkdir(join(root, "src"));
  await Promise.all(
    Array.from({ length: files }, (_, index) =>
      writeFunctions(
        join(root, "src", `module_${String(index).padStart(2, "0")}.js`),
        30,
        `fn${String(index)}`,
      ),
    ),
  );
  const reached = phaseGate();
  let started = 0;
  const analyze = JavaScriptAnalysisWorker.prototype.analyze;
  vi.spyOn(JavaScriptAnalysisWorker.prototype, "analyze").mockImplementation(
    async function (this: JavaScriptAnalysisWorker, ...args) {
      const counted = args[5] === undefined || args[5] === "analysis";
      if (counted && ++started === cancelledFile) await reached.hold();
      return analyze.apply(this, args);
    },
  );
  const observed = observeToolCall(TOOL, { kind: "none" });
  const controller = new AbortController();
  const call = startCall(test.client, root, controller.signal);
  const reason = new Error("cancel between files");
  try {
    await reached.reached(call, "file worker call");
    controller.abort(reason);
    await observed.cancelled(SERVER_SIDE, "between-file cancellation delivery");
    await test.client.ping();
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    reached.release();
    expect(await test.completion()).toBe("error");
    const result = await test.delivered();
    const { evidenceId, statistics } = partialStatistics(test, result);
    expect(statistics.relevant_files).toBe(files);
    expect(started).toBe(cancelledFile);
    expect(statistics.parsed_javascript_files).toBe(cancelledFile - 1);
    await observed.settled(SERVER_SIDE, "cancelled call settlement");
    expect(observed.replies).toEqual([]);
    await removed(test.roots);
    await expectRetainedAndServing(test, evidenceId);
  } finally {
    reached.release();
    await teardown(controller, observed, call);
  }
});

it.each(["parsing", "traversal"] as const)(
  "interrupts HTML %s before visiting the whole document",
  async (stage) => {
    const test = await fixture();
    const root = await createTestTempDirectory("rea-js-mcp-cancel-html-");
    const paragraphs = 4096;
    await Promise.all([
      writeFile(join(root, "00.js"), "export const retained = true;\n"),
      writeFile(
        join(root, "index.html"),
        "<p>item</p>".repeat(paragraphs) + '<script src="app.js"></script>',
      ),
    ]);
    const observed = observeToolCall(TOOL, { kind: "none" });
    const controller = new AbortController();
    const reason = new Error(`cancel during HTML ${stage}`);
    let processed = 0;
    const visitParagraph = () => {
      if (++processed !== 1) return;
      setImmediate(() => controller.abort(reason));
      const afterSliceDeadline = performance.now() + 100;
      vi.spyOn(performance, "now").mockReturnValueOnce(afterSliceDeadline);
    };
    if (stage === "parsing") {
      const createElement = defaultTreeAdapter.createElement;
      vi.spyOn(defaultTreeAdapter, "createElement").mockImplementation(
        (...args) => {
          if (args[0] === "p") visitParagraph();
          return createElement(...args);
        },
      );
    } else {
      const isElementNode = defaultTreeAdapter.isElementNode;
      vi.spyOn(defaultTreeAdapter, "isElementNode").mockImplementation(
        (node): node is ReturnType<typeof defaultTreeAdapter.createElement> => {
          const element = isElementNode(node);
          if (element && node.tagName === "p") visitParagraph();
          return element;
        },
      );
    }
    const call = startCall(test.client, root, controller.signal);
    try {
      expect(await call).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.cancelled(
        SERVER_SIDE,
        `HTML ${stage} cancellation delivery`,
      );
      expect(processed).toBeGreaterThan(0);
      expect(await test.completion()).toBe("error");
      const { evidenceId, statistics } = partialStatistics(
        test,
        await test.delivered(),
      );
      expect(statistics).toEqual({
        relevant_files: 2,
        parsed_javascript_files: 1,
        parse_failures: 0,
      });
      await observed.settled(
        SERVER_SIDE,
        `HTML ${stage} cancellation settlement`,
      );
      expect(processed).toBeLessThan(paragraphs);
      const evidence = test.session.evidenceById(evidenceId);
      const { graph } =
        applicationAnalysis.javascriptApplicationAnalysisResultSchema.parse(
          evidence?.normalized_result,
        );
      expect(
        graph.edges.map(({ properties }) => properties.script_path),
      ).not.toContain("app.js");
      expect(observed.replies).toEqual([]);
      await expectRetainedAndServing(test, evidenceId);
      await test.close();
      await removed(test.roots);
    } finally {
      await teardown(controller, observed, call);
    }
  },
);

it.each([
  "build_javascript_application_graph",
  "validate_javascript_application_result",
  "hash_javascript_application_evidence",
])(
  "cancels at %s after every source parsed, keeping them and delivering no completion",
  async (phase) => {
    const { test, progress, evidenceId, statistics } = await cancelOneFileAt(
      {
        kind: "progress",
        matches: (message) => message.startsWith(`${phase}:`),
      },
      new Error(`cancel at ${phase}`),
      phase,
    );
    expect(statistics).toEqual({
      relevant_files: 1,
      parsed_javascript_files: 1,
      parse_failures: 0,
    });
    expect(progress.at(-1)).toMatch(new RegExp(`^${phase}:`));
    expect(progress).not.toContain(TERMINAL_PROGRESS);
    await expectRetainedAndServing(test, evidenceId);
    await test.close();
    await removed(test.roots);
  },
);

it("stops cache admission on cancellation and retains the sealed application Evidence", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  const observed = observeToolCall(TOOL, { kind: "none" });
  const controller = new AbortController();
  const reason = new Error("cancel during sealed application cache admission");
  const seal = vi.spyOn(
    applicationEvidence,
    "createOwnedJavaScriptApplicationEvidenceCooperatively",
  );
  const admit =
    applicationAnalysis.admitSealedOwnedJavaScriptApplicationResultSteps;
  let candidate:
    | applicationAnalysis.JavaScriptApplicationAnalysisResult
    | undefined;
  let resumed = false;
  const registration = vi
    .spyOn(
      applicationAnalysis,
      "admitSealedOwnedJavaScriptApplicationResultSteps",
    )
    .mockImplementationOnce(function* (result) {
      candidate = result;
      setImmediate(() => controller.abort(reason));
      vi.spyOn(performance, "now").mockReturnValueOnce(performance.now() + 100);
      yield;
      resumed = true;
      return yield* admit(result);
    });
  const call = startCall(test.client, root, controller.signal);
  try {
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.cancelled(
      SERVER_SIDE,
      "cache admission cancellation delivery",
    );
    expect(await test.completion()).toBe("error");
    const { evidenceId, statistics } = partialStatistics(
      test,
      await test.delivered(),
    );
    await observed.settled(
      SERVER_SIDE,
      "cache admission cancellation settlement",
    );
    expect(resumed).toBe(false);
    expect(registration).toHaveBeenCalledTimes(1);
    expect(seal).toHaveBeenCalledTimes(1);
    expect(candidate).toBeDefined();
    expect(
      test.session.evidenceById(evidenceId)?.normalized_result,
    ).toStrictEqual(candidate);
    expect(statistics.parsed_javascript_files).toBe(1);
    expect(observed.replies).toEqual([]);
    await expectRetainedAndServing(test, evidenceId);
    expect(registration).toHaveBeenCalledTimes(2);
  } finally {
    await teardown(controller, observed, call);
  }
});

it("keeps finished Evidence without preparing a success after cancellation reaches delivery", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  const observed = observeToolCall(TOOL, { kind: "none" });
  const controller = new AbortController();
  const reason = new Error("cancel before Evidence reply encoding");
  const prepared: CallToolResult[] = [];
  const deliver = ToolResultDelivery.prototype.toEvidenceToolResult;
  vi.spyOn(
    ToolResultDelivery.prototype,
    "toEvidenceToolResult",
  ).mockImplementationOnce(async function (this: ToolResultDelivery, ...args) {
    controller.abort(reason);
    const result = await deliver.apply(this, args);
    prepared.push(result);
    return result;
  });
  const call = startCall(test.client, root, controller.signal);
  try {
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.cancelled(SERVER_SIDE, "cancellation before reply encoding");
    await observed.settled(SERVER_SIDE, "cancelled Evidence delivery");
    expect(prepared).toHaveLength(1);
    const [result] = prepared;
    if (result === undefined) throw new Error("Expected an Evidence result");
    parseCancelledMcpDelivery(result);
    expect(observed.replies).toEqual([]);
    expect(test.statuses).toEqual(["ok"]);
    const records = test.session.exportEvidenceBundle().records;
    expect(records.map((record) => record.operation)).toEqual([TOOL]);
    const [record] = records;
    if (record === undefined) throw new Error("Expected retained Evidence");
    await expectRetainedAndServing(test, record.evidence_id);
    await test.close();
    await removed(test.roots);
  } finally {
    await teardown(controller, observed, call);
  }
});

it("stops encoding the successful application reply and keeps its retained Evidence", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  await writeFunctions(join(root, "main.js"), 90, "selected");
  const controller = new AbortController();
  const reason = new Error("cancel while encoding the application reply");
  const observed = observeToolCall(TOOL, { kind: "none" });
  const started = vi.fn();
  const finished = vi.fn();
  const deliver = ToolResultDelivery.prototype.toEvidenceToolResult;
  const jsonParts = jsonSerialization.jsonParts;
  vi.spyOn(
    ToolResultDelivery.prototype,
    "toEvidenceToolResult",
  ).mockImplementationOnce(async function (this: ToolResultDelivery, ...args) {
    const [evidence] = args;
    const encoding = vi
      .spyOn(jsonSerialization, "jsonParts")
      .mockImplementation(function* (value, pretty) {
        if (value !== evidence) return yield* jsonParts(value, pretty);
        started(evidence.evidence_id);
        setImmediate(() => controller.abort(reason));
        yield* jsonParts(value, pretty);
        finished();
      });
    try {
      return await deliver.apply(this, args);
    } finally {
      encoding.mockRestore();
    }
  });
  const call = startCall(test.client, root, controller.signal);
  try {
    const outcome = await call;
    expect(outcome instanceof Error && outcome).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.cancelled(SERVER_SIDE, "cancellation during reply encoding");
    await observed.settled(SERVER_SIDE, "cancelled application reply");
    const records = test.session.exportEvidenceBundle().records;
    expect(records.map((record) => record.operation)).toEqual([TOOL]);
    const [record] = records;
    if (record === undefined) throw new Error("Expected retained Evidence");
    expect(started.mock.calls).toEqual([[record.evidence_id]]);
    expect(finished).not.toHaveBeenCalled();
    expect(observed.replies).toEqual([]);
    expect(test.statuses).toEqual(["ok"]);
    await expect(test.client.ping()).resolves.toEqual({});
    const reply = await test.client.callTool(analysisCall(root));
    expect(reply.isError).not.toBe(true);
    expect(parseEvidence(reply.structuredContent).evidence_id).toBe(
      record.evidence_id,
    );
    await test.close();
    await removed(test.roots);
  } finally {
    await teardown(controller, observed, call);
  }
});

it("publishes a completed success whose reply was already being written when cancellation arrived", async () => {
  const test = await fixture();
  const root = await oneFileApplication();
  const observed = observeToolCall(TOOL, { kind: "reply" });
  const controller = new AbortController();
  const reason = new Error("cancel while the success reply is held");
  const call = startCall(test.client, root, controller.signal);
  try {
    await observed.reached(call, "success reply");
    expect(test.statuses).toEqual(["ok"]);
    const retained = test.session.exportEvidenceBundle().records;
    expect(retained.map((record) => record.operation)).toEqual([TOOL]);
    controller.abort(reason);
    await observed.cancelled(SERVER_SIDE, "late cancellation delivery");
    await test.client.ping();
    expect(await call).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect(observed.replies).toEqual([]);
    observed.release();
    await observed.replySent(SERVER_SIDE, "success reply write");
    const [frame] = observed.replies;
    if (frame === undefined || !isJSONRPCResultResponse(frame))
      throw new Error("Expected the success reply frame");
    expect(isCallToolResult(frame.result)).toBe(true);
    expect(frame.result["isError"]).not.toBe(true);
    const evidence = parseEvidence(frame.result["structuredContent"]);
    expect(evidence.operation).toBe(TOOL);
    expect(retained.map((record) => record.evidence_id)).toEqual([
      evidence.evidence_id,
    ]);
    expect(test.deliveries).toEqual([]);
    expect(test.statuses).toEqual(["ok"]);
    await expect(test.client.ping()).resolves.toEqual({});
    const bundle = await test.client.callTool({
      name: "get_evidence_bundle",
      arguments: { detail: "summary" },
    });
    expect(retainedEvidenceIds.parse(bundle.structuredContent)).toEqual([
      evidence.evidence_id,
    ]);
  } finally {
    await teardown(controller, observed, call);
  }
});

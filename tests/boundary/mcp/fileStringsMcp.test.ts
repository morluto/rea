import { createHash } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createDeferred } from "../../fixtures/deferred.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { analysisParameterLimitSchema } from "../../../src/domain/analysisSettingDefinitions.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  createEvidence,
  evidenceSubjectInput,
  parseEvidence,
} from "../../../src/domain/evidence.js";
import { FileStringsService } from "../../../src/application/binaryDiagnostics/FileStringsService.js";
import * as evidenceInputResolver from "../../../src/application/EvidenceInputResolver.js";
import * as byteBoundedViewRows from "../../../src/domain/analysisView/byteBoundedViewRows.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import {
  fileStringsSchema,
  MAX_FILE_STRINGS,
} from "../../../src/domain/native/fileStrings.js";
import { createServer } from "../../../src/server/createServer.js";
import { fixtureClient } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const connect = async (agentBudgetBytes?: number) => {
  const session = createTestBinarySession(() => {
    throw new Error("No provider needed");
  });
  const server = createServer(
    { kind: "session", session },
    agentBudgetBytes === undefined
      ? undefined
      : {
          environment: {
            REA_AGENT_RESULT_BUDGET_BYTES: String(agentBudgetBytes),
          },
        },
  );
  const client = await fixtureClient(server, session);
  return { client, session };
};

const entryName = (index: number): string =>
  `entry_${String(index).padStart(5, "0")}`;

const writeFixtureStrings = async (count: number) => {
  const root = await createTestTempDirectory("rea-cold-file-strings-view-");
  const path = join(root, "table.bin");
  await writeFile(
    path,
    Array.from({ length: count }, (_, index) => `${entryName(index)}\0`).join(
      "",
    ),
  );
  return path;
};

const inspectFixtureStrings = async (count: number) => {
  const path = await writeFixtureStrings(count);
  const inspected = await new FileStringsService().inspect({
    path,
    encodings: ["utf-8"],
  });
  if (!inspected.ok) throw inspected.error;
  return inspected.value;
};

const fileStringsSummary = (evidenceId: string) => ({
  name: "inspect_analysis_view",
  arguments: {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "summary" },
  },
});

it.each(["producer", "retained view", "agent budget"] as const)(
  "stops a file-strings summary requested through %s when the caller cancels",
  async (route) => {
    const count = 300;
    const path = await writeFixtureStrings(count);
    const agentBudgetBytes = 16 * 1024;
    const { client, session } = await connect(
      route === "agent budget" ? agentBudgetBytes : undefined,
    );
    const args = { path, encodings: ["utf-8"] };
    const complete =
      route === "retained view"
        ? await client.callTool({
            name: "inspect_file_strings",
            arguments: { ...args, detail: "complete" },
          })
        : undefined;
    const request =
      complete === undefined
        ? {
            name: "inspect_file_strings",
            arguments:
              route === "producer" ? { ...args, detail: "summary" } : args,
          }
        : fileStringsSummary(
            parseEvidence(complete.structuredContent).evidence_id,
          );
    const controller = new AbortController();
    const reason = new Error("stop validating the summary");
    const row = fileStringsSchema.shape.strings.element;
    const parse = row.safeParse.bind(row);
    const rows = vi.spyOn(row, "safeParse").mockImplementation((...args) => {
      if (rows.mock.calls.length === 1)
        setImmediate(() => controller.abort(reason));
      return parse(...args);
    });
    const observed = observeToolCall(request.name, { kind: "none" });
    try {
      const outcome = await client
        .callTool(request, { signal: controller.signal })
        .then(
          () => "replied",
          (cause: unknown) => {
            expect(cause).toMatchObject({
              code: "REQUEST_TIMEOUT",
              message: expect.stringContaining(reason.message),
            });
            return "cancelled";
          },
        );
      expect(outcome).toBe("cancelled");
      const waiting = new Promise<never>(() => undefined);
      await observed.cancelled(waiting, request.name);
      await observed.settled(waiting, request.name);
      expect(rows.mock.calls.length).toBeGreaterThan(0);
      expect(rows.mock.calls.length).toBeLessThan(count);
      expect(observed.replies).toEqual([]);
      const stored = session.evidenceInspectionRecords().records;
      expect(stored.map(({ operation }) => operation)).toEqual([
        "inspect_file_strings",
      ]);
      const parent = stored[0]!;
      expect(
        fileStringsSchema.parse(parent.normalized_result).strings,
      ).toHaveLength(count);
      await expect(client.ping()).resolves.toEqual({});

      if (route === "agent budget") {
        const retried = await client.callTool(request);
        expect(retried.isError).not.toBe(true);
        expect(retried.structuredContent).toMatchObject({
          summary: {
            normalized_result: {
              kind: "summary",
              parent_evidence_id: parent.evidence_id,
              summary: { string_count: count },
            },
          },
          delivery: {
            kind: "agent-budget-summary",
            budget_bytes: agentBudgetBytes,
            evidence_id: parent.evidence_id,
          },
        });
      }

      await unlink(path);
      const retried = await client.callTool(
        fileStringsSummary(parent.evidence_id),
      );
      expect(retried.isError).not.toBe(true);
      expect(
        parseEvidence(retried.structuredContent).normalized_result,
      ).toMatchObject({
        kind: "summary",
        parent_evidence_id: parent.evidence_id,
        summary: { string_count: count },
      });
    } finally {
      observed.restore();
      rows.mockRestore();
    }
  },
);

const fileStringsPage = (evidenceId: string, offset = 0) => ({
  name: "inspect_analysis_view",
  arguments: {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "file-strings", offset, limit: 1 },
  },
});

it("stops a cold retained file-strings read before selecting a cancelled page", async () => {
  const count = 8_193;
  const parent = await inspectFixtureStrings(count);
  const { client, session } = await connect();
  expect(session.recordEvidence(parent).ok).toBe(true);
  const controller = new AbortController();
  const reachedCancellation = createDeferred<void>();
  const originalResolve = evidenceInputResolver.resolveEvidenceInput;
  const resolve = vi
    .spyOn(evidenceInputResolver, "resolveEvidenceInput")
    .mockImplementationOnce((...args) => {
      const result = originalResolve(...args);
      if (result.ok && result.value.evidence_id === parent.evidence_id) {
        setImmediate(() => {
          controller.abort();
          reachedCancellation.resolve();
        });
      }
      return result;
    });
  const parsed = vi.spyOn(fileStringsSchema, "safeParse");
  const page = vi.spyOn(
    byteBoundedViewRows,
    "selectViewPageWithSingleRowFallback",
  );
  const observed = observeToolCall("inspect_analysis_view", { kind: "none" });
  try {
    const request = client.callTool(fileStringsPage(parent.evidence_id), {
      signal: controller.signal,
    });
    const outcome = await request.then(
      () => "fulfilled",
      () => "rejected",
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.results[0]?.value).toMatchObject({
      ok: true,
      value: { evidence_id: parent.evidence_id },
    });
    await reachedCancellation.promise;
    await observed.settled(
      new Promise<never>(() => undefined),
      "cancelled file-strings page",
    );
    expect(page).not.toHaveBeenCalled();
    expect(parsed).not.toHaveBeenCalled();
    expect(outcome).toBe("rejected");
    expect(observed.replies).toEqual([]);
    expect(
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id),
    ).toEqual([parent.evidence_id]);
  } finally {
    controller.abort();
    observed.restore();
    page.mockRestore();
    parsed.mockRestore();
    resolve.mockRestore();
  }

  await expect(client.ping()).resolves.toEqual({});
  for (const offset of [0, count - 1]) {
    const reply = await client.callTool(
      fileStringsPage(parent.evidence_id, offset),
    );
    expect(
      parseEvidence(reply.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      items: [{ offset: offset * 12, value: entryName(offset) }],
      coverage: {
        examined: 1,
        total: count,
        next_offset: offset === 0 ? 1 : null,
      },
    });
  }
});

it("keeps strict file-strings errors for report fields and rows outside the page", async () => {
  const parent = await inspectFixtureStrings(2);
  const { client, session } = await connect();
  const report = fileStringsSchema.parse(parent.normalized_result);
  const { strings, ...header } = report;
  expect(strings).toHaveLength(2);
  for (const [result, issuePath] of [
    [
      {
        ...report,
        strings: [strings[0]!, { ...strings[1]!, encoding: "invalid" }],
      },
      ["strings", 1, "encoding"],
    ],
    [{ ...report, extra: true }, ["extra"]],
    [header, ["strings"]],
  ] as const) {
    const malformed = createEvidence(
      evidenceSubjectInput(parent.subject),
      parent.provider,
      {
        operation: parent.operation,
        parameters: parent.parameters,
        result,
      },
    );
    expect(session.recordEvidence(malformed).ok).toBe(true);
    const response = await client.callTool(
      fileStringsPage(malformed.evidence_id),
    );
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["source", "normalized_result", ...issuePath],
          }),
        ]),
      },
    });
  }
});

it("lists strings of an unrecognized file with exact offsets and read-only effects", async () => {
  const root = await createTestTempDirectory("rea-file-strings-mcp-");
  const path = join(root, "unknown.dat");
  const bytes = Buffer.concat([
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    Buffer.from("Version 2.1", "latin1"),
    Buffer.from([0x00, 0xff]),
    Buffer.from("Ünïcödé", "utf8"),
    Buffer.from([0x00, 0x00]),
    Buffer.from("Resource", "utf16le"),
    Buffer.from([0x00, 0x00]),
  ]);
  await writeFile(path, bytes);
  const { client, session } = await connect();

  for (const [options, issuePath, reason] of [
    [{ surprise: true }, ["surprise"], "unknown_argument"],
    [{ min_length: 0 }, ["min_length"], "out_of_range"],
    [{ encodings: ["utf-32"] }, ["encodings", 0], "invalid_value"],
    [{ encodings: ["utf-8", "utf-8"] }, ["encodings"], undefined],
  ] as const) {
    const rejected = await client.callTool({
      name: "inspect_file_strings",
      arguments: { path, ...options },
    });
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          { path: issuePath, ...(reason === undefined ? {} : { reason }) },
        ],
      },
    });
  }
  const { ajv, inputSchema, toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "inspect_file_strings",
  );
  expect(ajv.validate(inputSchema, { path })).toBe(true);
  expect(ajv.validate(inputSchema, { path, surprise: true })).toBe(false);

  const response = await client.callTool(
    { name: "inspect_file_strings", arguments: { path } },
    { toolDefinition },
  );
  expect(response.isError).not.toBe(true);
  const evidence = parseEvidence(response.structuredContent);
  expect(evidence.operation).toBe("inspect_file_strings");
  const report = fileStringsSchema.parse(evidence.normalized_result);
  expect(report.artifact).toEqual({
    path,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(report.strings).toEqual([
    {
      offset: 4,
      byte_length: 11,
      encoding: "utf-8",
      length: 11,
      value: "Version 2.1",
    },
    {
      offset: 17,
      byte_length: 11,
      encoding: "utf-8",
      length: 7,
      value: "Ünïcödé",
    },
    {
      offset: 30,
      byte_length: 16,
      encoding: "utf-16le",
      length: 8,
      value: "Resource",
    },
  ]);
  expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  expect(toolContract("inspect_file_strings").effects).toMatchObject({
    launchesProcess: false,
    writesFilesystem: false,
    accessesNetwork: false,
    mutatesTarget: false,
  });

  const windowed = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, offset: 8, length: 5, encodings: ["utf-8"] },
  });
  expect(
    fileStringsSchema.parse(
      parseEvidence(windowed.structuredContent).normalized_result,
    ).strings,
  ).toEqual([
    {
      offset: 8,
      byte_length: 5,
      encoding: "utf-8",
      length: 5,
      value: "ion 2",
      window_edge: "both",
    },
  ]);
  const terminated = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, offset: 30, length: 17, encodings: ["utf-16le"] },
  });
  expect(
    fileStringsSchema.parse(
      parseEvidence(terminated.structuredContent).normalized_result,
    ).strings,
  ).toEqual([
    {
      offset: 30,
      byte_length: 16,
      encoding: "utf-16le",
      length: 8,
      value: "Resource",
      window_edge: "start",
    },
  ]);
  const beyond = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, offset: bytes.length + 1 },
  });
  expect(parseMcpToolError(beyond).error).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["offset"] }] },
  });
});

it("summarizes many strings and pages the retained list", async () => {
  const root = await createTestTempDirectory("rea-file-strings-view-");
  const path = join(root, "table.bin");
  const names = Array.from(
    { length: 300 },
    (_, index) => `entry_${String(index).padStart(4, "0")}`,
  );
  await writeFile(
    path,
    Buffer.concat(names.map((name) => Buffer.from(`${name}\0`, "latin1"))),
  );
  const { client } = await connect();
  const summary = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, encodings: ["utf-8"], detail: "summary" },
  });
  expect(summary.isError).not.toBe(true);
  const view = parseEvidence(summary.structuredContent);
  expect(view.normalized_result).toMatchObject({
    kind: "summary",
    summary: {
      string_count: 300,
      encoding_counts: [{ encoding: "utf-8", count: 300 }],
    },
  });
  const parentId = (view.normalized_result as { parent_evidence_id: string })
    .parent_evidence_id;
  const page = await client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parentId },
      view: { kind: "file-strings", offset: 298, limit: 5 },
    },
  });
  expect(page.isError).not.toBe(true);
  expect(parseEvidence(page.structuredContent).normalized_result).toMatchObject(
    {
      kind: "file-strings",
      file_strings: { string_count: 300 },
      items: [
        { offset: 298 * 11, value: "entry_0298" },
        { offset: 299 * 11, value: "entry_0299" },
      ],
      coverage: { examined: 2, total: 300, next_offset: null },
    },
  );
});

it("continues a byte-limited page of retained printable strings without rescanning", async () => {
  const root = await createTestTempDirectory("rea-file-strings-large-view-");
  const path = join(root, "strings.bin");
  const names = Array.from(
    { length: 1500 },
    (_, index) => `entry_${String(index).padStart(4, "0")}_${"🦊".repeat(240)}`,
  );
  const bytes = Buffer.from(names.join("\0") + "\0");
  await writeFile(path, bytes);
  const { client } = await connect();
  const summary = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, encodings: ["utf-8"], detail: "summary" },
  });
  expect(summary.isError).not.toBe(true);
  const report = analysisViewResultSchema.parse(
    parseEvidence(summary.structuredContent).normalized_result,
  );
  expect(report).toMatchObject({
    kind: "summary",
    summary: { string_count: names.length },
  });
  if (report.kind !== "summary")
    throw new Error("Expected file strings summary");
  const parentId = report.parent_evidence_id;
  await unlink(path);
  const received: { offset: number; byte_length: number; value: string }[] = [];
  let offset = 0;
  for (let pageIndex = 0; pageIndex < names.length; pageIndex++) {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parentId },
        view: { kind: "file-strings", offset, limit: names.length },
      },
    });
    expect(reply.isError).not.toBe(true);
    const page = analysisViewResultSchema.parse(
      parseEvidence(reply.structuredContent).normalized_result,
    );
    if (page.kind !== "file-strings")
      throw new Error("Expected file strings page");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(page.coverage.total).toBe(names.length);
    expect(page.parent_evidence_id).toBe(parentId);
    received.push(
      ...page.items.map(({ offset, byte_length, value }) => ({
        offset,
        byte_length,
        value,
      })),
    );
    const next = page.coverage.next_offset;
    if (pageIndex === 0) expect(next).toBeGreaterThan(0);
    if (next === null) break;
    expect(next).toBe(offset + page.items.length);
    offset = next;
  }
  const byteLength = Buffer.byteLength(names[0]!);
  expect(received).toEqual(
    names.map((value, index) => ({
      offset: index * (byteLength + 1),
      byte_length: byteLength,
      value,
    })),
  );
});

it("refuses a window over the string cap and names a length that fits", async () => {
  const root = await createTestTempDirectory("rea-file-strings-cap-");
  const path = join(root, "dense.bin");
  await writeFile(
    path,
    Buffer.from("abcd\0".repeat(MAX_FILE_STRINGS + 1), "latin1"),
  );
  const { client } = await connect();
  const refused = await client.callTool({
    name: "inspect_file_strings",
    arguments: { path, encodings: ["utf-8"] },
  });
  const fitting = MAX_FILE_STRINGS * 5;
  expect(parseMcpToolError(refused).error).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    remediation: {
      action: `inspect_file_strings used a length of ${String(fitting + 5)} bytes, above the largest value that fits. Pass a smaller length on the next inspect_file_strings call (range 0..${String(fitting)} bytes), then retry.`,
    },
    details: {
      limit: {
        parameter: "length",
        maximum: fitting,
      },
    },
  });
  const accepted = await client.callTool({
    name: "inspect_file_strings",
    arguments: {
      path,
      encodings: ["utf-8"],
      length: fitting,
      detail: "summary",
    },
  });
  expect(accepted.isError).not.toBe(true);
  expect(
    parseEvidence(accepted.structuredContent).normalized_result,
  ).toMatchObject({ summary: { string_count: MAX_FILE_STRINGS } });
});

it("retries an overlapping-encoding cap with a positive window and advances", async () => {
  const root = await createTestTempDirectory("rea-file-strings-overlap-");
  const path = join(root, "overlap.bin");
  const bytes = Buffer.from("a".repeat(MAX_FILE_STRINGS + 1), "utf16le");
  await writeFile(path, bytes);
  const { client } = await connect();
  const arguments_ = { path, min_length: 1, encodings: ["utf-8", "utf-16le"] };
  const refused = await client.callTool({
    name: "inspect_file_strings",
    arguments: arguments_,
  });
  const failure = parseMcpToolError(refused).error;
  expect(failure.code).toBe("resource_constraint");
  const limit = analysisParameterLimitSchema.parse(failure.details?.limit);
  expect(limit.parameter).toBe("length");
  const fitting = limit.maximum;
  expect(fitting).toBe((MAX_FILE_STRINGS - 1) * 2);
  if (typeof fitting !== "number" || fitting <= 0)
    throw new Error("Expected a positive retry length");
  const first = await client.callTool({
    name: "inspect_file_strings",
    arguments: { ...arguments_, length: fitting, detail: "summary" },
  });
  expect(first.isError).not.toBe(true);
  expect(
    parseEvidence(first.structuredContent).normalized_result,
  ).toMatchObject({ summary: { string_count: MAX_FILE_STRINGS } });
  const next = await client.callTool({
    name: "inspect_file_strings",
    arguments: {
      ...arguments_,
      offset: fitting,
      length: bytes.length - fitting,
      detail: "summary",
    },
  });
  expect(next.isError).not.toBe(true);
  expect(parseEvidence(next.structuredContent).normalized_result).toMatchObject(
    { summary: { string_count: 3 } },
  );
});

it("keeps a closed UTF-8 string when the next UTF-16LE run overlaps it at the cap", async () => {
  const root = await createTestTempDirectory("rea-file-strings-retry-");
  const path = join(root, "mixed.bin");
  const prefix = "word\0\x01".repeat(MAX_FILE_STRINGS - 1);
  await writeFile(path, prefix + "ABCD\0E\0F\0G\0H\0");
  const { client } = await connect();
  const name = "inspect_file_strings";
  const refused = await client.callTool({ name, arguments: { path } });
  const failure = parseMcpToolError(refused).error;
  expect(failure.code).toBe("resource_constraint");
  const limit = analysisParameterLimitSchema.parse(failure.details?.limit);
  expect(limit.parameter).toBe("length");
  const first = await client.callTool({
    name,
    arguments: { path, length: limit.maximum, detail: "summary" },
  });
  expect(
    parseEvidence(first.structuredContent).normalized_result,
  ).toMatchObject({
    summary: { string_count: MAX_FILE_STRINGS - 1 },
  });
  const next = await client.callTool({
    name,
    arguments: { path, offset: limit.maximum },
  });
  expect(
    fileStringsSchema.parse(
      parseEvidence(next.structuredContent).normalized_result,
    ).strings,
  ).toMatchObject([
    { encoding: "utf-8", offset: prefix.length, value: "ABCD" },
    { encoding: "utf-16le", offset: prefix.length + 3, value: "DEFGH" },
  ]);
});

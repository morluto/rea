import { createHash } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { analysisParameterLimitSchema } from "../../../src/domain/analysisSettingDefinitions.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import {
  fileStringsSchema,
  MAX_FILE_STRINGS,
} from "../../../src/domain/native/fileStrings.js";
import { createServer } from "../../../src/server/createServer.js";

const connect = async (name: string) => {
  const session = createTestBinarySession(() => {
    throw new Error("No provider needed");
  });
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name, version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.close();
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, session };
};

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
  const { client, session } = await connect("file-strings-contract");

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
  const { client } = await connect("file-strings-view");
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
  const { client } = await connect("file-strings-byte-pages");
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
  const { client } = await connect("file-strings-cap");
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
  const { client } = await connect("file-strings-overlap");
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

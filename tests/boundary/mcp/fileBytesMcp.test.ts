import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  fileBytesSchema,
  MAX_FILE_BYTES_WINDOW,
} from "../../../src/domain/native/fileBytes.js";
import { createServer } from "../../../src/server/createServer.js";

const connect = async () => {
  const session = createTestBinarySession(() => {
    throw new Error("No provider needed");
  });
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "file-bytes-contract", version: "1" },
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

it("reads windows of an unrecognized file, pages to the end and refuses stale or short windows", async () => {
  const root = await createTestTempDirectory("rea-file-bytes-mcp-");
  const path = join(root, "unknown.dat");
  const bytes = Buffer.from(
    Array.from({ length: 300 }, (_, index) => (index * 7) % 256),
  );
  await writeFile(path, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const { client, session } = await connect();
  const { ajv, inputSchema, toolDefinition } = await advertisedMcpToolSchemas(
    client,
    "read_file_bytes",
  );
  expect(ajv.validate(inputSchema, { path, length: 16 })).toBe(true);
  expect(ajv.validate(inputSchema, { path })).toBe(false);
  expect(
    ajv.validate(inputSchema, { path, length: MAX_FILE_BYTES_WINDOW + 1 }),
  ).toBe(false);
  expect(ajv.validate(inputSchema, { path, length: 1, surprise: true })).toBe(
    false,
  );
  expect(toolContract("read_file_bytes").effects).toMatchObject({
    launchesProcess: false,
    writesFilesystem: false,
    accessesNetwork: false,
    mutatesTarget: false,
  });

  const read = async (offset: number, length: number) => {
    const response = await client.callTool(
      { name: "read_file_bytes", arguments: { path, offset, length } },
      { toolDefinition },
    );
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.operation).toBe("read_file_bytes");
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
    return fileBytesSchema.parse(evidence.normalized_result);
  };

  const first = await read(0, 200);
  expect(first.artifact).toEqual({ path, bytes: bytes.length, sha256 });
  expect(first.hex).toBe(bytes.subarray(0, 200).toString("hex"));
  expect(first.next_offset).toBe(200);
  const last = await read(first.next_offset ?? 0, 100);
  expect(last.window).toEqual({ offset: 200, length: 100 });
  expect(last.hex).toBe(bytes.subarray(200).toString("hex"));
  expect(last.next_offset).toBeNull();

  const pinned = await client.callTool({
    name: "read_file_bytes",
    arguments: { path, length: 4, expected_sha256: sha256.toUpperCase() },
  });
  expect(pinned.isError).not.toBe(true);
  const stale = await client.callTool({
    name: "read_file_bytes",
    arguments: { path, length: 4, expected_sha256: "0".repeat(64) },
  });
  expect(parseMcpToolError(stale).error).toMatchObject({
    code: "artifact_changed",
  });
  const past = await client.callTool({
    name: "read_file_bytes",
    arguments: { path, offset: 250, length: 100 },
  });
  expect(parseMcpToolError(past).error).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["length"] }] },
  });
});

it.each([0x22, 0x5c])(
  "returns a maximum window of escaped byte %i within the response budget",
  async (fill) => {
    const root = await createTestTempDirectory("rea-file-bytes-mcp-");
    const path = join(root, "escaped.dat");
    await writeFile(path, Buffer.alloc(MAX_FILE_BYTES_WINDOW, fill));
    const { client } = await connect();
    const response = await client.callTool({
      name: "read_file_bytes",
      arguments: { path, length: MAX_FILE_BYTES_WINDOW },
    });
    expect(response.isError).not.toBe(true);
    const bytes = fileBytesSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(bytes.window.length).toBe(MAX_FILE_BYTES_WINDOW);
    expect(bytes.ascii).toBe(
      String.fromCharCode(fill).repeat(MAX_FILE_BYTES_WINDOW),
    );
  },
);

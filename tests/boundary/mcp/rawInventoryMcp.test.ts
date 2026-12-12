import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";

const connect = async (mcp: TestMcp) => {
  const session = createTestBinarySession(() => {
    throw new Error("Raw inventory inspection must not start a deep provider");
  });
  const client = await mcp.connect(createServer({ kind: "session", session }));
  return { client, session };
};

/** One zlib stream embedded in noise at offset 64, so the file has no recognized root format. */
const embeddedZlibFile = async (): Promise<{
  path: string;
  bytes: Buffer;
  decodedLength: number;
}> => {
  const root = await createTestTempDirectory("rea-raw-inventory-mcp-");
  const path = join(root, "pack.bin");
  const prefix = Buffer.alloc(64, 0xaa);
  const decoded = Buffer.from("payload ".repeat(256));
  const stream = deflateSync(decoded, { level: 9 });
  const bytes = Buffer.concat([prefix, stream, Buffer.alloc(64, 0xaa)]);
  await writeFile(path, bytes);
  return { path, bytes, decodedLength: decoded.length };
};

mcpTest(
  "advertises both raw inventory tools and distinguishes raw offsets from addresses",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["inspect_raw_inventory", "read_file_bytes"]) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.annotations).toMatchObject({ idempotentHint: true });
        expect(tool?.description).toMatch(/RAW FILE OFFSET/u);
        expect(tool?.description).toMatch(/not a program memory address/u);
      }
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "inventories an unrecognized file and reports the embedded zlib stream",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const { path, bytes, decodedLength } = await embeddedZlibFile();
      const response = await client.callTool({
        name: "inspect_raw_inventory",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = toolContract("inspect_raw_inventory").outputSchema.parse(
        response.structuredContent,
      );
      const report = evidence.normalized_result;
      expect(report.verdict).toBe("unrecognised");
      expect(report.recognized_format).toBeNull();
      expect(report.artifact.bytes).toBe(bytes.length);
      expect(report.artifact.sha256).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      const candidate = report.candidates.find(
        (entry) => entry.kind === "zlib-stream",
      );
      expect(candidate).toMatchObject({ offset: 64 });
      expect(candidate?.probe).toMatchObject({
        decoded_bytes: decodedLength,
        clean_end: true,
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest("reads a raw file slice through MCP", async ({ mcp }) => {
  const { client, session } = await connect(mcp);
  try {
    const { path, bytes } = await embeddedZlibFile();
    const response = await client.callTool({
      name: "read_file_bytes",
      arguments: { path, offset: 64, length: 8 },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = toolContract("read_file_bytes").outputSchema.parse(
      response.structuredContent,
    );
    const page = evidence.normalized_result;
    expect(page.data_hex).toBe(bytes.subarray(64, 72).toString("hex"));
    expect(page.ascii).toBe(
      [...bytes.subarray(64, 72)]
        .map((byte) =>
          byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".",
        )
        .join(""),
    );
    expect(page.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(page).toMatchObject({ complete: false, next_offset: 72 });
  } finally {
    await session.close();
  }
});

mcpTest(
  "rejects an oversized read, a read past EOF, a stale digest and a relative path",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const { path, bytes } = await embeddedZlibFile();
      const stale = createHash("sha256").update("changed").digest("hex");
      const cases = [
        {
          name: "read_file_bytes",
          arguments: { path, offset: 0, length: 4097 },
        },
        {
          name: "read_file_bytes",
          arguments: { path, offset: bytes.length + 1, length: 16 },
        },
        {
          name: "read_file_bytes",
          arguments: { path, offset: 0, length: 16, expected_sha256: stale },
        },
        {
          name: "read_file_bytes",
          arguments: { path: "pack.bin", offset: 0, length: 4 },
        },
        {
          name: "inspect_raw_inventory",
          arguments: { path: "pack.bin" },
        },
      ];
      for (const call of cases) {
        const response = await client.callTool(call);
        expect(response.isError, JSON.stringify(response.content)).toBe(true);
        expect(parseMcpToolError(response).error).toMatchObject({
          details: { operation: call.name },
        });
      }
    } finally {
      await session.close();
    }
  },
);

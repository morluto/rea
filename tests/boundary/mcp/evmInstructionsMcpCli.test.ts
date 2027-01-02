import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";

import { INSPECT_EVM_INSTRUCTIONS_CONTRACT } from "../../../src/contracts/evm/evmInstructionsToolContracts.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const connect = async () => {
  const session = createTestBinarySession(() => {
    throw new Error("No deep provider should start");
  });
  const server = createServer(
    { kind: "session", session },
    {
      environment: { REA_AGENT_RESULT_BUDGET_BYTES: "8192" },
      logger: silentLogger,
    },
  );
  const client = new Client(
    { name: "evm-instructions", version: "1" },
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
  await client.listTools();
  return client;
};

cliTest(
  "reports the same unresolved jump through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-evm-instructions-cli-");
    const path = join(root, "runtime.hex");
    await writeFile(path, "0x600035565b5c00\n");
    const result = await cli.run({
      arguments: [
        "inspect-evm-instructions",
        path,
        "hex",
        "shanghai",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_evm_instructions", {
      path,
      encoding: "hex",
      fork: "shanghai",
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    for (const value of [result.json, response.structuredContent]) {
      expect(
        INSPECT_EVM_INSTRUCTIONS_CONTRACT.outputSchema.parse(value),
      ).toMatchObject({
        normalized_result: {
          fork: "shanghai",
          counts: { unresolved_jumps: 1, undefined_opcodes: 1 },
          graph_coverage: "partial",
        },
      });
    }
  },
);

it("summarizes over-budget bytecode and pages it from a byte position", async () => {
  const root = await createTestTempDirectory("rea-evm-instructions-budget-");
  const path = join(root, "runtime.bin");
  const loops = 400;
  await writeFile(path, Buffer.from("5b600056".repeat(loops), "hex"));
  const client = await connect();
  const result = await client.callTool({
    name: "inspect_evm_instructions",
    arguments: { path, encoding: "raw", fork: "paris" },
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const delivered = clientProjections(result) as {
    delivery: { evidence_id: string };
  };
  expect(delivered).toMatchObject({
    summary: {
      normalized_result: {
        summary: {
          counts: { instructions: 1200, blocks: 400, direct_jumps: 400 },
        },
      },
    },
  });
  const read = async (view: Record<string, unknown>) => {
    const page = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: delivered.delivery.evidence_id,
        },
        view: { kind: "evm-instructions", ...view },
      },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    return page.structuredContent;
  };
  expect(
    await read({ collection: "blocks", start_pc: 1593, limit: 5 }),
  ).toMatchObject({
    normalized_result: {
      items: [{ start_pc: 1596, jump: { status: "direct", target_pc: 0 } }],
      coverage: { total: 1, next_offset: null },
    },
  });
  expect(
    await read({ collection: "instructions", start_pc: 4, limit: 2 }),
  ).toMatchObject({
    normalized_result: {
      items: [
        { pc: 4, mnemonic: "JUMPDEST" },
        { pc: 5, mnemonic: "PUSH1" },
      ],
      coverage: { next_offset: 2 },
    },
  });
  expect(
    await read({
      collection: "instructions",
      start_pc: 1590,
      offset: 5,
      limit: 5,
    }),
  ).toMatchObject({
    normalized_result: {
      items: [{ pc: 1597 }, { pc: 1599 }],
      coverage: { total: 7, next_offset: null },
    },
  });
  expect(
    await read({ collection: "instructions", start_pc: 1600 }),
  ).toMatchObject({
    normalized_result: {
      items: [],
      coverage: { total: 0, next_offset: null },
    },
  });
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished } from "vitest";
import { createCli } from "../../../src/cli.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../../../src/domain/agentResultBudget.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import {
  buildMips32RmwImage,
  buildRiscvRmwAndGuardedPollImage,
  buildThumbRmwAndPollImage,
  SAMPLE_RCC_SVD_XML,
} from "../../../src/domain/firmware/firmwareRegisterBitfields.fixture.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("inspect_firmware_register_bitfields CLI and MCP parity", () => {
  it("decodes ARM Thumb, RISC-V, and MIPS32LE MMIO RMW bitfields and status polling with CLI and advertised MCP parity", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-mcp-");
    const stmPath = join(dir, "stm32.bin");
    const rvPath = join(dir, "rv32.bin");
    const mipsPath = join(dir, "mips.bin");
    const svdJsonPath = join(dir, "rcc.svd.json");
    await writeFile(stmPath, buildThumbRmwAndPollImage());
    await writeFile(rvPath, buildRiscvRmwAndGuardedPollImage());
    await writeFile(mipsPath, buildMips32RmwImage());
    await writeFile(svdJsonPath, JSON.stringify(SAMPLE_RCC_SVD_XML), "utf8");

    const session = createTestBinarySession(() => {
      throw new Error("No deep provider should start");
    });
    const server = createServer(
      { kind: "session", session },
      { environment: {}, logger: silentLogger },
    );
    const client = new Client(
      { name: "fw-bitfields-test", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    onTestFinished(async () => {
      await client.close();
      await server.close();
      await session.close();
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);

    const mcpRes = await client.callTool({
      name: "inspect_firmware_register_bitfields",
      arguments: {
        path: stmPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: SAMPLE_RCC_SVD_XML,
      },
    });
    expect(mcpRes.isError).not.toBe(true);
    const mcpStructured = mcpRes.structuredContent as {
      evidence_id: string;
      normalized_result: {
        svd_slicing: { touched_svd_registers_retained: number };
      };
    };
    expect(
      mcpStructured.normalized_result.svd_slicing
        .touched_svd_registers_retained,
    ).toBe(1);

    const viewRes = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: mcpStructured.evidence_id,
        },
        view: {
          kind: "firmware-register-bitfields",
          collection: "operations",
          offset: 0,
          limit: 10,
        },
      },
    });
    expect(viewRes.isError).not.toBe(true);

    let cliStdout = "";
    let cliExit = 0;
    await createCli({}).serve(
      [
        "inspect-firmware-register-bitfields",
        rvPath,
        "--architecture",
        "riscv32",
        "--base-address",
        "0x80000000",
        "--svd-xml",
        svdJsonPath,
        "--format",
        "json",
      ],
      {
        env: {},
        exit: (c) => {
          cliExit = c;
        },
        stdout: (s) => {
          cliStdout += s;
        },
      },
    );
    expect(cliExit).toBe(0);
    const cliParsed = JSON.parse(cliStdout) as {
      normalized_result: {
        counts: { rmw_operation_count: number };
        svd_slicing: { supplied: boolean };
      };
    };
    expect(cliParsed.normalized_result.counts.rmw_operation_count).toBe(1);
    expect(cliParsed.normalized_result.svd_slicing.supplied).toBe(true);

    const bundlePath = join(dir, "bitfields-bundle.json");
    let mipsExit = 0;
    await createCli({}).serve(
      [
        "inspect-firmware-register-bitfields",
        mipsPath,
        "--architecture",
        "mips32le",
        "--base-address",
        "0x9fc00000",
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--format",
        "json",
      ],
      {
        env: {},
        exit: (c) => {
          mipsExit = c;
        },
        stdout: () => {},
      },
    );
    expect(mipsExit).toBe(0);
    const saved = JSON.parse(await readFile(bundlePath, "utf8")) as {
      records: { operation: string }[];
    };
    expect(
      saved.records.some(
        (r) => r.operation === "inspect_firmware_register_bitfields",
      ),
    ).toBe(true);
  });
});

describe("inspect_firmware_register_bitfields delivery budget", () => {
  it("delivers a retained summary when the complete result exceeds the selected agent result budget", async () => {
    const SELECTED_BUDGET_BYTES = 5_000;
    const dir = await createTestTempDirectory("rea-fw-bitfields-budget-");
    const fwPath = join(dir, "many_ops.bin");
    // Repeat RISC-V LUI + LW + ORI + SW 32 times (32 * 16 = 512 bytes) -> 32 RMW operations > 5,000 B complete JSON
    const unit = Buffer.alloc(16, 0);
    unit.writeUInt32LE(0x4001_1537, 0x00);
    unit.writeUInt32LE(0x0005_2583, 0x04);
    unit.writeUInt32LE(0x0085_e593, 0x08);
    unit.writeUInt32LE(0x00b5_2023, 0x0c);
    const full = Buffer.concat(Array.from({ length: 32 }, () => unit));
    await writeFile(fwPath, full);

    const inspectWith = async (environment: NodeJS.ProcessEnv) => {
      const session = createTestBinarySession(() => {
        throw new Error("No deep provider should start");
      });
      const server = createServer(
        { kind: "session", session },
        { environment, logger: silentLogger },
      );
      const client = new Client(
        { name: "fw-bitfields-budget", version: "1" },
        { jsonSchemaValidator: createMcpSchemaValidation() },
      );
      onTestFinished(async () => {
        await client.close();
        await server.close();
        await session.close();
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      await client.connect(ct);
      return client.callTool({
        name: "inspect_firmware_register_bitfields",
        arguments: {
          path: fwPath,
          architecture: "riscv32",
          base_address: "0x80000000",
        },
      });
    };

    const { [AGENT_RESULT_BUDGET_ENVIRONMENT]: _seed, ...defaults } =
      process.env;
    const summarized = await inspectWith({
      ...defaults,
      [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(SELECTED_BUDGET_BYTES),
    });
    expect(summarized.isError).not.toBe(true);
    const { summary, delivery } = clientProjections(summarized) as {
      readonly summary: unknown;
      readonly delivery: {
        readonly budget_bytes: number;
        readonly complete_bytes: number;
      };
    };
    expect(delivery.budget_bytes).toBe(SELECTED_BUDGET_BYTES);
    expect(delivery.complete_bytes).toBeGreaterThan(SELECTED_BUDGET_BYTES);
    expect(delivery.complete_bytes).toBeLessThanOrEqual(
      DEFAULT_AGENT_RESULT_BUDGET_BYTES,
    );
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "inspect_firmware_register_bitfields",
      },
    });
  });
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, onTestFinished } from "vitest";
import { createCli } from "../../../src/cli.js";
import { openBinaryInputSchema } from "../../../src/contracts/sessionLifecycleInputs.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../../../src/domain/agentResultBudget.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import {
  buildUnknownRiscvDump,
  buildUnknownStm32Dump,
  writeThumbPoolLoads,
} from "../../../src/domain/firmware/firmwareHardwareFootprint.fixture.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("inspect_firmware_hardware_footprint CLI and MCP parity", () => {
  it("triages unknown STM32 and RISC-V firmware images in one pass with CLI and advertised MCP parity", async () => {
    const dir = await createTestTempDirectory("rea-fw-footprint-mcp-");
    const stmPath = join(dir, "stm32.bin");
    const rvPath = join(dir, "rv32.bin");
    await writeFile(stmPath, buildUnknownStm32Dump());
    await writeFile(rvPath, buildUnknownRiscvDump());

    const session = createTestBinarySession(() => {
      throw new Error("No deep provider should start");
    });
    const server = createServer(
      { kind: "session", session },
      { environment: {}, logger: silentLogger },
    );
    const client = new Client(
      { name: "fw-footprint-test", version: "1" },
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
      name: "inspect_firmware_hardware_footprint",
      arguments: { path: stmPath },
    });
    expect(mcpRes.isError).not.toBe(true);
    const mcpStructured = mcpRes.structuredContent as {
      evidence_id: string;
      normalized_result: {
        soc_family_matches: { family_id: string }[];
        recommended_probes: {
          operation: string;
          suggested_arguments: Record<string, unknown>;
        }[];
      };
    };
    expect(
      mcpStructured.normalized_result.soc_family_matches[0]?.family_id,
    ).toBe("stm32_gd32_cortex_m");
    const openProbe = mcpStructured.normalized_result.recommended_probes.find(
      (p) => p.operation === "open_binary",
    );
    expect(openProbe).toBeDefined();
    expect(
      openBinaryInputSchema.safeParse(openProbe?.suggested_arguments).success,
    ).toBe(true);

    const viewRes = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: mcpStructured.evidence_id,
        },
        view: {
          kind: "firmware-hardware-footprint",
          collection: "mmio_apertures",
          offset: 0,
          limit: 10,
        },
      },
    });
    expect(viewRes.isError).not.toBe(true);

    let cliStdout = "";
    let cliExit = 0;
    await createCli({}).serve(
      ["inspect-firmware-hardware-footprint", rvPath, "--format", "json"],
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
        architecture_candidates: { architecture: string }[];
      };
    };
    expect(
      cliParsed.normalized_result.architecture_candidates[0]?.architecture,
    ).toBe("riscv32");

    const bundlePath = join(dir, "footprint-bundle.json");
    let sumExit = 0;
    await createCli({}).serve(
      [
        "inspect-firmware-hardware-footprint",
        stmPath,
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
          sumExit = c;
        },
        stdout: () => {},
      },
    );
    expect(sumExit).toBe(0);
    const saved = JSON.parse(await readFile(bundlePath, "utf8")) as {
      records: { operation: string }[];
    };
    expect(
      saved.records.some(
        (r) => r.operation === "inspect_firmware_hardware_footprint",
      ),
    ).toBe(true);
  });
});

describe("inspect_firmware_hardware_footprint delivery budget", () => {
  it("delivers a retained summary when the complete result exceeds the selected agent result budget", async () => {
    const SELECTED_BUDGET_BYTES = 5_000;
    const dir = await createTestTempDirectory("rea-fw-footprint-budget-");
    const fwPath = join(dir, "many_apertures.bin");
    const img = Buffer.alloc(512, 0);
    buildUnknownStm32Dump().copy(img, 0);
    writeThumbPoolLoads(
      img,
      0x80,
      0xe0,
      Array.from({ length: 48 }, (_, i) => (0x4000_0000 + i * 0x1000) >>> 0),
    );
    await writeFile(fwPath, img);

    const inspectWith = async (environment: NodeJS.ProcessEnv) => {
      const session = createTestBinarySession(() => {
        throw new Error("No deep provider should start");
      });
      const server = createServer(
        { kind: "session", session },
        { environment, logger: silentLogger },
      );
      const client = new Client(
        { name: "fw-footprint-budget", version: "1" },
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
        name: "inspect_firmware_hardware_footprint",
        arguments: { path: fwPath },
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
        parent_operation: "inspect_firmware_hardware_footprint",
      },
    });
  });
});

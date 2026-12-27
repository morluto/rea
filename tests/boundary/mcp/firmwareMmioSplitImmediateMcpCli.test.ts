import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCli } from "../../../src/cli.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../../../src/domain/agentResultBudget.js";
import { analysisRefusalRemediation } from "../../../src/domain/analysisRefusal.js";
import type { AdjustableBudget } from "../../../src/domain/analysisRefusal.js";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { connectFirmwareInspectionClient } from "../../support/mcp/firmwareInspectionFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("inspect_firmware_mmio split-immediate CLI and MCP parity", () => {
  it("disassembles RISC-V split-immediate MMIO accesses with CLI and advertised MCP parity and enforces max_file_bytes", async () => {
    const dir = await createTestTempDirectory("rea-fw-mmio-");
    const fwPath = join(dir, "riscv.bin");
    const img = Buffer.alloc(64, 0);
    img.writeUInt32LE(0x400137b7, 0);
    img.writeUInt32LE(0x0007a703, 4);
    img.writeUInt32LE(0x00e7a223, 8);
    await writeFile(fwPath, img);

    const svdXml =
      "<device><peripherals><peripheral><name>USART1</name><baseAddress>0x40013000</baseAddress><registers><register><name>SR</name><addressOffset>0x0</addressOffset><size>32</size></register><register><name>DR</name><addressOffset>0x4</addressOffset><size>32</size></register></registers></peripheral></peripherals></device>";

    const client = await connectFirmwareInspectionClient("fw-mmio-test");

    const mcpRes = await client.callTool({
      name: "inspect_firmware_mmio",
      arguments: {
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x08000000",
        svd_xml: svdXml,
      },
    });
    expect(mcpRes.isError).not.toBe(true);
    const mcpStructured = mcpRes.structuredContent as {
      parameters: Record<string, unknown>;
      limitations: string[];
      normalized_result: {
        counts: { loads: number; stores: number };
        accesses: {
          address: string;
          peripheral_name: string | null;
          register_name: string | null;
        }[];
      };
    };
    expect(mcpStructured.normalized_result.counts.loads).toBe(1);
    expect(mcpStructured.normalized_result.counts.stores).toBe(1);
    expect(mcpStructured.normalized_result.accesses[0]).toMatchObject({
      address: "0x40013000",
      peripheral_name: "USART1",
      register_name: "SR",
    });
    expect(mcpStructured.normalized_result.accesses[1]).toMatchObject({
      address: "0x40013004",
      peripheral_name: "USART1",
      register_name: "DR",
    });

    const oversizedRes = await client.callTool({
      name: "inspect_firmware_mmio",
      arguments: {
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x08000000",
        max_file_bytes: 16,
      },
    });
    expect(oversizedRes.isError).toBe(true);
    const oversizedError = JSON.parse(
      (oversizedRes.content[0] as { type: "text"; text: string }).text,
    ) as { error: { details: { limit: AdjustableBudget } } };
    expect(oversizedError).toMatchObject({
      error: {
        remediation: {
          action: analysisRefusalRemediation({
            kind: "adjustable_budget",
            operation: "inspect_firmware_mmio",
            budget: oversizedError.error.details.limit,
          }),
        },
        details: {
          limit: {
            control_kind: "parameter",
            parameter: "max_file_bytes",
            effective_value: 16,
            required_value: 64,
          },
        },
      },
    });

    const { stdout: cliStdout, exitCode: cliExitCode } =
      await serveInProcessCli(createCli({}), [
        "inspect-firmware-mmio",
        fwPath,
        "--architecture",
        "riscv32",
        "--base-address",
        "0x08000000",
        "--svd-xml",
        svdXml,
        "--format",
        "json",
      ]);
    expect(cliExitCode).toBe(0);
    const cliParsed = JSON.parse(cliStdout) as {
      limitations: string[];
      normalized_result: typeof mcpStructured.normalized_result;
    };
    expect(cliParsed.limitations).toEqual(mcpStructured.limitations);
    expect(cliParsed.normalized_result).toEqual(
      mcpStructured.normalized_result,
    );

    const mcpSummaryRes = await client.callTool({
      name: "inspect_firmware_mmio",
      arguments: {
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x08000000",
        svd_xml: svdXml,
        detail: "summary",
      },
    });
    expect(mcpSummaryRes.isError).not.toBe(true);
    const summaryRecord = mcpSummaryRes.structuredContent as {
      normalized_result: {
        kind: string;
        parent_evidence_id: string;
        parent_operation: string;
        summary: {
          access_count: number;
          peripheral_group_count: number;
        };
      };
    };
    expect(summaryRecord.normalized_result).toMatchObject({
      kind: "summary",
      parent_operation: "inspect_firmware_mmio",
      summary: {
        access_count: 2,
        peripheral_group_count: 1,
      },
    });

    const pageRes = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: summaryRecord.normalized_result.parent_evidence_id,
        },
        view: {
          kind: "firmware-mmio",
          collection: "peripheral_groups",
          offset: 0,
          limit: 10,
        },
      },
    });
    expect(pageRes.isError).not.toBe(true);
    expect(pageRes.structuredContent).toMatchObject({
      normalized_result: {
        kind: "firmware-mmio",
        items: [
          {
            base_address: "0x40013000",
            peripheral_name: "USART1",
            access_count: 2,
            source_index: 0,
          },
        ],
      },
    });

    const bundlePath = join(dir, "mmio-bundle.json");
    let cliSummaryExit = 0;
    await createCli({}).serve(
      [
        "inspect-firmware-mmio",
        fwPath,
        "--architecture",
        "riscv32",
        "--base-address",
        "0x08000000",
        "--detail",
        "summary",
        "--evidence_output",
        bundlePath,
        "--format",
        "json",
      ],
      {
        env: {},
        exit: (code) => {
          cliSummaryExit = code;
        },
        stdout: () => {},
      },
    );
    expect(cliSummaryExit).toBe(0);
    const savedBundle = JSON.parse(await readFile(bundlePath, "utf8")) as {
      records: { operation: string }[];
    };
    expect(
      savedBundle.records.some((r) => r.operation === "inspect_firmware_mmio"),
    ).toBe(true);
  });

  it("attributes accesses to each instance of CMSIS-SVD peripheral, register and cluster arrays through CLI and MCP", async () => {
    const dir = await createTestTempDirectory("rea-fw-mmio-array-");
    const fwPath = join(dir, "riscv-array.bin");
    const img = Buffer.alloc(20, 0);
    img.writeUInt32LE(0x400147b7, 0);
    img.writeUInt32LE(0x0047a703, 4);
    img.writeUInt32LE(0x0147a703, 8);
    img.writeUInt32LE(0x0347a703, 12);
    await writeFile(fwPath, img);
    const svdXml =
      "<device><peripherals><peripheral><dim>2</dim><dimIncrement>0x1000</dimIncrement><name>USART[%s]</name><baseAddress>0x40013000</baseAddress><registers><register><name>SR</name><addressOffset>0x0</addressOffset><size>32</size></register><register><name>DR</name><addressOffset>0x4</addressOffset><size>32</size></register><register><dim>2</dim><dimIncrement>4</dimIncrement><name>BUF%s</name><addressOffset>0x10</addressOffset><size>32</size></register><cluster><dim>2</dim><dimIncrement>0x10</dimIncrement><name>CH%s</name><addressOffset>0x20</addressOffset><register><name>CTRL</name><addressOffset>0x4</addressOffset><size>32</size></register></cluster></registers></peripheral></peripherals></device>";

    const client = await connectFirmwareInspectionClient("fw-mmio-array-test");
    const mcpRes = await client.callTool({
      name: "inspect_firmware_mmio",
      arguments: {
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x08000000",
        svd_xml: svdXml,
      },
    });
    expect(mcpRes.isError).not.toBe(true);
    const mcpResult = (
      mcpRes.structuredContent as { normalized_result: unknown }
    ).normalized_result as {
      accesses: { address: string; peripheral_name: string | null }[];
    };
    expect(mcpResult.accesses).toMatchObject([
      {
        address: "0x40014004",
        peripheral_name: "USART[1]",
        peripheral_base: "0x40014000",
        register_offset: "0x4",
        register_name: "DR",
      },
      {
        address: "0x40014014",
        peripheral_name: "USART[1]",
        peripheral_base: "0x40014000",
        register_offset: "0x14",
        register_name: "BUF1",
      },
      {
        address: "0x40014034",
        peripheral_name: "USART[1]",
        peripheral_base: "0x40014000",
        register_offset: "0x34",
        register_name: "CH1.CTRL",
      },
    ]);

    const { stdout, exitCode } = await serveInProcessCli(createCli({}), [
      "inspect-firmware-mmio",
      fwPath,
      "--architecture",
      "riscv32",
      "--base-address",
      "0x08000000",
      "--svd-xml",
      svdXml,
      "--format",
      "json",
    ]);
    expect(exitCode).toBe(0);
    expect(
      (JSON.parse(stdout) as { normalized_result: unknown }).normalized_result,
    ).toEqual(mcpResult);
  });

  it("delivers a retained summary when the complete result exceeds the selected agent result budget", async () => {
    const SELECTED_BUDGET_BYTES = 12_000;
    const dir = await createTestTempDirectory("rea-fw-mmio-budget-");
    const fwPath = join(dir, "mmio.bin");
    const img = Buffer.alloc(36 * 8, 0);
    for (let i = 0; i < 36; i += 1) {
      img.writeUInt32LE(0x400137b7, i * 8);
      img.writeUInt32LE((((i * 4) << 20) | 0x0007a703) >>> 0, i * 8 + 4);
    }
    await writeFile(fwPath, img);

    const inspectWith = async (environment: NodeJS.ProcessEnv) => {
      const client = await connectFirmwareInspectionClient(
        "fw-mmio-budget",
        environment,
      );
      return client.callTool({
        name: "inspect_firmware_mmio",
        arguments: {
          path: fwPath,
          architecture: "riscv32",
          base_address: "0x08000000",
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
        parent_operation: "inspect_firmware_mmio",
      },
    });
  });
});

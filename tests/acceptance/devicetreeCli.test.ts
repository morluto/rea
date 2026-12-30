import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { devicetreeFixture } from "../../src/domain/firmware/devicetree.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { callOk } from "../support/mcp/toolResult.js";

const deviceTreeOutput = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_devicetree",
).outputSchema;

cliTest("inspects a relative DTB and preserves the source", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-dtb-cli-");
  const path = join(root, "board.dtb"),
    bytes = devicetreeFixture();
  await writeFile(path, bytes);
  const result = await cli.run({
    arguments: [
      "inspect-devicetree",
      "board.dtb",
      "--max-file-bytes",
      "4096",
      "--max-depth",
      "8",
      "--max-properties",
      "64",
      "--json",
    ],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const report = deviceTreeOutput.parse(result.json).normalized_result;
  expect(report).toMatchObject({
    artifact: { path },
    summary: { model: "Test board" },
    coverage: { examined_nodes: 5 },
  });
  expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
});
cliTest(
  "keeps a structure padding limitation in Evidence from both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-dtb-padding-");
    const path = join(root, "board.dtb");
    const bytes = devicetreeFixture();
    const padding = bytes.readUInt32BE(8) + 5;
    bytes[padding] = 1;
    await writeFile(path, bytes);
    const limitation = `FDT structure padding contains 1 nonzero byte. The first is at file offset ${String(padding)}.`;
    const result = await cli.run({
      arguments: ["inspect-devicetree", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const reply = await callOk(call, "inspect_devicetree", { path });
    for (const value of [result.json, reply.structuredContent]) {
      const evidence = deviceTreeOutput.parse(value);
      expect(evidence.limitations).toContain(limitation);
      expect(evidence.normalized_result.limitations).toContain(limitation);
    }
  },
);

cliTest(
  "retains complete DTB Evidence when delivering a summary",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-dtb-cli-summary-");
    const path = join(root, "board.dtb"),
      output = join(root, "evidence.json");
    await writeFile(path, devicetreeFixture());
    const result = await cli.run({
      arguments: [
        "inspect-devicetree",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        output,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(
      deviceTreeOutput.parse(
        z.object({ summary: z.unknown() }).parse(result.json).summary,
      ).normalized_result,
    ).toMatchObject({
      kind: "summary",
      summary: { unresolved_reference_count: 1 },
    });
    const bundle = z
      .object({ records: z.array(z.unknown()).length(1) })
      .parse(JSON.parse(await readFile(output, "utf8")));
    const retained = deviceTreeOutput.parse(
      bundle.records[0],
    ).normalized_result;
    if (!("nodes" in retained)) throw new Error("Expected complete evidence");
    expect(retained.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/serial@1000",
          properties: expect.arrayContaining([
            expect.objectContaining({
              name: "reg",
              derived: expect.objectContaining({
                reg: [{ address: "0x1000", size: "0x100" }],
              }),
            }),
          ]),
        }),
      ]),
    );
  },
);
cliTest(
  "reports truncated DTB headers through both adapters",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-dtb-cli-errors-");
    const path = join(root, "board.dtb");
    await writeFile(path, devicetreeFixture().subarray(0, 30));
    const result = await cli.run({
      arguments: ["inspect-devicetree", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "truncated",
        format: "devicetree",
        field: "header",
        available_bytes: 30,
        required_bytes: 40,
      },
    });
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_devicetree", { path });
    expectAdapterErrorParity(
      parseMcpToolError(response).error,
      result.json,
      "inspect_devicetree",
    );
  },
);

cliTest(
  "reports the DTB node budget refusal through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-dtb-node-budget-");
    const path = join(root, "board.dtb");
    await writeFile(path, devicetreeFixture());
    const result = await cli.run({
      arguments: ["inspect-devicetree", path, "--max-nodes", "1", "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: { boundary: "max_nodes", maximum: 1 },
        reason: "Devicetree exceeds max_nodes (1).",
      },
      retryable: false,
    });
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_devicetree", { path, max_nodes: 1 });
    const error = parseMcpToolError(response).error;
    expect(error.code).toBe("resource_constraint");
    expect(error.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_nodes",
      effective_value: 1,
      unit: "count",
      minimum: 1,
      maximum: 65536,
      default_value: 8192,
      applies_at: "next_call",
    });
  },
);

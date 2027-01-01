import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  peUnwindImage,
  unwindInfo,
} from "../../src/native/pe/PeUnwindRanges.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../fixtures/temporaryDirectory.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";

const peUnwindRangesOutput = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_pe_unwind_ranges",
).outputSchema;

const primary = { begin: 0x1000, end: 0x1100, unwind: 0x2000 };
const image = () =>
  peUnwindImage({
    entries: [primary, { begin: 0x1100, end: 0x1180, unwind: 0x2100 }],
    blobs: [
      { rva: 0x2000, bytes: unwindInfo(0, 2) },
      { rva: 0x2100, bytes: unwindInfo(0x4, 0, primary) },
    ],
  });

cliTest(
  "reads ARM64 exception-directory entries through the CLI",
  async ({ cli }) => {
    const table = Buffer.alloc(24);
    table.writeUInt32LE(0x1000, 0);
    table.writeUInt32LE(0x2000, 4);
    table.writeUInt32LE(0x1040, 8);
    table.writeUInt32LE((1 | (4 << 2)) >>> 0, 12);
    table.writeUInt32LE(0x1050, 16);
    table.writeUInt32LE((2 | (4 << 2)) >>> 0, 20);
    const record = Buffer.alloc(8);
    record.writeUInt32LE((0x10 | (1 << 27)) >>> 0, 0);
    record.writeUInt32LE(0xe3e3e3e4, 4);
    const path = await createTestTempFile(
      "rea-pe-unwind-cli-",
      "arm64.exe",
      peUnwindImage({
        entries: [],
        machine: 0xaa64,
        table,
        blobs: [{ rva: 0x2000, bytes: record }],
      }),
    );
    const result = await cli.run({
      arguments: ["inspect-pe-unwind-ranges", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const { normalized_result: report } = peUnwindRangesOutput.parse(
      result.json,
    );
    expect(report.exception_directory.status).toBe("present");
    expect(report.entries).toMatchObject([
      { end_rva: "0x1040", unwind_rva: "0x2000", arm64: { form: "xdata" } },
      { end_rva: "0x1050", unwind_rva: null, arm64: { form: "packed" } },
      { end_rva: "0x1060", kind: "chained", parent: null },
    ]);
  },
);

cliTest(
  "reads x64 exception-directory ranges identically over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-unwind-cli-");
    const path = join(root, "app.exe");
    const bytes = image();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-pe-unwind-ranges",
        path,
        "--kind",
        "chained",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = peUnwindRangesOutput.parse(result.json);
    expect(evidence.operation).toBe("inspect_pe_unwind_ranges");
    expect(evidence.normalized_result.coverage).toMatchObject({
      status: "complete",
      total_entries: 2,
      primary_entries: 1,
      chained_entries: 1,
    });
    expect(evidence.normalized_result.entries).toMatchObject([
      {
        index: 1,
        kind: "chained",
        parent: { begin_rva: "0x1000", index: 0 },
        primary_index: 0,
      },
    ]);

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_unwind_ranges", {
      path,
      kind: "chained",
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const mcpEvidence = peUnwindRangesOutput.parse(response.structuredContent);
    expect(mcpEvidence.normalized_result).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const truncated = join(root, "truncated.exe");
    await writeFile(truncated, bytes.subarray(0, 0x2400 + 6));
    const refused = await cli.run({
      arguments: ["inspect-pe-unwind-ranges", truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: { operation: "inspect_pe_unwind_ranges", path: truncated },
    });
    const mcpRefused = await call("inspect_pe_unwind_ranges", {
      path: truncated,
    });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      "inspect_pe_unwind_ranges",
    );
  },
);

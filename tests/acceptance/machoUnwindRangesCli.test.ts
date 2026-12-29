import { readFile } from "node:fs/promises";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { machoFunctionStartsUniversal } from "../../src/native/apple/MachoFunctionStarts.fixture.js";
import {
  arm64UnwindImage,
  x64UnwindImage,
} from "../../src/native/apple/MachoUnwindRanges.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import {
  cliTest,
  type SharedMcpCall,
  type TestCli,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";

const operation = "inspect_macho_unwind_ranges";
const command = "inspect-macho-unwind-ranges";
const schema = toolContract(operation).outputSchema;

const inspectOverAdapters = async (
  cli: TestCli,
  call: SharedMcpCall,
  path: string,
  options: Readonly<Record<string, string | number>> = {},
) => {
  const flags = Object.entries(options).flatMap(([key, value]) => [
    `--${key}`,
    String(value),
  ]);
  const result = await cli.run({
    arguments: [command, path, "--json", ...flags],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const response = await call(operation, { path, ...options });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
  return schema.parse(response.structuredContent);
};

cliTest(
  "reads Mach-O unwind ranges identically over CLI and packaged MCP",
  async ({ cli }) => {
    const bytes = arm64UnwindImage();
    const path = await createTestTempFile(
      "rea-macho-unwind-ranges-",
      "program",
      bytes,
    );
    const call = await cli.sharedMcpCall!();
    const { operation: recorded, normalized_result: report } =
      await inspectOverAdapters(cli, call, path);
    expect(recorded).toBe(operation);
    expect(report.coverage).toMatchObject({
      status: "complete",
      total_functions: 6,
      dwarf_functions: 1,
      lsda_functions: 1,
    });
    expect(
      report.functions.map((entry) => [entry.address, entry.derived_length]),
    ).toEqual([
      ["0x100001000", 0x40],
      ["0x100001040", 0x80],
      ["0x1000010c0", 0x40],
      ["0x100001100", 0x80],
      ["0x100001180", 0x40],
      ["0x1000011c0", 0x40],
    ]);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const page = await inspectOverAdapters(cli, call, path, {
      offset: 1,
      limit: 1,
    });
    expect(page.normalized_result.functions).toEqual([report.functions[1]]);
    expect(page.normalized_result.page).toMatchObject({
      total: 6,
      next_offset: 2,
    });

    const index = await inspectOverAdapters(cli, call, path, { kind: "pages" });
    expect(index.normalized_result.pages.map((entry) => entry.kind)).toEqual([
      "compressed",
      "regular",
      "sentinel",
    ]);

    const universal = await createTestTempFile(
      "rea-macho-unwind-ranges-universal-",
      "universal",
      machoFunctionStartsUniversal(bytes, x64UnwindImage()),
    );
    const selected = await inspectOverAdapters(cli, call, universal, {
      architecture: "x86_64",
      kind: "dwarf",
    });
    expect(selected.subject.identity).toMatchObject({
      format: "mach-o-universal",
      architecture: "x86_64",
    });
    expect(selected.normalized_result.functions).toMatchObject([
      { index: 3, mode: "dwarf", dwarf_fde_offset: "0x18" },
    ]);

    const truncated = await createTestTempFile(
      "rea-macho-unwind-ranges-truncated-",
      "truncated",
      arm64UnwindImage({ sectionBytes: 20 }),
    );
    const refused = await cli.run({
      arguments: [command, truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "unsupported_target",
      details: { operation, path: truncated, failure_kind: "truncated" },
    });
    const mcpRefused = await call(operation, { path: truncated });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      operation,
    );
  },
);

fileInspectionTest(
  "advertises inspect_macho_unwind_ranges as a read-only inspection",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
  },
);

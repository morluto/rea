import type { Client } from "@modelcontextprotocol/client";
import { afterAll, expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { ELF_UNWIND_LIMITATIONS } from "../../src/domain/native/elfUnwindRanges.js";
import {
  UNWIND_FN_A,
  UNWIND_FN_B,
  UNWIND_LSDA,
  elfUnwindFixture,
} from "../../src/native/elf/ElfUnwindTables.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_elf_unwind_ranges";
const command = "inspect-elf-unwind-ranges";
const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const runCli = (path: string, page: string[] = [], cwd = process.cwd()) =>
  cli.run({
    arguments: [command, path, "--json", ...page],
    cwd,
    environment,
  });
const address = (value: number): string => `0x${value.toString(16)}`;

const inspect = async (client: Client, path: string, offset?: number) => {
  const page =
    offset === undefined ? [] : ["--offset", String(offset), "--limit", "1"];
  const result = await runCli(path, page);
  expect(result.exitCode, result.stderr).toBe(0);
  const reply = await callStructured(
    client,
    operation,
    offset === undefined ? { path } : { path, offset, limit: 1 },
  );
  expectCliMcpEvidenceParity(result.json, reply, path);
  return toolContract(operation).outputSchema.parse(reply).normalized_result;
};

fileInspectionTest(
  "reports the same ELF64 unwind ranges in full and across two pages through CLI and MCP",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = await createTestTempFile(
      "rea-elf-unwind-",
      "program",
      elfUnwindFixture(),
    );
    const report = await inspect(client, path);
    expect(report.format).toBe("elf64");
    expect(report.ranges).toMatchObject([
      {
        index: 0,
        start: address(UNWIND_FN_A),
        symbol: { text: "alpha", trust: "untrusted" },
        lsda: null,
      },
      {
        index: 1,
        start: address(UNWIND_FN_B),
        symbol: null,
        lsda: { address: address(UNWIND_LSDA), indirect: false },
      },
    ]);
    expect(report.coverage).toMatchObject({
      status: "complete",
      total_ranges: 2,
      ranges_with_symbols: 1,
      ranges_without_symbols: 1,
      eh_frame_hdr_agreement: "disagree",
    });
    expect(report.limitation_codes).toEqual(
      expect.arrayContaining(["eh_frame_hdr_mismatch", "cfa_not_evaluated"]),
    );
    expect(report.limitations).toEqual(
      expect.arrayContaining([
        ELF_UNWIND_LIMITATIONS.headerMismatch,
        ELF_UNWIND_LIMITATIONS.cfa,
      ]),
    );

    const first = await inspect(client, path, 0);
    expect(first.page).toEqual({
      offset: 0,
      limit: 1,
      returned: 1,
      total: 2,
      next_offset: 1,
    });
    const last = await inspect(client, path, 1);
    expect(last.page).toEqual({
      offset: 1,
      limit: 1,
      returned: 1,
      total: 2,
      next_offset: null,
    });
    expect([...first.ranges, ...last.ranges]).toEqual(report.ranges);
    expect(first.coverage).toEqual(report.coverage);
    expect(last.coverage).toEqual(report.coverage);
  },
);

fileInspectionTest(
  "decodes an ELF32 big-endian unwind table through CLI and MCP",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-elf-unwind-be-",
      "program",
      elfUnwindFixture({
        bits: 32,
        little: false,
        machine: 20,
        header: "match",
      }),
    );
    const report = await inspect(client, path);
    expect(report).toMatchObject({
      format: "elf32",
      byte_order: "big",
      machine: 20,
    });
    expect(report.ranges.map((range) => range.start)).toEqual([
      address(UNWIND_FN_A),
      address(UNWIND_FN_B),
    ]);
    expect(report.coverage.eh_frame_hdr_agreement).toBe("agree");
  },
);

fileInspectionTest(
  "finds a function symbol beyond 65536 entries through CLI and MCP",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-elf-unwind-many-symbols-",
      "program",
      elfUnwindFixture({ header: "match", largeSymbolTables: true }),
    );
    const report = await inspect(client, path);
    expect(report.ranges[0]?.symbol?.text).toBe("alpha");
    expect(report.coverage).toMatchObject({
      status: "complete",
      ranges_with_symbols: 1,
    });
    expect(
      report.limitations.some((limitation) =>
        limitation.startsWith("Symbol tables were capped"),
      ),
    ).toBe(false);
  },
);

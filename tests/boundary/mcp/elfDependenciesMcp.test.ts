import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { elfDependencyFixture } from "../../../src/native/elf/ElfDependencies.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../../support/mcp/fileInspection.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { elfDependenciesSchema } from "../../../src/domain/native/elfDependencies.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import {
  cancelledViewScan,
  watchRows,
} from "../../support/mcp/cancelledViewScan.js";

const dependenciesContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_elf_dependencies",
);

mcpTest.for(["summary", "page"] as const)(
  "stops counting retained ELF version requirements when a %s is cancelled",
  async (kind, { mcp }) => {
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "ELF dependency inspection must not start a deep provider",
        );
      }),
    );
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const path = join(
      await createTestTempDirectory("rea-elf-summary-cancel-"),
      "fixture.elf",
    );
    const needed = Array.from(
      { length: 520 },
      (_, index) => `lib-fixture-${index}.so`,
    );
    const verneed = needed.map((file, index) => ({
      file,
      versions: Array.from({ length: 1 + (index % 2) }, (_, version) => ({
        name: `FIXTURE_${version + 1}.0`,
        index: index * 2 + version + 2,
      })),
    }));
    await writeFile(
      path,
      elfDependencyFixture({ needed, verneed, imports: [], verdef: [] }),
    );
    const inspected = await client.callTool({
      name: "inspect_elf_dependencies",
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError, JSON.stringify(inspected.content)).not.toBe(true);
    const parent = parseEvidence(inspected.structuredContent);
    const report = elfDependenciesSchema.parse(parent.normalized_result);
    const files = report.version_requirements.files;
    expect(files).toHaveLength(520);
    const retry = await cancelledViewScan({
      client,
      session,
      parent,
      total: files.length,
      view:
        kind === "summary"
          ? { kind }
          : { kind: "elf-dependencies", collection: "needed", limit: 1 },
      watch: (visit) =>
        (["reduce", "values"] as const).map((method) =>
          watchRows(
            files,
            method,
            (row) => (isRecord(row) ? row.file : undefined),
            visit,
          ),
        ),
    });
    expect(retry.normalized_result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      [kind === "summary" ? "summary" : "dependencies"]: {
        needed_count: 520,
        version_count: 780,
      },
    });
  },
);

fileInspectionTest(
  "advertises inspect_elf_dependencies and reads a 32-bit big-endian image",
  async ({ client }) => {
    await expectInspectionHints(client, "inspect_elf_dependencies");
    const root = await createTestTempDirectory("rea-elf-dependencies-mcp-");
    const path = join(root, "program");
    await writeFile(path, elfDependencyFixture({ bits: 32, little: false }));
    const response = await client.callTool({
      name: "inspect_elf_dependencies",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = dependenciesContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.parameters).toEqual({ path });
    const selected = await client.callTool({
      name: "inspect_elf_dependencies",
      arguments: { path, max_needed: 1024 },
    });
    expect(selected.isError).not.toBe(true);
    const explicitlySelected = dependenciesContract.outputSchema.parse(
      selected.structuredContent,
    );
    expect(explicitlySelected.parameters).toEqual({
      path,
      max_needed: 1024,
    });
    expect(explicitlySelected.evidence_id).not.toBe(evidence.evidence_id);
    expect(evidence.normalized_result).toMatchObject({
      format: "elf32",
      byte_order: "big",
      machine: 8,
      dynamic: { runpath: { tokens: ["$ORIGIN"] } },
    });
    expect(
      (evidence.normalized_result as { needed: { name: string | null }[] })
        .needed[0]?.name,
    ).toBe("libstdc++.so.6");
    expect(evidence.subject?.identity).toMatchObject({
      kind: "file",
      architecture: "mips",
    });
  },
);

fileInspectionTest(
  "reports a stripped image from program headers without a disassembler session",
  async ({ client }) => {
    const root = await createTestTempDirectory(
      "rea-elf-dependencies-stripped-mcp-",
    );
    const path = join(root, "program");
    await writeFile(path, elfDependencyFixture({ stripped: true }));
    const response = await client.callTool({
      name: "inspect_elf_dependencies",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = dependenciesContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result).toMatchObject({
      coverage: { status: "complete" },
      needed: [
        { name: "libstdc++.so.6" },
        { name: "libm.so.6" },
        { name: "libc.so.6" },
      ],
    });
  },
);

fileInspectionTest(
  "names the dependency count budget that stopped an inspection",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-dependencies-limit-");
    const path = join(root, "program");
    await writeFile(path, elfDependencyFixture({ bits: 64, little: true }));
    const refused = parseMcpToolError(
      await client.callTool({
        name: "inspect_elf_dependencies",
        arguments: { path, max_needed: 1 },
      }),
    ).error;
    expect(refused).toMatchObject({
      code: "resource_constraint",
      remediation: {
        action: expect.stringContaining(
          "Pass a larger max_needed on the next inspect_elf_dependencies call",
        ),
      },
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_needed",
          effective_value: 1,
          unit: "count",
          minimum: 1,
          maximum: 1_048_576,
          default_value: 1024,
          applies_at: "next_call",
        },
      },
    });
    const refusedImports = parseMcpToolError(
      await client.callTool({
        name: "inspect_elf_dependencies",
        arguments: { path, max_imports: 1 },
      }),
    ).error;
    expect(refusedImports.details?.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_imports",
      effective_value: 1,
      unit: "count",
      minimum: 1,
      maximum: 4_194_304,
      default_value: 65536,
      applies_at: "next_call",
    });
    const refusedSymbols = parseMcpToolError(
      await client.callTool({
        name: "inspect_elf_dependencies",
        arguments: { path, max_dynamic_symbols: 1 },
      }),
    ).error;
    expect(refusedSymbols.details?.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_dynamic_symbols",
      effective_value: 1,
      unit: "count",
      minimum: 1,
      maximum: 4_194_304,
      default_value: 262144,
      required_value: 6,
      applies_at: "next_call",
    });
    const refusedFile = parseMcpToolError(
      await client.callTool({
        name: "inspect_elf_dependencies",
        arguments: { path, max_file_bytes: 64 },
      }),
    ).error;
    expect(refusedFile.details?.limit).toMatchObject({
      parameter: "max_file_bytes",
      effective_value: 64,
      default_value: 67108864,
    });
  },
);

fileInspectionTest(
  "continues retained ELF dependency pages at the byte budget",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-elf-dependency-page-");
    const path = join(root, "program");
    const count = 40;
    const prefix = `lib${"x".repeat(32 * 1024)}`;
    const names = Array.from({ length: count }, (_, i) => `${prefix}-${i}.so`);
    await writeFile(
      path,
      elfDependencyFixture({
        needed: ["skip.so", ...names],
      }),
    );
    const inspection = await client.callTool({
      name: "inspect_elf_dependencies",
      arguments: { path, detail: "summary" },
    });
    expect(inspection.isError, JSON.stringify(inspection.content)).not.toBe(
      true,
    );
    const evidence = dependenciesContract.outputSchema.parse(
      inspection.structuredContent,
    );
    const { parent_evidence_id } = evidence.normalized_result as {
      parent_evidence_id: string;
    };
    expect(parent_evidence_id).toMatch(/^ev_[0-9a-f]{64}$/u);
    const read = async (offset: number) => {
      const response = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent_evidence_id,
          },
          view: {
            kind: "elf-dependencies",
            collection: "needed",
            name_prefixes: ["lib"],
            fields: ["name"],
            limit: count,
            offset,
          },
        },
      });
      expect(response.isError).not.toBe(true);
      return (
        response.structuredContent as {
          normalized_result: {
            items: { name: string; source_index: number }[];
            coverage: { total: number; next_offset: number | null };
          };
        }
      ).normalized_result;
    };
    const first = await read(0);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(count);
    expect(first.coverage).toMatchObject({
      total: count,
      next_offset: first.items.length,
    });
    const last = await read(first.items.length);
    expect([...first.items, ...last.items]).toEqual(
      names.map((name, i) => ({ name, source_index: i + 1 })),
    );
    expect(last.coverage).toMatchObject({
      total: count,
      next_offset: null,
      exhausted: true,
    });
  },
);

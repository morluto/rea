import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { analysisRefusalRemediation } from "../../src/domain/analysisRefusal.js";
import { runWithAnalysisRefusalSpelling } from "../../src/domain/analysisRefusalSpelling.js";
import {
  peRichHeaderImage,
  RICH_FIXTURE_ENTRIES,
} from "../../src/native/pe/PeRichHeader.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks relative paths, --max-entries recovery below and above the ceiling, and agreement with a shared MCP call. MCP checks advertised hints, omitted versus explicit parameters in Evidence and relative-path refusal.
type BinaryDiagnosticsContract =
  (typeof BINARY_DIAGNOSTICS_TOOL_CONTRACTS)[number];
const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
  (
    candidate,
  ): candidate is Extract<
    BinaryDiagnosticsContract,
    { name: "inspect_pe_rich_header" }
  > => candidate.name === "inspect_pe_rich_header",
);
if (contract === undefined)
  throw new Error("Missing inspect_pe_rich_header contract");
const outputSchema = contract.outputSchema;

const report = (value: unknown) => outputSchema.parse(value).normalized_result;

cliTest(
  "reads the same Rich header through the CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-rich-cli-");
    const call = await cli.sharedMcpCall!();
    const path = join(root, "app.exe");
    const bytes = peRichHeaderImage({ plus: false });
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-rich-header", "app.exe", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const response = await call("inspect_pe_rich_header", { path });
    expect(response.isError).not.toBe(true);
    for (const value of [result.json, response.structuredContent]) {
      const parsed = report(value);
      expect(parsed.format).toBe("pe32");
      expect(parsed.rich_header).toMatchObject({
        state: "present",
        checksum: { matches: true },
        entries: RICH_FIXTURE_ENTRIES.map(({ productId, build, count }) => ({
          product_id: productId,
          build,
          count,
        })),
      });
    }
    expect(outputSchema.parse(result.json).subject?.local_path).toBe(path);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest("fails closed at the entry budget", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-pe-rich-budget-");
  const path = join(root, "app.exe");
  await writeFile(path, peRichHeaderImage());
  const result = await cli.run({
    arguments: ["inspect-pe-rich-header", path, "--max-entries", "2", "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_entries",
        cli_flag: "--max-entries",
        effective_value: 2,
        required_value: 3,
        unit: "count",
        minimum: 1,
        maximum: 65536,
        default_value: 1024,
        applies_at: "next_call",
      },
    },
    remediation: {
      action: expect.stringContaining("--max-entries"),
    },
  });
  const retried = await cli.run({
    arguments: ["inspect-pe-rich-header", path, "--max-entries", "3", "--json"],
  });
  expect(retried.exitCode, retried.stderr).toBe(0);
  expect(report(retried.json).rich_header.state).toBe("present");

  const overCeilingPath = join(root, "over-ceiling.exe");
  await writeFile(
    overCeilingPath,
    peRichHeaderImage({
      entries: Array.from({ length: 65537 }, (_, index) => ({
        productId: 0x0104,
        build: index & 0xffff,
        count: 1,
      })),
    }),
  );
  const overCeiling = await cli.run({
    arguments: ["inspect-pe-rich-header", overCeilingPath, "--json"],
  });
  expect(overCeiling.exitCode).toBe(1);
  const overCeilingLimit = {
    control_kind: "parameter",
    parameter: "max_entries",
    effective_value: 1024,
    default_value: 1024,
    required_value: 65537,
    unit: "count",
    minimum: 1,
    maximum: 65536,
    applies_at: "next_call",
  } as const;
  expect(overCeiling.json).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      limit: { ...overCeilingLimit, cli_flag: "--max-entries" },
    },
    remediation: {
      action: runWithAnalysisRefusalSpelling(
        {
          callerLifetime: "invocation",
          control: () => "--max-entries",
          call: () => "the next inspect-pe-rich-header run",
        },
        () =>
          analysisRefusalRemediation({
            kind: "adjustable_budget",
            operation: "inspect_pe_rich_header",
            budget: overCeilingLimit,
          }),
      ),
    },
  });
});

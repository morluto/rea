import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  regfHiveFixture,
  type RegfFixtureOptions,
} from "../../src/domain/windows/regfHive.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";

interface HiveCase {
  readonly name: string;
  readonly options: RegfFixtureOptions;
  readonly cut?: number;
  readonly coverage: "complete" | "unknown";
  readonly diagnostics: readonly string[];
  readonly bins: number;
}

const CASES: readonly HiveCase[] = [
  {
    name: "clean",
    options: { bins: [{}, {}] },
    coverage: "complete",
    diagnostics: [],
    bins: 2,
  },
  {
    name: "dirty",
    options: { primary: 12, secondary: 11 },
    coverage: "complete",
    diagnostics: ["dirty"],
    bins: 1,
  },
  {
    name: "checksum-mismatch",
    options: { checksum: 0xdead },
    coverage: "complete",
    diagnostics: ["checksum_mismatch"],
    bins: 1,
  },
  {
    name: "bad-second-bin",
    options: { bins: [{}, { signature: "xxxx" }, {}] },
    coverage: "unknown",
    diagnostics: ["bad_bin_signature"],
    bins: 1,
  },
  {
    name: "bad-cell",
    options: { bins: [{ cells: [{ size: 64, rawSize: 0 }] }, {}] },
    coverage: "unknown",
    diagnostics: ["bad_cell_size"],
    bins: 2,
  },
  {
    name: "truncated",
    options: { bins: [{}, {}, {}] },
    cut: 4096 * 3 + 300,
    coverage: "unknown",
    diagnostics: ["bins_past_end", "bad_bin_size"],
    bins: 2,
  },
];

const inventoryOf = (evidence: unknown) =>
  artifactInspectionResultSchema.parse(
    parseEvidence(evidence).normalized_result,
  ).substeps[0]!.evidence.normalized_result;

cliTest(
  "inspects registry hives identically through the compiled CLI and packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-regf-cli-");
    const call = await cli.sharedMcpCall!();
    try {
      for (const hive of CASES) {
        const path = join(root, hive.name);
        const bytes = regfHiveFixture(hive.options);
        const stored =
          hive.cut === undefined ? bytes : bytes.subarray(0, hive.cut);
        await writeFile(path, stored);

        const cliRun = await cli.run({
          arguments: ["inspect-artifact", path, "--json"],
        });
        expect(cliRun.exitCode, cliRun.stdout + cliRun.stderr).toBe(0);
        const fromCli = inventoryOf(cliRun.json);

        const opened = await call("open_binary", { path });
        expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
        expect(opened.structuredContent).toMatchObject({
          result: { kind: "archive", format: "regf-hive" },
        });
        const reply = await call("inspect_artifact", {});
        const fromMcp = evidenceResult(reply, artifactInspectionResultSchema)
          .substeps[0]!.evidence.normalized_result;
        await call("close_binary", {});

        expect(fromMcp, hive.name).toEqual(fromCli);
        expect(fromCli.coverage.status, hive.name).toBe(hive.coverage);
        const rootRow = fromCli.occurrences.find(
          (row) => row.logical_path === ".",
        );
        const metadata = rootRow?.format_metadata;
        if (metadata?.kind !== "regf-hive")
          throw new Error(`Expected registry hive metadata for ${hive.name}`);
        expect(
          metadata.diagnostics.map(({ kind }) => kind),
          hive.name,
        ).toEqual(hive.diagnostics);
        expect(metadata.bin_count, hive.name).toBe(hive.bins);
        expect(
          fromCli.occurrences.filter(
            (row) => row.format_metadata?.kind === "regf-hive-bin",
          ),
          hive.name,
        ).toHaveLength(hive.bins);
        expect((await readFile(path)).equals(stored), hive.name).toBe(true);
      }
    } finally {
      await call("close_binary", {}).catch(() => undefined);
    }
  },
);

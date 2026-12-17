import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  structuredRasterFixture,
  fgsRecordFixture,
} from "../fixtures/structuredRaster.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { DEFAULT_STRUCTURED_RASTER_GRAMMAR } from "../../src/domain/structuredRasterDiscovery.js";
cliTest.for(["flat", "fgs-records"] as const)(
  "runs configured structured discovery via CLI (%s)",
  async (profile, { cli }) => {
    const root = await createTestTempDirectory("rea-structured-cli-"),
      path = join(root, "bytes"),
      bytes =
        profile === "flat"
          ? structuredRasterFixture()
          : fgsRecordFixture(structuredRasterFixture());
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-structured-raster-candidates",
        path,
        "--profile",
        profile,
        "--grammar",
        JSON.stringify(DEFAULT_STRUCTURED_RASTER_GRAMMAR),
        "--resource-offset",
        "2",
        "--max-resources",
        "3",
        "--max-previews",
        "1",
        "--bits-per-pixel",
        "1",
        "--offset-units",
        "1",
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const evidence = contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_structured_raster_candidates",
    ).outputSchema.parse(result.json);
    expect(evidence.parameters).not.toHaveProperty("min_records");
    expect(evidence.normalized_result.resolved_controls).toBeDefined();
    expect(evidence.confidence).toBe("inferred");
    expect(evidence.normalized_result.projection).toMatchObject({
      resourceOffset: 2,
      returnedResources: 3,
      nextResourceOffset: 5,
      previews: 1,
    });
    expect(
      evidence.normalized_result.tables[0]?.resources[0]?.preview?.kind,
    ).toBe("index-only");
  },
);

cliTest(
  "explains a rejected candidate at its FGS logical address",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-structured-rejection-"),
      path = join(root, "fixture.dnl"),
      output = join(root, "out"),
      table = Buffer.alloc(96),
      logicalBase = 4096;
    for (let i = 0; i < 8; i++) {
      table.writeUInt16LE(5, i * 12);
      table.writeUInt16LE(8, i * 12 + 2);
      table.writeUInt16LE(8, i * 12 + 4);
      table.writeUInt32LE(i * 13, i * 12 + 8);
    }
    await writeFile(path, fgsRecordFixture(table, logicalBase));
    const shared = [
      path,
      "--profile",
      "fgs-records",
      "--grammar",
      JSON.stringify({
        ...DEFAULT_STRUCTURED_RASTER_GRAMMAR,
        scanAlignment: 12,
      }),
      "--bits-per-pixel",
      "1",
      "--offset-units",
      "1",
      "--json",
    ];
    const report = await cli.run({
      arguments: ["inspect-structured-raster-candidates", ...shared],
    });
    expect(report.exitCode, report.stdout + report.stderr).toBe(0);
    const { normalized_result: observation } = contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_structured_raster_candidates",
    ).outputSchema.parse(report.json);
    expect(observation.tables).toEqual([]);
    expect(observation.tableRejections).toEqual({
      counts: { noComparableOffsets: 0, sizeMismatch: 1 },
      examples: [
        {
          offset: logicalBase,
          recordCount: 8,
          reason: "size-mismatch",
          best: {
            format: 5,
            bitsPerPixel: 1,
            offsetUnit: 1,
            matches: 0,
            comparisons: 7,
          },
        },
      ],
    });
    const exported = await cli.run({
      arguments: [
        "export-structured-raster-resources",
        ...shared,
        "--expected-sha256",
        observation.artifact.sha256,
        "--output-directory",
        output,
      ],
    });
    expect(exported.exitCode, exported.stdout + exported.stderr).toBe(0);
    const manifest = JSON.parse(
      await readFile(join(output, "manifest.json"), "utf8"),
    );
    expect(manifest.discovery.tableRejections).toEqual(
      observation.tableRejections,
    );
  },
);

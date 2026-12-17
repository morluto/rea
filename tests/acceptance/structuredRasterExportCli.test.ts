import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { registryFixture } from "../fixtures/rasterRegistry.js";
import { fgsRecordFixture } from "../fixtures/structuredRaster.js";
import { cliTest } from "../support/cli/cliFixture.js";
const inspect = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_structured_raster_candidates",
);
const export_ = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "export_structured_raster_resources",
);
cliTest(
  "inspects family colors and exports full resources through public CLI controls",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-export-cli-");
    const path = join(root, "source.dnl"),
      output = join(root, "export"),
      fixture = registryFixture();
    await writeFile(path, fgsRecordFixture(fixture.bytes));
    const color = JSON.stringify({
      kind: "record12-lut-registry",
      theme_slot: 0,
      precision: "byte8",
      alpha: "opaque",
      sentinel: "disabled",
      rgb565_color_key: null,
    });
    const shared = [
      path,
      "--profile",
      "fgs-records",
      "--resource-family",
      "record12-lut-registry",
      "--color-policy",
      color,
    ];
    const observation = await cli.run({
      arguments: [
        "inspect-structured-raster-candidates",
        ...shared,
        "--max-previews",
        "1",
        "--json",
      ],
    });
    expect(observation.exitCode, observation.stdout + observation.stderr).toBe(
      0,
    );
    const before = inspect.outputSchema.parse(observation.json);
    expect(before.normalized_result.resourceFamily?.status).toBe("unique");
    expect(
      before.normalized_result.tables[0]?.resources[0]?.preview?.kind,
    ).toBe("profile-declared");
    const refused = await cli.run({
      arguments: [
        "export-structured-raster-resources",
        ...shared,
        "--expected-sha256",
        before.normalized_result.artifact.sha256,
        "--output-directory",
        output,
        "--max-output-bytes",
        "100",
        "--json",
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        limit: { parameter: "max_output_bytes", effective_value: 100 },
      },
    });
    await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    const result = await cli.run({
      arguments: [
        "export-structured-raster-resources",
        ...shared,
        "--expected-sha256",
        before.normalized_result.artifact.sha256,
        "--output-directory",
        output,
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const evidence = export_.outputSchema.parse(result.json);
    expect(evidence.parameters).not.toHaveProperty("formats");
    expect(evidence.normalized_result.exported).toBe(fixture.count);
    expect(evidence.normalized_result.delivery).toEqual({
      complete: fixture.count,
      partial: 0,
      raw_written: fixture.count,
      png_written: fixture.count,
    });
    expect(evidence.normalized_result.limits.output_bytes).toBe(
      256 * 1024 * 1024,
    );
    const manifest = await readFile(join(output, "manifest.json"));
    expect(sha256Hex(manifest)).toBe(
      evidence.normalized_result.manifest.sha256,
    );
    const partialOutput = join(root, "partial");
    const partial = await cli.run({
      arguments: [
        "export-structured-raster-resources",
        path,
        "--profile",
        "fgs-records",
        "--resource-family",
        "record12-lut-registry",
        "--color-policy",
        JSON.stringify({ ...JSON.parse(color), theme_slot: 255 }),
        "--expected-sha256",
        before.normalized_result.artifact.sha256,
        "--output-directory",
        partialOutput,
        "--json",
      ],
    });
    expect(partial.exitCode, partial.stdout + partial.stderr).toBe(0);
    const receipt = export_.outputSchema.parse(partial.json).normalized_result;
    expect(receipt.delivery).toEqual({
      complete: 0,
      partial: fixture.count,
      raw_written: fixture.count,
      png_written: 0,
    });
    const partialManifest = JSON.parse(
      await readFile(join(partialOutput, "manifest.json"), "utf8"),
    );
    expect(partialManifest.resources[0].missing_formats.png).toMatchObject({
      code: "palette_unavailable",
      theme_slot: 255,
    });
    expect((await readFile(path)).equals(fgsRecordFixture(fixture.bytes))).toBe(
      true,
    );
  },
);

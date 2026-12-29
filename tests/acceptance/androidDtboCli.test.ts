import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { DEFAULT_ANDROID_DTBO_READER_LIMITS } from "../../src/domain/artifactReaderLimits.js";
import { ANDROID_DTBO_MAGIC } from "../../src/domain/firmware/androidDtboFormat.js";
import { sampleAndroidDtboV0 } from "../fixtures/androidDtbo.js";

// distinct-adapter: CLI checks exit codes and the inspect-devicetree handoff. MCP retries in one session.
cliTest(
  "passes the extracted DTBO overlay to inspect-devicetree through the CLI",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-android-dtbo-cli-");
    const source = join(directory, "dtbo.img");
    await writeFile(source, sampleAndroidDtboV0().image);

    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const extractedResult = readTemporaryArtifactExtraction(extracted);
    expect(extractedResult.containment_verified).toBe(true);

    const firstOut = join(extractedResult.output_root, "dtbo-0.dtbo");
    const dtInspected = await cli.run({
      arguments: ["inspect-devicetree", firstOut, "--json"],
    });
    expect(dtInspected.exitCode, dtInspected.stdout + dtInspected.stderr).toBe(
      0,
    );
    expect(dtInspected.stdout).toContain("example,dtbo-overlay-a");
  },
);

cliTest(
  "admits a DTBO table past the default count with raised --artifact-limits",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-android-dtbo-v1-cli-");
    const defaultCount = DEFAULT_ANDROID_DTBO_READER_LIMITS.entry_count;
    const overCountSize = 32 + (defaultCount + 1) * 32;
    const overLimit = Buffer.alloc(overCountSize);
    overLimit.writeUInt32BE(ANDROID_DTBO_MAGIC, 0);
    overLimit.writeUInt32BE(overCountSize, 4);
    overLimit.writeUInt32BE(32, 8);
    overLimit.writeUInt32BE(32, 12);
    overLimit.writeUInt32BE(defaultCount + 1, 16);
    overLimit.writeUInt32BE(32, 20);
    for (let i = 0; i < defaultCount + 1; i++) {
      overLimit.writeUInt32BE(0, 32 + i * 32);
      overLimit.writeUInt32BE(overCountSize, 32 + i * 32 + 4);
    }
    const overLimitPath = join(directory, "over-limit.dtbo");
    await writeFile(overLimitPath, overLimit);

    const refused = await cli.run({
      arguments: ["inspect-artifact", overLimitPath, "--json"],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.json).toMatchObject({
      details: {
        reader_limit: {
          parameter: "artifact_limits.android_dtbo.entry_count",
          effective_value: defaultCount,
          unit: "count",
          required_value: defaultCount + 1,
          can_increase: true,
        },
      },
    });
    expect(refused.stderr + refused.stdout).toContain(
      "artifact_limits.android_dtbo.entry_count",
    );

    const admitted = await cli.run({
      arguments: [
        "inspect-artifact",
        overLimitPath,
        "--artifact-limits",
        JSON.stringify({ android_dtbo: { entry_count: defaultCount + 1 } }),
        "--json",
      ],
    });
    const { graph: admittedGraph } = readArtifactInspection(admitted);
    expect(admittedGraph.effective_limits?.android_dtbo?.entry_count).toBe(
      defaultCount + 1,
    );
  },
);

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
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

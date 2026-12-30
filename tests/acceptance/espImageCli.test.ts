import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { esp8266Image } from "../fixtures/espImage.js";
import { ESP8266_REFUSAL } from "../../src/domain/firmware/espImage.js";

cliTest(
  "reads an ESP8266 image through the CLI only when the caller names the chip",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-esp8266-cli-");
    const source = join(directory, "esp8266.bin");
    const bytes = esp8266Image();
    await writeFile(source, bytes);
    const refused = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(ESP8266_REFUSAL);
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--target-format",
        "esp8266-image",
        "--json",
      ],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("esp8266-image");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "esp8266-image", checksum: { status: "valid" } });
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--target-format",
        "esp8266-image",
        "--json",
      ],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(
      Buffer.compare(
        await readFile(join(result.output_root, "segment-01.bin")),
        bytes.subarray(56, 72),
      ),
    ).toBe(0);
  },
);

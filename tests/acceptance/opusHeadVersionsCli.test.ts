import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { oggOpusFixture } from "../../src/artifacts/mediaAsset/mediaAsset.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";

cliTest.for([0, 1, 2, 15, 16])(
  "checks OpusHead version %i through the compiled CLI",
  async (version, { cli }) => {
    const directory = await createTestTempDirectory("rea-opus-version-cli-");
    const source = join(directory, "audio.opus");
    await writeFile(source, oggOpusFixture(version));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    if (version >= 16) {
      expect(inspected.exitCode).not.toBe(0);
      expect(inspected.json).toMatchObject({
        code: "unsupported_target",
        details: { failure_kind: "malformed", format: "ogg-opus" },
      });
      return;
    }
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe("ogg-opus");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "ogg-opus",
      channel_count: 2,
      vendor: "test",
      extent_check: "consistent",
    });
    expect(
      graph.occurrences.some((row) => row.logical_path === "audio.bin"),
    ).toBe(true);
  },
);

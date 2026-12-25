import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  ubiImage,
  ubiLayoutPebs,
  ubiLebData,
} from "../../src/domain/firmware/ubiImage.fixture.js";

// distinct-adapter: CLI checks exit codes for a missing LEB. MCP checks summary and extraction in one session.
cliTest(
  "inventories a UBI volume with a missing LEB without extracting it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ubi-image-cli-gap-");
    const source = join(root, "gap.ubi");
    const bytes = ubiImage([
      ...ubiLayoutPebs([
        { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 4 },
      ]),
      { kind: "leb", volId: 0, lnum: 1, data: ubiLebData(0x31), sqnum: 2n },
    ]);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(
      graph.occurrences.find((row) => row.logical_path === "volumes/rootfs"),
    ).toMatchObject({
      hash_status: "unavailable",
      format_metadata: {
        missing_leb_count: 1,
        first_missing_leb: 0,
        extractable: false,
      },
    });

    const output = join(root, "extracted");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--output-root",
        output,
        "--json",
      ],
    });
    expect(extracted.exitCode).toBe(1);
    expect(extracted.json).toMatchObject({
      code: "artifact_operation_failed",
      category: "unavailable",
      details: {
        operation: "extract_artifact",
        reason: "unavailable",
        detail: expect.stringContaining("volumes/rootfs"),
      },
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

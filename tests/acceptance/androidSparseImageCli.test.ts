import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  MIXED_ANDROID_SPARSE_EXPANDED,
  mixedAndroidSparseImage,
  oneBlockFillAndroidSparseImage,
} from "../../src/domain/firmware/androidSparseImage.fixture.js";

// distinct-adapter: CLI checks exit codes and --artifact-limits. MCP retries in one open session.
cliTest(
  "reports unknown coverage for trailing bytes and extracts only the first sparse image",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-sparse-cli-");
    const source = join(root, "system.img");
    const trailing = oneBlockFillAndroidSparseImage(1);
    const bytes = Buffer.concat([mixedAndroidSparseImage(), trailing]);
    await writeFile(source, bytes);

    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("android-sparse-image");
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-sparse-image",
      trailing_bytes: trailing.length,
    });
    expect((await readFile(source)).equals(bytes)).toBe(true);

    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    expect(result.coverage.status).toBe("unknown");
    expect(
      (await readFile(join(result.output_root, "image.raw"))).equals(
        MIXED_ANDROID_SPARSE_EXPANDED,
      ),
    ).toBe(true);
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import {
  createTestTempFile,
  createTestTempDirectory,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { dxbcFixture } from "../domain/dxbc.fixture.js";

it("inventories and extracts all ten stored payloads including opaque vendor parts", async () => {
  const bytes = dxbcFixture();
  const inputPath = await createTestTempFile("rea-dxbc-", "shader.bin", bytes);
  const inventory = await scanCanonicalArtifactInventory(inputPath);
  expect(inventory.manifest.root_format).toBe("dxbc");
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
    kind: "dxbc",
    part_count: 10,
  });
  const parts = inventory.occurrences.filter((row) => row.logical_path !== ".");
  expect(parts).toHaveLength(10);
  expect(parts[8]).toMatchObject({
    logical_path: "part-8-PRIV.stored",
    source_location: { offset: 312, length: 64 },
    format_metadata: {
      kind: "dxbc-part",
      fourcc: "PRIV",
      known_name: "unknown",
    },
  });
  const result = await extractArtifact({
    inputPath,
    inputFormat: "dxbc",
    outputRoot: join(await createTestTempDirectory("rea-dxbc-out-"), "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope: closedAfterTest(new ArtifactResourceScope()),
  });
  for (const part of parts) {
    const { offset, length } = part.source_location!;
    expect(
      (await readFile(join(result.output_root, part.logical_path))).equals(
        bytes.subarray(offset, offset + length),
      ),
    ).toBe(true);
  }
});
it("keeps other parts when an extent cannot be served", async () => {
  const bytes = dxbcFixture();
  bytes.writeUInt32LE(129, 380);
  const snapshot = await scanCanonicalArtifactInventory(
    await createTestTempFile("rea-dxbc-", "broken.dxbc", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.occurrences).toHaveLength(10);
  expect(snapshot.occurrences.at(-1)?.format_metadata).toMatchObject({
    fourcc: "PRIV",
  });
});

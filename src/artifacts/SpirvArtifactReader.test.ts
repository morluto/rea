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
import { spirvFixture } from "../domain/spirv.fixture.js";

it("extracts the stored big-endian instruction stream without conversion", async () => {
  const bytes = spirvFixture("big");
  const inputPath = await createTestTempFile("rea-spirv-", "module.bin", bytes);
  const inventory = await scanCanonicalArtifactInventory(inputPath);
  expect(inventory.manifest.root_format).toBe("spirv");
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
    kind: "spirv",
    endianness: "big",
    bound: 12980,
  });
  expect(inventory.occurrences[1]).toMatchObject({
    logical_path: "instructions.bin",
    source_location: { offset: 20, length: bytes.length - 20 },
    format_metadata: {
      kind: "spirv-instructions",
      examined_words: (bytes.length - 20) / 4,
    },
  });
  const result = await extractArtifact({
    inputPath,
    inputFormat: "spirv",
    outputRoot: join(await createTestTempDirectory("rea-spirv-out-"), "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope: closedAfterTest(new ArtifactResourceScope()),
  });
  expect(
    (await readFile(join(result.output_root, "instructions.bin"))).equals(
      bytes.subarray(20),
    ),
  ).toBe(true);
});
it("reports unknown coverage and retains earlier facts after a short instruction", async () => {
  const bytes = spirvFixture().subarray(0, -1);
  const snapshot = await scanCanonicalArtifactInventory(
    await createTestTempFile("rea-spirv-", "broken.spv", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.occurrences[0]?.format_metadata).toMatchObject({
    entry_points: [{ name: "main" }],
  });
  expect(snapshot.occurrences[1]?.source_location).toEqual({
    offset: 20,
    length: bytes.length - 20,
  });
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { flatL2, emptyIP } from "../domain/faissFlatIndex.fixture.js";
import { faissFlatMetadataSchema } from "../domain/formatMetadata/faissFlatMetadata.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { FaissFlatArtifactReader } from "./FaissFlatArtifactReader.js";

const writeIndex = async (bytes: Buffer) => {
  const path = join(await createTestTempDirectory("rea-faiss-"), "vectors.bin");
  await writeFile(path, bytes);
  return path;
};

it("inventories a FAISS index as one root without vector members", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeIndex(flatL2()),
  );
  expect(snapshot.manifest.root_format).toBe("faiss-flat");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.occurrences).toHaveLength(1);
  expect(snapshot.occurrences[0]).toMatchObject({
    logical_path: ".",
    artifact_format: "faiss-flat",
    format_metadata: {
      kind: "faiss-flat",
      tag: "IxF2",
      index_type: "IndexFlatL2",
      dimensions: 3,
      vector_count: 2,
      is_trained: true,
      metric: "squared-l2",
      metric_type: 1,
      float_count: 6,
      payload_offset: 45,
      payload_bytes: 24,
    },
  });
  expect(snapshot.limitations).toContainEqual(
    expect.stringContaining("does not decode vectors"),
  );
});

it("confines observation to the header on the admitted descriptor", async () => {
  const path = await writeIndex(flatL2());
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new FaissFlatArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    expect(await reader.entries()[Symbol.asyncIterator]().next()).toMatchObject(
      { done: true },
    );
    expect(reads).toHaveBeenCalledExactlyOnceWith(expect.any(Buffer), 0, 45, 0);
  } finally {
    reads.mockRestore();
    try {
      await reader.close();
    } finally {
      await admitted.handle.close();
    }
  }
  expect(reader.formatMetadata()).toBeUndefined();
});

it("keeps empty IP metadata consistent across serialization", async () => {
  const reader = closedAfterTest(
    new FaissFlatArtifactReader(await writeIndex(emptyIP())),
  );
  expect(await reader.entries()[Symbol.asyncIterator]().next()).toMatchObject({
    done: true,
  });
  const metadata = faissFlatMetadataSchema.parse(reader.formatMetadata());
  expect(metadata).toMatchObject({
    index_type: "IndexFlatIP",
    metric: "inner-product",
    vector_count: 0,
    payload_bytes: 0,
  });
  for (const change of [
    { metric_type: 1 },
    { tag: "IxF2" },
    { vector_count: 1 },
    { payload_bytes: 4 },
    { vectors: [] },
  ]) {
    expect(
      faissFlatMetadataSchema.safeParse({ ...metadata, ...change }).success,
    ).toBe(false);
  }
});

it.each([
  ["truncated", flatL2().subarray(0, 68), "payload", 45],
  ["malformed", Buffer.concat([flatL2(), Buffer.alloc(1)]), "payload", 69],
] as const)(
  "preserves %s failures without publishing partial metadata",
  async (reason, bytes, field, offset) => {
    const reader = closedAfterTest(
      new FaissFlatArtifactReader(await writeIndex(bytes)),
    );
    await expect(
      reader.entries()[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      reason,
      parseFailure: { field, offset, format: "faiss-flat" },
    });
    expect(reader.formatMetadata()).toBeUndefined();
  },
);

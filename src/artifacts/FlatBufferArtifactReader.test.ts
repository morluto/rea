import { expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { flatbufferMetadataSchema } from "../domain/formatMetadata/flatbufferMetadata.js";
import {
  flatBufferFixture,
  type FlatBufferFixtureField,
} from "../domain/flatbuffer/flatbuffer.fixture.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { FlatBufferArtifactReader } from "./FlatBufferArtifactReader.js";

const writeFixture = async (
  bytes: Buffer,
  name = "model.tflite",
): Promise<string> => {
  const directory = await createTestTempDirectory("rea-flatbuffer-");
  const path = join(directory, name);
  await writeFile(path, bytes);
  return path;
};

it("inventories a FlatBuffer file as flatbuffer end to end", async () => {
  const bytes = flatBufferFixture({
    identifier: "TFL3",
    fields: [
      { kind: "string", value: "hello" },
      { kind: "scalar-vector", values: [1, 2, 3] },
      { kind: "table", fields: [{ kind: "scalar", value: 7 }] },
    ],
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFixture(bytes),
  );
  expect(snapshot.manifest.root_format).toBe("flatbuffer");
  expect(snapshot.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    artifact_kind: "container",
    artifact_format: "flatbuffer",
    format_metadata: {
      kind: "flatbuffer",
      file_bytes: bytes.length,
      file_identifier: "TFL3",
      root_offset: bytes.readUInt32LE(0),
      truncated: false,
    },
  });
  const metadata = flatbufferMetadataSchema.parse(root?.format_metadata);
  expect(metadata.tables.map((table) => table.path)).toEqual([
    "root",
    "root.field[2]",
  ]);
  expect(metadata.tables[0]!.fields[0]).toMatchObject({
    kind: "string",
    length: 5,
    preview: "hello",
  });
  expect(
    snapshot.limitations.some((limitation) =>
      limitation.startsWith("FlatBuffer inspection is schema-less"),
    ),
  ).toBe(true);
});

it("publishes bounded metadata from the reader and declares its limitations", async () => {
  const reader = new FlatBufferArtifactReader(
    await writeFixture(
      flatBufferFixture({
        identifier: "TFL3",
        fields: [{ kind: "string", value: "hello" }],
      }),
    ),
  );
  try {
    const limitations: string[] = [];
    for await (const _entry of reader.entries(undefined, {
      onCoverage: (coverage) => {
        limitations.push(...coverage.limitations);
      },
    }))
      continue;
    expect(limitations.length).toBeGreaterThan(0);
    expect(reader.formatMetadata()).toMatchObject({
      kind: "flatbuffer",
      file_identifier: "TFL3",
      string_count: 1,
    });
  } finally {
    await reader.close();
  }
});

it("rejects a truncated FlatBuffer file with a typed failure", async () => {
  const bytes = flatBufferFixture({ identifier: "TFL3" }).subarray(0, 12);
  const reader = new FlatBufferArtifactReader(
    await writeFixture(bytes, "broken.bin"),
  );
  try {
    const consume = async (): Promise<void> => {
      for await (const _entry of reader.entries()) continue;
    };
    await expect(consume()).rejects.toMatchObject({ reason: "truncated" });
    expect(reader.formatMetadata()).toBeUndefined();
  } finally {
    await reader.close();
  }
});

it("rejects bytes that do not hold a valid FlatBuffer root table", async () => {
  await expect(
    scanCanonicalArtifactInventory(
      await writeFixture(Buffer.alloc(32, 0xff), "random.bin"),
    ),
  ).resolves.toMatchObject({
    manifest: { root_format: expect.not.stringMatching("^flatbuffer$") },
  });
});

it("reads a FlatBuffer without a file identifier", async () => {
  const bytes = flatBufferFixture({
    fields: [{ kind: "string", value: "plain" }],
  });
  const path = await writeFixture(bytes, "plain.bin");
  const reader = new FlatBufferArtifactReader(path);
  try {
    for await (const _entry of reader.entries()) continue;
    expect(reader.formatMetadata()).toMatchObject({
      kind: "flatbuffer",
      file_identifier: null,
      string_count: 1,
    });
  } finally {
    await reader.close();
  }
});

it("publishes a sparse table whose only present field is at slot 256", async () => {
  const fields: FlatBufferFixtureField[] = Array.from({ length: 256 }, () => ({
    kind: "absent" as const,
  }));
  fields.push({ kind: "scalar", value: 7 });
  const reader = new FlatBufferArtifactReader(
    await writeFixture(
      flatBufferFixture({ identifier: "TFL3", fields }),
      "sparse.bin",
    ),
  );
  try {
    for await (const _entry of reader.entries()) continue;
    const metadata = flatbufferMetadataSchema.parse(reader.formatMetadata());
    expect(metadata.tables[0]!.fields).toEqual([
      expect.objectContaining({ slot: 256, kind: "scalar" }),
    ]);
  } finally {
    await reader.close();
  }
});

it("inventories a FlatBuffer whose root table lies beyond the initial probe", async () => {
  const base = flatBufferFixture({
    identifier: "TFL3",
    fields: [{ kind: "string", value: "far" }],
  });
  const padding = 9000;
  const bytes = Buffer.concat([
    base.subarray(0, 8),
    Buffer.alloc(padding),
    base.subarray(8),
  ]);
  bytes.writeUInt32LE(base.readUInt32LE(0) + padding, 0);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeFixture(bytes, "far.tflite"),
  );
  expect(snapshot.manifest.root_format).toBe("flatbuffer");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    artifact_format: "flatbuffer",
    format_metadata: {
      kind: "flatbuffer",
      root_offset: bytes.readUInt32LE(0),
    },
  });
});

import { readArtifactEntries } from "../../../tests/fixtures/artifactEntries.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import { GpuAssetArtifactReader } from "./GpuAssetArtifactReader.js";

const write = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-dds-magic-only-", name, bytes);

const read = async (bytes: Buffer) =>
  readArtifactEntries(
    new GpuAssetArtifactReader(await write("magic-only.dds", bytes), "dds"),
  );

it("claims a DDS magic-only header and resolves the file as DDS", async () => {
  const bytes = Buffer.from("DDS ", "latin1");
  expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
    state: "recognized",
    format: "dds",
  });
  const path = await write("magic-only.bin", bytes);
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { format: "dds" },
  });
});

it("requires the DDS header size when the complete field is available", () => {
  const bytes = Buffer.alloc(8);
  bytes.write("DDS ", "latin1");
  bytes.writeUInt32LE(123, 4);
  expect(recognizeArtifactFormat(recognitionInput(bytes))).not.toMatchObject({
    state: "recognized",
    format: "dds",
  });
});

it("reports a DDS magic-only header as truncated", async () => {
  await expect(read(Buffer.from("DDS ", "latin1"))).rejects.toMatchObject({
    parseFailure: {
      kind: "truncated",
      format: "dds",
      offset: 4,
      extent: { availableBytes: 4, requiredBytes: 128 },
    },
  });
});

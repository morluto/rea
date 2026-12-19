import { expect, it } from "vitest";

import { inventoryArtifact } from "../../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../../domain/artifactFormatRecognition.js";

const write = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-gpu-asset-cut-magic-", "cut.bin", bytes);

it.each([
  ["dds", 2, "DDS ", 0, 128],
  ["dds", 3, "DDS ", 0, 128],
  ["glb", 2, "glTF", 0, 12],
  ["glb", 3, "glTF", 0, 12],
] as const)(
  "reports a %s file cut to %i magic bytes as a truncated header",
  async (format, length, magic, offset, requiredBytes) => {
    const bytes = Buffer.from(magic, "latin1").subarray(0, length);
    expect(
      recognizeArtifactFormat({
        prefix: bytes,
        fileSize: length,
        espFlashLayout: false,
      }),
    ).toMatchObject({ state: "recognized", format });
    const path = await write(bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format,
        detail: `${format.toUpperCase()} header is cut off`,
        offset,
        extent: { availableBytes: length, requiredBytes },
      },
    });
  },
);

it.each([
  ["DDS ", 1],
  ["DDS ", 2],
  ["DDS ", 3],
  ["glTF", 1],
  ["glTF", 2],
  ["glTF", 3],
] as const)(
  "keeps a %s magic prefix of %i bytes in a larger file out of the format",
  (magic, length) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from(magic, "latin1").subarray(0, length),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);

it.each([
  ["a lone DDS magic byte", "D"],
  ["a short file that leaves the DDS magic", "DDX"],
  ["a longer file that leaves the DDS magic", "DDSX\0\0\0\0"],
  ["a lone GLB magic byte", "g"],
  ["a short file that leaves the GLB magic", "glX"],
  ["a longer file that leaves the GLB magic", "glTX\0\0\0\0"],
])("does not recognize %s as a GPU asset", async (_, text) => {
  const target = await parseBinaryTarget(
    await write(Buffer.from(text, "latin1")),
  );
  expect(target.ok && ["dds", "glb"].includes(target.value.format)).toBe(false);
});

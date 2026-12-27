import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_SWF_READER_LIMITS } from "../../../src/domain/artifactReaderLimits.js";
import { createSwfDecoder } from "../../../src/domain/swfMovie.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { swfMovie, swfTag } from "../../fixtures/swfMovie.js";
import { sha256 } from "../../support/sha256.js";

const liblzma = Buffer.from(
  "5a57530d16000000180000005d00001000001b328b8a8420661a426e64896281d5eca3ffffcc720000",
  "hex",
);
const tags = [swfTag(12, Buffer.of(7, 0))];
const read = async (bytes: Buffer) => {
  const path = join(
    await createTestTempDirectory("rea-swf-lzma-"),
    "movie.swf",
  );
  await writeFile(path, bytes);
  return inventoryArtifact(path);
};

it.each([
  ["liblzma with end marker", liblzma],
  ["known size", swfMovie(tags, "ZWS")],
] as const)("decodes a ZWS movie from %s", async (_, bytes) => {
  const movie = await read(bytes);
  expect(movie.manifest.root_sha256).toBe(sha256(bytes));
  expect(movie.occurrences[0]?.format_metadata).toMatchObject({
    signature: "ZWS",
    normalized_bytes: 22,
    normalized_sha256: sha256(swfMovie(tags)),
  });
  expect(movie.occurrences[1]).toMatchObject({
    logical_path: "scripts/1.avm1",
    source_location: null,
    format_metadata: {
      normalized_payload_offset: 18,
      reconstruction: { status: "inferred", source: "stop();" },
    },
  });
});

it.each([8, 11, 12, 16, 17, 21, liblzma.length - 1])(
  "reports the next required extent after %i bytes",
  async (length) => {
    await expect(read(liblzma.subarray(0, length))).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "swf",
        extent: {
          availableBytes: length,
          requiredBytes: length < 12 ? 12 : liblzma.length,
        },
      },
    });
  },
);

it.each([
  [3, 12],
  [4, 21],
  [4, 23],
  [8, 23],
  [12, 225],
  [17, 1],
] as const)("rejects a bad ZWS field at %i with byte %i", async (at, value) => {
  const bytes = Buffer.from(liblzma);
  bytes[at] = value;
  await expect(read(bytes)).rejects.toMatchObject({ reason: "malformed" });
});

it.each([true, false])(
  "refuses trailing bytes even if counted by the header (%s)",
  async (counted) => {
    const data = Buffer.concat([liblzma, Buffer.of(1, 2, 3, 4)]);
    if (counted) data.writeUInt32LE(data.length - 17, 8);
    await expect(read(data)).rejects.toMatchObject({ reason: "malformed" });
  },
);

it("enforces the body expansion limit before starting LZMA", () => {
  const decoder = createSwfDecoder(
    liblzma.length,
    DEFAULT_SWF_READER_LIMITS,
    13,
  );
  if (!decoder.ok) throw new Error(decoder.error.message);
  expect(decoder.value.write(liblzma).ok).toBe(true);
  expect(decoder.value.finish()).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      boundary: "memory",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        required: 14,
        effective: 13,
      },
    },
  });
});

it("refuses an oversized declared movie before reporting a missing LZMA header", () => {
  const data = Buffer.from(liblzma.subarray(0, 8));
  data.writeUInt32LE(0xffffffff, 4);
  const decoder = createSwfDecoder(data.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) throw new Error(decoder.error.message);
  expect(decoder.value.write(data).ok).toBe(true);
  expect(decoder.value.finish()).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      readerLimit: {
        parameter: "artifact_limits.swf.movie_bytes",
        required: 0xffffffff,
      },
    },
  });
});

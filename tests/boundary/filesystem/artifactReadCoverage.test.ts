import { open, type FileHandle } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { artifactFileByteSource } from "../../../src/artifacts/ArtifactFileRange.js";
import { DenoStandaloneArtifactReader } from "../../../src/artifacts/DenoStandaloneArtifactReader.js";
import {
  buildDenoSection,
  denoElf,
  DENO_FIXTURE_SECTION_MAGIC,
} from "../../../src/artifacts/deno/DenoStandalone.fixture.js";
import { locateDenoStandalone } from "../../../src/artifacts/deno/DenoStandaloneLocation.js";
import { FitArtifactReader } from "../../../src/artifacts/FitArtifactReader.js";
import {
  FIT_EXTERNAL,
  FIT_KERNEL,
} from "../../../src/artifacts/fit/FitImage.fixture.js";
import { InesArtifactReader } from "../../../src/artifacts/InesArtifactReader.js";
import { FDT_MAX_HEADER_BYTES } from "../../../src/domain/firmware/devicetreeHeader.js";
import { uint32LE } from "../../../src/native/BinaryInteger.fixture.js";
import type { ArtifactReader } from "../../../src/resources/ArtifactReader.js";
import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../fixtures/artifactEntries.js";
import { inesFixture } from "../../fixtures/ines.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

const expectIncompleteRead = async (
  handle: FileHandle,
  reader: ArtifactReader,
  start: number,
  expected: number,
) => {
  const nativeRead = handle.read.bind(handle);
  const read = vi.spyOn(handle, "read").mockImplementation(((
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | bigint,
  ) => {
    if (Number(position) === start && length === expected)
      return nativeRead(buffer, offset, 1, position);
    if (Number(position) === start + 1 && length === expected - 1)
      return Promise.resolve({ bytesRead: 0, buffer });
    return nativeRead(buffer, offset, length, position);
  }) as typeof handle.read);
  try {
    await expect(collectEntriesWithCoverage(reader)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
      message: expect.stringContaining(
        `byte offset ${String(start)} returned 1 byte instead of ${String(expected)}`,
      ),
    });
  } finally {
    read.mockRestore();
  }
};
const payload = FIT_EXTERNAL.indexOf(FIT_KERNEL);

it.each([
  ["ines", 0, 16, "fail"],
  ["fit", 0, FDT_MAX_HEADER_BYTES, "fail"],
  ["fit", 0, FIT_EXTERNAL.readUInt32BE(4), "fail"],
  ["fit", payload, FIT_KERNEL.length, "fail"],
  ["fit", payload, FIT_KERNEL.length, "record-and-continue"],
] as const)(
  "rejects an incomplete %s read at %i for %i bytes under %s",
  async (format, start, expected, policy) => {
    const cartridge = format === "ines";
    const path = await createTestTempFile(
      "rea-read-coverage-",
      cartridge ? "game.nes" : "image.itb",
      cartridge ? inesFixture() : FIT_EXTERNAL,
    );
    const handle = closedAfterTest(await open(path, "r"));
    const source = { handle, initial: await handle.stat() };
    const reader = closedAfterTest(
      cartridge
        ? new InesArtifactReader(path, source)
        : new FitArtifactReader(path, source, policy),
    );
    await expectIncompleteRead(handle, reader, start, expected);
  },
);

it.each(["marker", "metadata", "redirects"] as const)(
  "checks the absolute range of an incomplete Deno %s read",
  async (field) => {
    const metadataBytes = Buffer.from('{"entrypoint_key":"main.ts"}');
    const redirects = [
      { from: 0x1234, to: 0 },
      { from: 0x5678, to: 0 },
    ];
    const section = buildDenoSection({ metadataBytes, redirects });
    const path = await createTestTempFile(
      "rea-deno-coverage-",
      "app",
      denoElf(section),
    );
    const handle = closedAfterTest(await open(path, "r"));
    const source = { handle, initial: await handle.stat() };
    const probe = await locateDenoStandalone(
      artifactFileByteSource(handle, source.initial.size),
    );
    if (!("location" in probe)) throw new Error("Missing Deno section");
    const reader = closedAfterTest(
      new DenoStandaloneArtifactReader(path, {
        kind: "deno-standalone",
        source,
        probe,
      }),
    );
    const fields = {
      marker: DENO_FIXTURE_SECTION_MAGIC,
      metadata: metadataBytes,
      redirects: Buffer.concat(
        redirects.flatMap(({ from, to }) => [uint32LE(from), uint32LE(to)]),
      ),
    };
    const data = fields[field];
    const offset = section.indexOf(data);
    expect(offset).toBeGreaterThanOrEqual(0);
    await expectIncompleteRead(
      handle,
      reader,
      probe.location.offset + offset,
      data.length,
    );
    expect(reader.formatMetadata()).toBeUndefined();
    expect((await collectEntries(reader)).map((entry) => entry.path)).toContain(
      "main.ts",
    );
  },
);

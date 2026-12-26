import { open } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { FitArtifactReader } from "../../../src/artifacts/FitArtifactReader.js";
import {
  FIT_EXTERNAL,
  FIT_KERNEL,
} from "../../../src/artifacts/fit/FitImage.fixture.js";
import { InesArtifactReader } from "../../../src/artifacts/InesArtifactReader.js";
import { FDT_MAX_HEADER_BYTES } from "../../../src/domain/firmware/devicetreeHeader.js";
import { collectEntriesWithCoverage } from "../../fixtures/artifactEntries.js";
import { inesFixture } from "../../fixtures/ines.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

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
  },
);

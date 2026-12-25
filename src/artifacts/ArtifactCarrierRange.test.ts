import { bufferByteSource } from "../domain/byteSource.js";
import { expect, it } from "vitest";

import {
  hashArtifactRange,
  readArtifactRange,
} from "./ArtifactCarrierRange.js";

it("reports a range past the measured file as outside it", async () => {
  const carrier = {
    source: bufferByteSource(Buffer.alloc(8)),
    signal: undefined,
  };
  await expect(readArtifactRange(carrier, 4, 8)).resolves.toBeUndefined();
  await expect(hashArtifactRange(carrier, 4, 8)).resolves.toBeUndefined();
});

it("reports a short read inside the measured file as a changed file", async () => {
  const carrier = {
    source: { ...bufferByteSource(Buffer.alloc(4)), size: 16 },
    signal: undefined,
  };
  for (const read of [
    readArtifactRange(carrier, 0, 16),
    hashArtifactRange(carrier, 0, 16),
  ])
    await expect(read).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
      message:
        "Artifact carrier read at byte offset 0 returned 4 bytes instead of 16.",
    });
});

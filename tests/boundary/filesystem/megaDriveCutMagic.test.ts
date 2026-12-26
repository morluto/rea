import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from("SEGA", "latin1");

const withMagic = (magic: Buffer): Buffer => {
  const bytes = Buffer.alloc(0x100 + magic.length);
  magic.copy(bytes, 0x100);
  return bytes;
};

it.each([1, 2, 3])(
  "reports a Mega Drive ROM cut after %s SEGA magic bytes as truncated",
  async (availableBytes) => {
    const bytes = withMagic(MAGIC.subarray(0, availableBytes));
    expect(classifyArtifactBytesAtPath("game.md", bytes).format).toBe(
      "mega-drive-rom",
    );
    const path = await createTestTempFile(
      "rea-mega-drive-cut-magic-",
      "game.md",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "mega-drive-rom",
        extent: { availableBytes: bytes.length, requiredBytes: 512 },
      },
    });
  },
);

it("keeps files that diverge from or end before the SEGA magic unrecognized", () => {
  const divergent = Buffer.alloc(0x102);
  divergent.write("SE", 0x100, "latin1");
  divergent[0x101] = 0x58;
  expect(classifyArtifactBytesAtPath("game.md", divergent).format).toBe("file");
  expect(
    classifyArtifactBytesAtPath("game.md", Buffer.alloc(0x100)).format,
  ).toBe("file");
});

it.each([1, 2, 3])(
  "keeps a %s-byte SEGA magic prefix of a larger file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: withMagic(MAGIC.subarray(0, prefixBytes)),
        fileSize: 0x200,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);

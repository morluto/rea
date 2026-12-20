import { expect, it } from "vitest";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from([0x67, 0x44, 0x6c, 0x61]);

const withMagicAt = (offset: number, magic: Buffer, trailing = 0): Buffer => {
  const bytes = Buffer.alloc(offset + magic.length + trailing);
  magic.copy(bytes, offset);
  return bytes;
};

it.each([
  { label: "raw geometry", offset: 0, field: "image", requiredBytes: 4 },
  {
    label: "partition geometry",
    offset: 4096,
    field: "geometry",
    requiredBytes: 52,
  },
])(
  "reports a $label cut inside its magic as truncated",
  async ({ offset, field, requiredBytes }) => {
    for (const availableBytes of [1, 2, 3]) {
      const bytes = withMagicAt(offset, MAGIC.subarray(0, availableBytes));
      if (offset === 0 && availableBytes === 1) {
        // A single "g" is the established GLB cut-magic prefix and wins first.
        expect(classifyArtifactBytesAtPath("super.img", bytes)).toEqual({
          kind: "container",
          format: "glb",
        });
        continue;
      }
      expect(classifyArtifactBytesAtPath("super.img", bytes)).toEqual({
        kind: "container",
        format: "android-super-image",
      });
      const path = await createTestTempFile(
        "rea-android-super-cut-magic-",
        "super.img",
        bytes,
      );
      await expect(inventoryArtifact(path)).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format: "android-super-image",
          offset,
          field,
          extent: { availableBytes, requiredBytes },
        },
      });
    }
  },
);

it("keeps empty, diverging and continuing files unrecognized", () => {
  expect(classifyArtifactBytesAtPath("super.img", Buffer.alloc(0)).format).toBe(
    "file",
  );
  expect(
    classifyArtifactBytesAtPath(
      "super.img",
      withMagicAt(4096, Buffer.from([0x67, 0x44, 0x6c, 0x62])),
    ).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath(
      "super.img",
      withMagicAt(4096, MAGIC.subarray(0, 3), 1),
    ).format,
  ).toBe("file");
});

import { describe, expect, it } from "vitest";

import { ANDROID_SUPER_INVENTORY_SCOPE } from "../domain/firmware/androidSuperImage.js";
import { androidSuperFixture } from "../../tests/fixtures/androidSuperImage.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

const inventory = async (bytes: Buffer) =>
  inventoryArtifact(
    await createTestTempFile("rea-android-super-coverage-", "super.img", bytes),
  );

const partitionRows = (graph: Awaited<ReturnType<typeof inventory>>) =>
  graph.occurrences
    .filter((row) => row.logical_path !== "")
    .map(({ logical_path, source_location, format_metadata }) => ({
      logical_path,
      source_location,
      format_metadata,
    }));

describe("Android super image coverage", () => {
  it.each([
    ["raw", 65536],
    ["split", 40960],
  ] as const)(
    "reports bytes after a %s image's %i-byte device as unknown coverage",
    async (layout, deviceBytes) => {
      const original = androidSuperFixture(layout);
      expect(original.length).toBe(deviceBytes);
      const control = await inventory(original);
      expect(control.coverage.status).toBe("complete");
      expect(control.limitations).toEqual([ANDROID_SUPER_INVENTORY_SCOPE]);

      for (const tail of [Buffer.alloc(16, 0x5a), Buffer.alloc(16)]) {
        const graph = await inventory(Buffer.concat([original, tail]));
        expect(graph.manifest.root_format).toBe("android-super-image");
        expect(partitionRows(graph)).toEqual(partitionRows(control));
        expect(graph.coverage.status).toBe("unknown");
        expect(graph.limitations).toEqual([
          ANDROID_SUPER_INVENTORY_SCOPE,
          `16 byte(s) follow the ${String(deviceBytes)}-byte Android super block device declared by the metadata, the first at offset ${String(deviceBytes)}, and were not examined.`,
        ]);
      }
    },
  );

  it("reports bytes after a template image's metadata as unknown coverage", async () => {
    const original = androidSuperFixture("template");
    expect(original.length).toBe(4640);
    const control = await inventory(original);
    expect(control.coverage.status).toBe("complete");
    expect(control.limitations).toEqual([ANDROID_SUPER_INVENTORY_SCOPE]);

    for (const tail of [Buffer.alloc(16, 0x5a), Buffer.alloc(16)]) {
      const graph = await inventory(Buffer.concat([original, tail]));
      expect(graph.manifest.root_format).toBe("android-super-image");
      expect(partitionRows(graph)).toEqual(partitionRows(control));
      expect(graph.coverage.status).toBe("unknown");
      expect(graph.limitations).toEqual([
        ANDROID_SUPER_INVENTORY_SCOPE,
        "16 byte(s) follow the 4640-byte Android super template metadata, the first at offset 4640, and were not examined.",
      ]);
    }
  });

  it.each([
    ["template", 52, "geometry padding"],
    ["raw", 4096 + 52, "geometry padding"],
    ["raw", 0, "reserved area"],
  ] as const)(
    "reports nonzero bytes in a %s image at offset %i (%s) as unknown coverage",
    async (layout, offset, region) => {
      const original = androidSuperFixture(layout);
      const control = await inventory(original);
      expect(control.coverage.status).toBe("complete");
      expect(control.limitations).toEqual([ANDROID_SUPER_INVENTORY_SCOPE]);

      const bytes = Buffer.from(original);
      bytes.write("HIDDEN", offset, "ascii");
      const graph = await inventory(bytes);
      expect(graph.manifest.root_format).toBe("android-super-image");
      expect(partitionRows(graph)).toEqual(partitionRows(control));
      expect(graph.coverage.status).toBe("unknown");
      expect(graph.limitations).toEqual([
        ANDROID_SUPER_INVENTORY_SCOPE,
        `6 nonzero byte(s) in the Android super ${region}, the first at offset ${String(offset)}, were not interpreted.`,
      ]);
    },
  );
});

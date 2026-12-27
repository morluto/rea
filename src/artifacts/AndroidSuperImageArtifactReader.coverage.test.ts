import { assert, describe, expect, it } from "vitest";

import { ANDROID_SUPER_INVENTORY_SCOPE } from "../domain/firmware/androidSuperImage.js";
import {
  androidSuperFixture,
  rehashSuperMetadata,
} from "../../tests/fixtures/androidSuperImage.js";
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

const rawWithExpandedHeaders = () => {
  const bytes = androidSuperFixture("raw");
  for (const offset of [12288, 20480]) {
    const tablesSize = bytes.readUInt32LE(offset + 44);
    bytes.copyWithin(offset + 256, offset + 128, offset + 128 + tablesSize);
    bytes.fill(0, offset + 128, offset + 256);
    bytes.writeUInt16LE(2, offset + 6);
    bytes.writeUInt32LE(256, offset + 8);
    bytes.writeUInt32LE(1, offset + 128);
    rehashSuperMetadata(bytes, offset);
  }
  return bytes;
};

it("keeps the slot whose metadata lists a Virtual A/B COW partition", async () => {
  const bytes = androidSuperFixture("raw");
  for (const copy of [16384, 24576]) {
    const name = copy + 128 + 52;
    expect(bytes.subarray(name, name + 8).toString("ascii")).toBe("vendor_a");
    bytes.write("vendor_a-cow", name, "ascii");
    rehashSuperMetadata(bytes, copy);
  }
  const graph = await inventory(bytes);
  expect(graph.coverage.status).toBe("complete");
  expect(
    graph.occurrences
      .filter((row) => row.entry_kind === "metadata")
      .map((row) => row.logical_path)
      .sort(),
  ).toEqual([
    "slot-0/system_a",
    "slot-0/vendor_a",
    "slot-1/system_a",
    "slot-1/vendor_a-cow",
  ]);
});

it("keeps the primary mapping when its payload extends beyond the capture", async () => {
  const bytes = androidSuperFixture("raw").subarray(0, 36864);
  for (const copy of [20480, 16384]) {
    bytes.writeBigUInt64LE(8n, copy + 128 + 104);
    rehashSuperMetadata(bytes, copy);
  }
  const graph = await inventory(bytes);
  expect(graph.coverage.status).toBe("complete");
  expect(
    graph.occurrences.find((row) => row.logical_path === "slot-0/system_a"),
  ).toMatchObject({
    source_location: { offset: 12416, length: 52 },
    format_metadata: {
      logical_bytes: "8192",
      extents: [
        {
          record_offset: 12520,
          physical_offset: "32768",
          image_offset: null,
          image_range_status: "truncated",
        },
      ],
    },
  });
});

describe("Android super image coverage", () => {
  it.each([
    ["template", 4096],
    ["primary", 12288],
    ["backup", 20480],
  ] as const)(
    "checks reserved bytes in the selected %s header",
    async (copy, offset) => {
      const bytes =
        copy === "template"
          ? androidSuperFixture("template")
          : rawWithExpandedHeaders();
      if (copy === "backup") bytes[12288] = 0;
      const control = await inventory(bytes);
      expect(control.coverage.status).toBe("complete");
      const expected = structuredClone(partitionRows(control));
      const header = expected.find(
        (row) => row.format_metadata?.kind === "android-super-image",
      )?.format_metadata;
      assert(header?.kind === "android-super-image");
      const selected = header.copies.find(
        (item) => item.metadata_offset === offset,
      );
      assert(selected?.copy === copy);
      expect(
        expected.some(
          (row) => row.format_metadata?.kind === "android-super-partition",
        ),
      ).toBe(true);
      bytes[offset + 132] = 0x41;
      bytes[offset + 255] = 0x42;
      rehashSuperMetadata(bytes, offset);
      selected.header_sha256 = bytes
        .subarray(offset + 12, offset + 44)
        .toString("hex");
      const graph = await inventory(bytes);
      expect(partitionRows(graph)).toEqual(expected);
      expect(graph.coverage.status).toBe("unknown");
      expect(graph.limitations.toSorted()).toEqual(
        [
          ...control.limitations,
          `2 nonzero byte(s) in the Android super metadata header reserved bytes, the first at offset ${String(offset + 132)}, were not interpreted.`,
        ].toSorted(),
      );
    },
  );

  it.each([
    ["template", 4096],
    ["primary", 12288],
  ] as const)(
    "reports undefined %s metadata header flag bits as unknown coverage",
    async (copy, offset) => {
      const bytes =
        copy === "template"
          ? androidSuperFixture("template")
          : rawWithExpandedHeaders();
      const control = await inventory(bytes);
      expect(control.coverage.status).toBe("complete");
      bytes.writeUInt32LE(3, offset + 128);
      rehashSuperMetadata(bytes, offset);
      const known = await inventory(bytes);
      expect(known.coverage.status).toBe("complete");
      bytes.writeUInt32LE(7, offset + 128);
      rehashSuperMetadata(bytes, offset);
      const graph = await inventory(bytes);
      const partitions = (rows: ReturnType<typeof partitionRows>) =>
        rows.filter(
          (row) => row.format_metadata?.kind === "android-super-partition",
        );
      for (const [observed, flags] of [
        [known, 3],
        [graph, 7],
      ] as const) {
        expect(partitions(partitionRows(observed))).toEqual(
          partitions(partitionRows(control)),
        );
        const header = partitionRows(observed).find(
          (row) => row.format_metadata?.kind === "android-super-image",
        )?.format_metadata;
        assert(header?.kind === "android-super-image");
        expect(
          header.copies.find((item) => item.metadata_offset === offset),
        ).toMatchObject({ copy, flags });
      }
      expect(graph.coverage.status).toBe("unknown");
      expect(graph.limitations).toEqual([
        ANDROID_SUPER_INVENTORY_SCOPE,
        "Android super metadata header flags set undefined bits 0x4; they are reported but not interpreted.",
      ]);
    },
  );

  it("ignores the reserved area of an unused backup", async () => {
    const bytes = rawWithExpandedHeaders();
    const control = await inventory(bytes);
    bytes[20480 + 132] = 0x41;
    rehashSuperMetadata(bytes, 20480);
    const graph = await inventory(bytes);
    expect(graph.coverage.status).toBe("complete");
    expect(graph.limitations).toEqual([ANDROID_SUPER_INVENTORY_SCOPE]);
    expect(partitionRows(graph)).toEqual(partitionRows(control));
  });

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

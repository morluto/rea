import { describe, expect, it } from "vitest";

import {
  androidSuperFixture,
  rehashSuperGeometry,
  rehashSuperMetadata,
} from "../../../tests/fixtures/androidSuperImage.js";
import {
  DEFAULT_ANDROID_SUPER_IMAGE_READER_LIMITS,
  type AndroidSuperImageReaderLimits,
} from "../artifactReaderLimits.js";
import {
  hasAndroidSuperGeometry,
  readAndroidSuperImage,
} from "./androidSuperImage.js";

const read = (bytes: Buffer, limits?: AndroidSuperImageReaderLimits) =>
  readAndroidSuperImage(
    bytes.length,
    (offset, length) =>
      Promise.resolve(bytes.subarray(offset, offset + length)),
    limits,
  );

describe("Android super image metadata", () => {
  it("reads all slots from a full lpmake image and preserves their physical offsets", async () => {
    const result = await read(androidSuperFixture("raw"));
    expect(result).toMatchObject({
      ok: true,
      value: {
        metadata: {
          layout: "raw",
          geometry_offset: 4096,
          metadata_slot_count: 2,
          copies: [
            {
              slot: 0,
              copy: "primary",
              metadata_offset: 12288,
              minor_version: 0,
            },
            {
              slot: 1,
              copy: "primary",
              metadata_offset: 16384,
              minor_version: 0,
            },
          ],
        },
        partitions: [
          {
            slot: 0,
            name: "system_a",
            logical_bytes: "8192",
            extents: [
              {
                kind: "linear",
                logical_offset: "0",
                length_bytes: "8192",
                device_index: 0,
                physical_offset: "32768",
                image_offset: 32768,
              },
            ],
          },
          { slot: 0, name: "vendor_a", logical_bytes: "0", extents: [] },
          { slot: 1, name: "system_a" },
          { slot: 1, name: "vendor_a" },
        ],
      },
    });
  });

  it("locates the selected raw device and keeps companion extents external", async () => {
    expect(await read(androidSuperFixture("split"))).toMatchObject({
      ok: true,
      value: {
        partitions: [
          {
            logical_bytes: "16384",
            extents: [
              {
                kind: "linear",
                logical_offset: "0",
                length_bytes: "8192",
                device_index: 0,
                device_name: "super",
                physical_offset: "32768",
                image_offset: 32768,
              },
              {
                kind: "linear",
                logical_offset: "8192",
                length_bytes: "8192",
                device_index: 1,
                device_name: "companion",
                physical_offset: "8192",
                image_offset: null,
              },
            ],
          },
          { slot: 1, name: "system_a" },
        ],
      },
    });
  });

  it("rejects overlapping physical ranges within a slot even with valid checksums", async () => {
    const bytes = androidSuperFixture("split");
    for (const copy of [12288, 16384, 20480, 24576]) {
      const secondExtent = copy + 128 + 52 + 24;
      bytes.writeBigUInt64LE(64n, secondExtent + 12);
      bytes.writeUInt32LE(0, secondExtent + 20);
      rehashSuperMetadata(bytes, copy);
    }
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", field: "target_data", offset: 12504 },
      },
    });
  });

  it("uses distinct slot declarations and accepts 10.1 updated attributes", async () => {
    const bytes = androidSuperFixture("raw");
    const slot = 16384;
    const partition = slot + 128;
    bytes.writeUInt16LE(1, slot + 6);
    bytes.write("system_b", partition, "ascii");
    bytes.writeUInt32LE(5, partition + 36);
    rehashSuperMetadata(bytes, slot);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        metadata: { copies: [{ minor_version: 0 }, { minor_version: 1 }] },
        partitions: [
          { name: "system_a" },
          { name: "vendor_a" },
          { name: "system_b", attributes: 5 },
          { name: "vendor_a" },
        ],
      },
    });
  });

  it("accepts a sector-multiple block size and preserves non-ASCII group names", async () => {
    const bytes = androidSuperFixture("template");
    bytes.writeUInt32LE(1536, 48);
    rehashSuperGeometry(bytes, 0);
    bytes.writeBigUInt64LE(15n, 4352 + 104);
    bytes.writeBigUInt64LE(66048n, 4352 + 224 + 16);
    bytes.write("máin", 4352 + 176, "utf8");
    rehashSuperMetadata(bytes, 4096);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        metadata: { logical_block_size: 1536 },
        partitions: [
          { group_name: "máin", logical_bytes: "7680" },
          { group_name: "máin" },
        ],
      },
    });
  });

  it("preserves the bytes of an undecodable block device name", async () => {
    const bytes = androidSuperFixture("template");
    bytes[4352 + 224 + 24] = 0xff;
    rehashSuperMetadata(bytes, 4096);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        partitions: [
          {
            extents: [
              { device_name: null, device_name_bytes_hex: "ff75706572" },
            ],
          },
          {},
        ],
      },
    });
  });

  it("applies one record budget across all selected raw slots", async () => {
    const bytes = androidSuperFixture("raw");
    const limits = {
      ...DEFAULT_ANDROID_SUPER_IMAGE_READER_LIMITS,
      record_count: 11,
    };
    expect(await read(bytes, limits)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          limit: {
            name: "artifact_limits.android_super_image.record_count",
            maximum: 11,
            required: 12,
          },
        },
      },
      partial: {
        coverage: "unknown",
        metadata: {
          copies: [{ slot: 0, copy: "primary", metadata_offset: 12288 }],
        },
        partitions: [
          { slot: 0, name: "system_a", record_offset: 12416 },
          { slot: 0, name: "vendor_a" },
        ],
      },
    });
    expect(
      await read(bytes, { ...limits, record_count: 5 }),
    ).not.toHaveProperty("partial");
    expect(await read(bytes, { ...limits, record_count: 12 })).toMatchObject({
      ok: true,
    });
  });

  it("inspects a metadata-only lpmake template without mapping its extents to the input", async () => {
    expect(await read(androidSuperFixture("template"))).toMatchObject({
      ok: true,
      value: {
        metadata: {
          layout: "metadata-only",
          geometry_offset: 0,
          copies: [
            {
              slot: null,
              copy: "template",
              metadata_offset: 4096,
              minor_version: 2,
              flags: 1,
            },
          ],
        },
        partitions: [
          {
            name: "system_a",
            extents: [{ kind: "linear", image_offset: null }],
          },
          { name: "vendor_a", extents: [] },
        ],
      },
    });
  });

  it("records exactly which backup bytes established the inventory", async () => {
    const bytes = androidSuperFixture("raw");
    bytes.fill(0, 4096, 4100);
    bytes[12288 + 12] = bytes[12288 + 12]! ^ 1;
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "complete",
        metadata: {
          geometry_offset: 8192,
          copies: [
            { slot: 0, copy: "backup", metadata_offset: 20480 },
            { slot: 1, copy: "primary", metadata_offset: 16384 },
          ],
          failed_copies: [
            {
              slot: 0,
              copy: "primary",
              metadata_offset: 12288,
              failure: { kind: "malformed", field: "header_checksum" },
            },
          ],
        },
      },
    });
  });

  it("reports both geometry copies with the primary failure's typed fields", async () => {
    const bytes = androidSuperFixture("raw");
    bytes.fill(0, 4096, 4100);
    bytes.fill(0, 8192, 8196);
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", field: "geometry", offset: 4096 },
      },
    });
  });

  it.each([
    [
      "geometry checksum",
      (bytes: Buffer) => {
        bytes[8] = bytes[8]! ^ 1;
      },
      "malformed",
      "geometry_checksum",
    ],
    [
      "header checksum",
      (bytes: Buffer) => {
        bytes[4096 + 12] = bytes[4096 + 12]! ^ 1;
      },
      "malformed",
      "header_checksum",
    ],
    [
      "tables checksum",
      (bytes: Buffer) => {
        bytes[4096 + 256] = bytes[4096 + 256]! ^ 1;
      },
      "malformed",
      "tables_checksum",
    ],
    [
      "slot ceiling",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(5, 44);
        rehashSuperGeometry(bytes, 0);
      },
      "limit",
      "metadata_slot_count",
    ],
    [
      "metadata size ceiling",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(2097664, 40);
        rehashSuperGeometry(bytes, 0);
      },
      "limit",
      "metadata_max_size",
    ],
    [
      "unsupported version",
      (bytes: Buffer) => {
        bytes.writeUInt16LE(3, 4096 + 6);
        rehashSuperMetadata(bytes, 4096);
      },
      "unsupported",
      "metadata_version",
    ],
    [
      "table stride",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(63, 4096 + 124);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "block_devices",
    ],
    [
      "table offset",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(0xffff_ffff, 4096 + 92);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "extents",
    ],
    [
      "overlapping tables",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(0, 4096 + 92);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "extents",
    ],
    [
      "gap after the tables",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(289, 4096 + 44);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "tables_size",
    ],
    [
      "partition group",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(100, 4096 + 256 + 48);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "group_index",
    ],
    [
      "unsafe name",
      (bytes: Buffer) => {
        bytes.write("../", 4096 + 256, "ascii");
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "name",
    ],
    [
      "extent index",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(0xffff_ffff, 4096 + 256 + 40);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "extent_list",
    ],
    [
      "extent source",
      (bytes: Buffer) => {
        bytes.writeUInt32LE(100, 4096 + 256 + 104 + 20);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "target_source",
    ],
    [
      "extent overflow",
      (bytes: Buffer) => {
        bytes.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 4096 + 256 + 104 + 12);
        rehashSuperMetadata(bytes, 4096);
      },
      "malformed",
      "target_data",
    ],
  ] as const)("refuses %s", async (_name, corrupt, kind, field) => {
    const bytes = Buffer.concat([
      androidSuperFixture("template"),
      Buffer.alloc(1),
    ]);
    corrupt(bytes);
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: { failure: { kind, field } },
    });
  });

  it("recognizes a raw geometry cut after its magic so the reader reports truncated", async () => {
    const bytes = Buffer.alloc(4096 + 4);
    bytes.writeUInt32LE(0x616c4467, 4096);
    expect(hasAndroidSuperGeometry(bytes)).toBe(true);
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "truncated", field: "geometry", offset: 4096 },
      },
    });
  });

  it("reports a truncated metadata-only template as a typed failure", async () => {
    expect(
      await read(androidSuperFixture("template").subarray(0, 4400)),
    ).toMatchObject({
      ok: false,
      error: { failure: { kind: "truncated", field: "tables" } },
    });
  });

  it("reads complete primary tables when the raw capture ends inside the backup reservation", async () => {
    const bytes = androidSuperFixture("raw").subarray(0, 20600);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "complete",
        metadata: {
          copies: [
            { slot: 0, copy: "primary" },
            { slot: 1, copy: "primary" },
          ],
        },
        partitions: [
          {
            slot: 0,
            extents: [
              {
                physical_offset: "32768",
                image_offset: null,
                image_range_status: "truncated",
              },
            ],
          },
          { slot: 0, extents: [] },
          {
            slot: 1,
            extents: [
              {
                physical_offset: "32768",
                image_offset: null,
                image_range_status: "truncated",
              },
            ],
          },
          { slot: 1, extents: [] },
        ],
      },
    });
  });

  it("retains an unreadable slot's two copy failures alongside the verified slot", async () => {
    const bytes = androidSuperFixture("raw").subarray(0, 22000);
    bytes.fill(0, 16384, 16388);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "unknown",
        metadata: {
          copies: [{ slot: 0, copy: "primary" }],
          failed_copies: [
            {
              slot: 1,
              copy: "primary",
              metadata_offset: 16384,
              failure: { kind: "malformed", field: "header", offset: 16384 },
            },
            {
              slot: 1,
              copy: "backup",
              metadata_offset: 24576,
              failure: { kind: "truncated", field: "header", offset: 24576 },
            },
          ],
        },
        partitions: [
          { slot: 0, name: "system_a" },
          { slot: 0, name: "vendor_a" },
        ],
      },
    });
  });

  it("keeps coverage unknown when a checksummed but unsupported primary falls back to a backup", async () => {
    const bytes = androidSuperFixture("raw");
    bytes.writeUInt32LE(2, 12288 + 128 + 104 + 8);
    rehashSuperMetadata(bytes, 12288);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "unknown",
        metadata: {
          copies: [
            { slot: 0, copy: "backup" },
            { slot: 1, copy: "primary" },
          ],
          failed_copies: [
            {
              slot: 0,
              copy: "primary",
              failure: { kind: "unsupported", field: "target_type" },
            },
          ],
        },
      },
    });
  });

  it("retains the stored retrofit names and slot suffix flags in both slots", async () => {
    const bytes = androidSuperFixture("split");
    for (const copy of [12288, 16384]) {
      const tables = copy + 128;
      bytes.writeUInt32LE(3, tables + 36);
      bytes.writeUInt32LE(1, tables + 100 + 48 + 36);
      bytes.writeUInt32LE(1, tables + 196 + 60);
      bytes.writeUInt32LE(1, tables + 196 + 64 + 60);
      rehashSuperMetadata(bytes, copy);
    }
    const partition = {
      name: "system_a",
      attributes: 3,
      group_name: "main",
      group_flags: 1,
      extents: [
        { kind: "linear", device_name: "super", device_flags: 1 },
        { kind: "linear", device_name: "companion", device_flags: 1 },
      ],
    };
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        partitions: [
          { slot: 0, ...partition },
          { slot: 1, ...partition },
        ],
      },
    });
  });

  it.each([0, 1])(
    "rejects a sector-sized extent below the logical block size for target %i",
    async (target) => {
      const bytes = androidSuperFixture("template");
      const extent = 4096 + 256 + 104;
      bytes.writeBigUInt64LE(1n, extent);
      bytes.writeUInt32LE(target, extent + 8);
      if (target === 1) bytes.writeBigUInt64LE(0n, extent + 12);
      rehashSuperMetadata(bytes, 4096);
      expect(await read(bytes)).toMatchObject({
        ok: false,
        error: {
          failure: { kind: "malformed", field: "num_sectors", offset: extent },
        },
      });
    },
  );

  it("enforces group capacity against the sum of all partition sizes", async () => {
    const copy = 4096;
    const tables = copy + 256;
    const original = androidSuperFixture("template");
    const secondExtent = Buffer.from(
      original.subarray(tables + 104, tables + 128),
    );
    secondExtent.writeBigUInt64LE(80n, 12);
    const bytes = Buffer.concat([
      original.subarray(0, tables + 128),
      secondExtent,
      original.subarray(tables + 128),
    ]);
    bytes.writeUInt32LE(312, copy + 44);
    bytes.writeUInt32LE(2, copy + 96);
    bytes.writeUInt32LE(152, copy + 104);
    bytes.writeUInt32LE(248, copy + 116);
    bytes.writeUInt32LE(1, tables + 52 + 40);
    bytes.writeUInt32LE(1, tables + 52 + 44);
    const capacity = tables + 152 + 48 + 40;
    bytes.writeBigUInt64LE(16384n, capacity);
    rehashSuperMetadata(bytes, copy);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        partitions: [{ logical_bytes: "8192" }, { logical_bytes: "8192" }],
      },
    });

    bytes.writeBigUInt64LE(12288n, capacity);
    rehashSuperMetadata(bytes, copy);
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", field: "maximum_size", offset: capacity },
      },
    });
  });

  it("rejects a device whose first usable sector is the sector past its size", async () => {
    const bytes = androidSuperFixture("raw");
    for (const copy of [12288, 16384, 20480, 24576]) {
      const device = copy + 352;
      expect(bytes.subarray(device + 24, device + 29).toString("ascii")).toBe(
        "super",
      );
      const sectors = bytes.readBigUInt64LE(device + 16) / 512n;
      bytes.writeBigUInt64LE(sectors, device);
      rehashSuperMetadata(bytes, copy);
    }
    expect(await read(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", field: "block_devices", offset: 12640 },
      },
    });
  });

  it("accepts an extent that ends on the device size and rejects one sector past it", async () => {
    const exact = androidSuperFixture("raw");
    for (const copy of [12288, 16384, 20480, 24576]) {
      const device = copy + 352;
      exact.writeBigUInt64LE(80n * 512n, device + 16);
      rehashSuperMetadata(exact, copy);
    }
    const exactResult = await read(exact);
    expect(exactResult.ok).toBe(true);
    if (!exactResult.ok) return;
    expect(exactResult.value.partitions[0]?.extents[0]).toMatchObject({
      physical_offset: "32768",
      length_bytes: "8192",
      image_range_status: "present",
      image_offset: 32768,
    });

    const past = androidSuperFixture("raw");
    for (const copy of [12288, 16384, 20480, 24576]) {
      past.writeBigUInt64LE(79n * 512n, copy + 352 + 16);
      rehashSuperMetadata(past, copy);
    }
    expect(await read(past)).toMatchObject({
      ok: false,
      error: {
        failure: { kind: "malformed", field: "target_data", offset: 12532 },
      },
    });
  });

  it("counts nonzero bytes separately in the reserved area and geometry padding", async () => {
    const bytes = androidSuperFixture("raw");
    bytes[4095] = 1;
    bytes[4096 + 52] = 2;
    bytes[8191] = 3;
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "unknown",
        metadata: { geometry_offset: 4096 },
        limitations: [
          "1 nonzero byte(s) in the Android super reserved area, the first at offset 4095, were not interpreted.",
          "2 nonzero byte(s) in the Android super geometry padding, the first at offset 4148, were not interpreted.",
        ],
      },
    });
  });

  it("checks backup geometry padding only when the backup is selected", async () => {
    const bytes = androidSuperFixture("raw");
    bytes[8192 + 52] = 1;
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: { coverage: "complete", limitations: [] },
    });

    bytes.fill(0, 4096, 4100);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        coverage: "unknown",
        metadata: { geometry_offset: 8192 },
        limitations: expect.arrayContaining([
          "1 nonzero byte(s) in the Android super geometry padding, the first at offset 8244, were not interpreted.",
        ]),
      },
    });
  });

  it.each([
    {
      name: "dirty padding after NUL",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0, at, at + 36);
        bytes.write("sys", at, "ascii");
        bytes[at + 4] = 0x41;
      },
      outcome: {
        ok: false,
        error: { failure: { kind: "malformed", field: "name", offset: 4352 } },
      },
    },
    {
      name: "a NUL-terminated prefix",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0, at, at + 36);
        bytes.write("sys", at, "ascii");
      },
      outcome: {
        ok: true,
        value: { partitions: [{ name: "sys" }, { name: "vendor_a" }] },
      },
    },
    {
      name: "36 used characters and no NUL",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0x41, at, at + 36);
      },
      outcome: {
        ok: true,
        value: { partitions: [{ name: "A".repeat(36) }, { name: "vendor_a" }] },
      },
    },
    {
      name: "the -cow suffix of a Virtual A/B snapshot",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0, at, at + 36);
        bytes.write("system_b-cow", at, "ascii");
      },
      outcome: {
        ok: true,
        value: { partitions: [{ name: "system_b-cow" }, { name: "vendor_a" }] },
      },
    },
    {
      name: "a path separator",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0, at, at + 36);
        bytes.write("system/a", at, "ascii");
      },
      outcome: {
        ok: false,
        error: { failure: { kind: "malformed", field: "name", offset: 4352 } },
      },
    },
    {
      name: "an empty name",
      write: (bytes: Buffer, at: number) => {
        bytes.fill(0, at, at + 36);
      },
      outcome: {
        ok: false,
        error: { failure: { kind: "malformed", field: "name", offset: 4352 } },
      },
    },
  ])("handles a partition name with $name", async ({ write, outcome }) => {
    const bytes = androidSuperFixture("template");
    const at = 4096 + 256;
    write(bytes, at);
    rehashSuperMetadata(bytes, 4096);
    expect(await read(bytes)).toMatchObject(outcome);
  });

  it("keeps zero targets out of the declared group capacity", async () => {
    const bytes = androidSuperFixture("template");
    const extent = 4096 + 256 + 104;
    bytes.writeUInt32LE(1, extent + 8);
    bytes.writeBigUInt64LE(0n, extent + 12);
    bytes.writeBigUInt64LE(4096n, 4096 + 256 + 176 + 40);
    rehashSuperMetadata(bytes, 4096);
    expect(await read(bytes)).toMatchObject({
      ok: true,
      value: {
        partitions: [
          { extents: [{ kind: "zero", length_bytes: "8192" }] },
          { extents: [] },
        ],
      },
    });
  });
});

describe("Android super v1.2 metadata header reserved bytes", () => {
  it("reports nonzero reserved bytes as unknown coverage", async () => {
    const bytes = androidSuperFixture("template");
    bytes[4096 + 132] = 0x41;
    bytes[4096 + 255] = 0x42;
    rehashSuperMetadata(bytes, 4096);
    const result = await read(bytes);
    expect(result).toMatchObject({
      ok: true,
      value: {
        coverage: "unknown",
        limitations: [
          expect.stringContaining(
            "2 nonzero byte(s) in the Android super metadata header reserved bytes, the first at offset 4228, were not interpreted.",
          ),
        ],
      },
    });
  });

  it("keeps a zeroed v1.2 header reserved area complete", async () => {
    const result = await read(androidSuperFixture("template"));
    expect(result).toMatchObject({ ok: true, value: { coverage: "complete" } });
  });
});

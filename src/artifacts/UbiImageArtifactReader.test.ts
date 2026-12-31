import { getEventListeners } from "node:events";
import { crc32 } from "node:zlib";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { UbiImageArtifactReader } from "./UbiImageArtifactReader.js";
import { ArtifactStreamLifecycle } from "./OwnedArtifactStream.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
} from "../resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import {
  twoVolumeUbiImage,
  ubiImage,
  ubiLayoutPebs,
  ubiLebData,
  ubiVolumeTable,
  ubiVolumeTableSlots,
  UBI_FIXTURE_KERNEL,
  type UbiFixturePeb,
  type UbiFixtureVolumeRecord,
} from "../domain/firmware/ubiImage.fixture.js";
import {
  UBI_IMAGE_LIMITATIONS,
  UBI_LAYOUT_VOLUME_ID,
} from "../domain/firmware/ubiImage.js";
import { zipArchive } from "../domain/desktop/zipArchive.fixture.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-ubi-image-", name, bytes);

const missingLebImage = (): Buffer => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 4 },
    { id: 1, name: "config", type: "dynamic", reservedPebs: 1 },
  ];
  return ubiImage([
    ...ubiLayoutPebs(records),
    { kind: "leb", volId: 0, lnum: 0, data: ubiLebData(0x30), sqnum: 2n },
    { kind: "leb", volId: 0, lnum: 2, data: ubiLebData(0x32), sqnum: 3n },
    {
      kind: "leb",
      volId: 1,
      lnum: 0,
      data: ubiLebData(0x43, "CONFIG"),
      sqnum: 4n,
    },
  ]);
};

it("classifies UBI images as containers by UBI# magic, not by suffix", async () => {
  const bytes = twoVolumeUbiImage();
  expect(classifyArtifactBytesAtPath("flash.bin", bytes)).toEqual({
    kind: "container",
    format: "ubi-image",
  });
  const badCrc = Buffer.from(bytes);
  badCrc.writeUInt32BE(0, 60);
  expect(classifyArtifactBytesAtPath("rootfs.ubi", badCrc)).toEqual({
    kind: "resource",
    format: "file",
  });
  const archive = zipArchive([{ name: "rootfs.ubi", data: bytes, method: 0 }]);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("firmware.zip", archive),
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "rootfs.ubi"),
  ).toMatchObject({
    artifact_format: "ubi-image",
    artifact_kind: "container",
  });
});

it("reports unknown inventory coverage for data after a static payload", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("static payloadHIDDEN"),
      sqnum: 2n,
      volType: "static",
      usedEbs: 1,
      dataSize: 14,
    },
  ]);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("hidden-tail.ubi", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContainEqual(
    expect.stringContaining("first at offset 4238"),
  );
});

it("reports unknown inventory coverage when valid layout copies name different volumes", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 },
  ];
  const slots = ubiVolumeTableSlots();
  const bytes = ubiImage([
    ...ubiLayoutPebs(records, {}, [
      ubiVolumeTable(records, slots),
      ubiVolumeTable([], slots),
    ]),
    { kind: "free" },
  ]);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("conflicting-layout.ubi", bytes),
  );
  expect(snapshot.limitations).toContain(
    UBI_IMAGE_LIMITATIONS.volumeTableDisagreement,
  );
  expect(snapshot.coverage.status).toBe("unknown");
});

it("reports free eraseblocks that hold bytes after an erased VID header", async () => {
  const geometry = {
    pebSize: 32_768,
    vidHeaderOffset: 2_048,
    dataOffset: 4_096,
  };
  const clean = ubiImage(
    [
      ...ubiLayoutPebs(
        [{ id: 0, name: "rootfs", type: "static", reservedPebs: 1 }],
        geometry,
      ),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: Buffer.from("kept"),
        sqnum: 2n,
        volType: "static",
        usedEbs: 1,
      },
      { kind: "free" },
      { kind: "free" },
      { kind: "free" },
      { kind: "erased" },
    ],
    geometry,
  );
  const zeroPadEcHeaderPage = (peb: number) =>
    clean.fill(
      0,
      peb * geometry.pebSize + 64,
      peb * geometry.pebSize + geometry.vidHeaderOffset,
    );
  for (const peb of [3, 4, 5]) zeroPadEcHeaderPage(peb);
  const cleanSnapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("free.ubi", clean),
  );
  expect(cleanSnapshot.coverage.status).toBe("complete");

  const written = Buffer.from(clean);
  written[4 * geometry.pebSize + geometry.vidHeaderOffset + 64] = 0x41;
  written[6 * geometry.pebSize - 1] = 0x42;
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("free-with-data.ubi", written),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual([
    ...cleanSnapshot.limitations,
    `2 free physical eraseblock(s) hold bytes after an erased VID header, the first in the eraseblock at offset ${String(4 * geometry.pebSize)}. No volume maps them, so they were not inventoried.`,
  ]);
  expect(
    snapshot.occurrences.map(({ format_metadata }) => format_metadata),
  ).toEqual(
    cleanSnapshot.occurrences.map(({ format_metadata }) => format_metadata),
  );
  expect(snapshot.occurrences).toMatchObject([
    { format_metadata: { free_peb_count: 3, corrupt_peb_count: 0 } },
    { format_metadata: { name: "rootfs", extractable: true } },
  ]);
});

it.each([
  ["erased", 0, 0, "complete"],
  ["ignored", 0, 1, "complete"],
  ["bad EC", 1, 0, "unknown"],
  ["bad VID", 1, 0, "unknown"],
] as const)(
  "preserves the complete volume beside a PEB classified as %s",
  async (kind, corruptPebCount, ignoredLebCount, status) => {
    const records: UbiFixtureVolumeRecord[] = [
      { id: 0, name: "rootfs", type: "static", reservedPebs: 1 },
    ];
    const kept = Buffer.from("kept");
    const tail: UbiFixturePeb =
      kind === "erased"
        ? { kind: "erased" }
        : {
            kind: "leb",
            volId: 7,
            lnum: 0,
            data: Buffer.from("unclassified"),
            sqnum: 3n,
            ...(kind === "bad EC" ? { ecCrc: 0 } : {}),
            ...(kind === "bad VID" ? { vidCrc: 0 } : {}),
          };
    const path = await writeCarrier(
      "skipped.ubi",
      ubiImage([
        ...ubiLayoutPebs(records),
        {
          kind: "leb",
          volId: 0,
          lnum: 0,
          data: kept,
          sqnum: 2n,
          volType: "static",
          usedEbs: 1,
        },
        tail,
      ]),
    );
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe(status);
    expect(snapshot.occurrences[0]?.format_metadata).toMatchObject({
      kind: "ubi-image",
      corrupt_peb_count: corruptPebCount,
      ignored_leb_count: ignoredLebCount,
      volume_table_copies_agree: true,
    });
    expect(
      snapshot.limitations.includes(UBI_IMAGE_LIMITATIONS.corruptPebs),
    ).toBe(corruptPebCount > 0);
    const reader = closedAfterTest(new UbiImageArtifactReader(path));
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      path: "volumes/rootfs",
      declaredSize: kept.length,
      formatMetadata: {
        extractable: true,
        source_ranges: [{ lnum: 0, peb: 2, offset: 4224, length: 4 }],
      },
    });
    expect((await buffer(await reader.open(entries[0]!))).equals(kept)).toBe(
      true,
    );
  },
);

it("inventories the volume table and reassembled volumes", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("nand.ubi", twoVolumeUbiImage()),
  );
  expect(snapshot.manifest.root_format).toBe("ubi-image");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations).toContain(UBI_IMAGE_LIMITATIONS.inventoryScope);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "ubi-image",
    magic: "UBI#",
    peb_size: 2048,
    leb_size: 1920,
    vid_header_offset: 64,
    data_offset: 128,
    image_seq: 0x1234_5678,
    peb_count: 9,
    free_peb_count: 1,
    erased_peb_count: 1,
    stale_leb_copy_count: 1,
    volume_table_copies_agree: true,
    data_crc_verified: false,
    volumes: [
      {
        id: 0,
        name: "kernel",
        name_bytes_hex: null,
        path: "volumes/kernel",
        type: "static",
      },
      { id: 1, name: "rootfs", path: "volumes/rootfs", autoresize: true },
    ],
  });
  const members = snapshot.occurrences.filter(
    (row) => row.logical_path !== ".",
  );
  expect(members.map((row) => row.logical_path)).toEqual([
    "volumes/kernel",
    "volumes/rootfs",
  ]);
  expect(members[0]?.format_metadata).toMatchObject({
    kind: "ubi-volume",
    used_ebs: 2,
    data_bytes: UBI_FIXTURE_KERNEL.length,
    extractable: true,
  });
  const image = snapshot.occurrences.find((row) => row.logical_path === ".")
    ?.format_metadata as { peb_size: number; data_offset: number };
  const kernelMetadata = members[0]?.format_metadata as
    | {
        source_ranges: {
          lnum: number;
          peb: number;
          offset: number;
          length: number;
        }[];
      }
    | undefined;
  const kernelRanges = kernelMetadata?.source_ranges ?? [];
  expect(kernelRanges.map((range) => range.lnum)).toEqual([0, 1]);
  for (const range of kernelRanges) {
    expect(range.offset).toBe(range.peb * image.peb_size + image.data_offset);
  }
  expect(kernelRanges.reduce((sum, range) => sum + range.length, 0)).toBe(
    UBI_FIXTURE_KERNEL.length,
  );
});

it("reports unknown inventory coverage for reserved volume table padding", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 },
  ];
  const slots = ubiVolumeTableSlots();
  const table = ubiVolumeTable(records, slots);
  table[146] = 0x41;
  table.writeUInt32BE(~crc32(table.subarray(0, 168)) >>> 0, 168);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "reserved-padding.ubi",
      ubiImage([
        ...ubiLayoutPebs(records, {}, [table, Buffer.from(table)]),
        { kind: "leb", volId: 0, lnum: 0, data: ubiLebData(0x30), sqnum: 2n },
      ]),
    ),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "Volume table record 0 has 1 nonzero byte(s) in its reserved padding, the first at record offset 146; those bytes are not interpreted.",
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "volumes/rootfs")
      ?.format_metadata,
  ).toMatchObject({ kind: "ubi-volume", name: "rootfs", extractable: true });
});

it("refuses a volume with a missing LEB while serving the others", async () => {
  const path = await writeCarrier("gap.ubi", missingLebImage());
  const reader = new UbiImageArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    const [rootfs, config] = entries;
    expect(rootfs).toMatchObject({
      path: "volumes/rootfs",
      declaredSize: null,
      limitations: [UBI_IMAGE_LIMITATIONS.missingLebs],
      formatMetadata: {
        kind: "ubi-volume",
        missing_leb_count: 1,
        first_missing_leb: 1,
        extractable: false,
      },
    });
    await expect(reader.open(rootfs!)).rejects.toBeInstanceOf(
      ArtifactEntryContentUnavailable,
    );
    const bytes = await buffer(await reader.open(config!));
    expect(bytes.subarray(0, 6).toString("latin1")).toBe("CONFIG");
    expect(bytes.length).toBe(1920);
  } finally {
    await reader.close();
  }
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "volumes/rootfs")
      ?.hash_status,
  ).toBe("unavailable");
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  await expect(
    extractArtifact({
      inputPath: path,
      inputFormat: "ubi-image",
      outputRoot: join(path, "..", "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    }),
  ).rejects.toMatchObject({
    reason: "unavailable",
    message: expect.stringContaining("volumes/rootfs"),
  });
});

it("refuses a volume whose only LEB sits in a corrupt PEB instead of serving it empty", async () => {
  const path = await writeCarrier(
    "lost.ubi",
    ubiImage([
      ...ubiLayoutPebs([
        { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
      ]),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x4b, "KERNEL"),
        sqnum: 2n,
        usedEbs: 1,
        vidCrc: 0,
      },
    ]),
  );
  const reader = closedAfterTest(new UbiImageArtifactReader(path));
  const entries = await collectEntries(reader);
  expect(entries).toMatchObject([
    {
      path: "volumes/kernel",
      declaredSize: null,
      limitations: [UBI_IMAGE_LIMITATIONS.lostLebs],
      formatMetadata: {
        kind: "ubi-volume",
        used_ebs: null,
        data_bytes: null,
        extractable: false,
      },
    },
  ]);
  await expect(reader.open(entries[0]!)).rejects.toBeInstanceOf(
    ArtifactEntryContentUnavailable,
  );
});

it("serves the older LEB copy when a newer wear-leveling copy fails its data CRC", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 },
  ];
  const path = await writeCarrier(
    "copy.ubi",
    ubiImage([
      ...ubiLayoutPebs(records),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x30, "ORIGINAL"),
        sqnum: 2n,
      },
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x31, "TORN"),
        sqnum: 3n,
        copyFlag: true,
        dataCrc: 0,
      },
    ]),
  );
  const reader = closedAfterTest(new UbiImageArtifactReader(path));
  const entries = await collectEntries(reader);
  const bytes = await buffer(await reader.open(entries[0]!));
  expect(bytes.subarray(0, 8).toString("latin1")).toBe("ORIGINAL");
  expect(reader.formatMetadata()).toMatchObject({ stale_leb_copy_count: 1 });
});

const unverifiedLayoutLeb = (
  lnum: 0 | 1,
  table: Buffer,
  firstSqnum: bigint,
): readonly UbiFixturePeb[] => [
  {
    kind: "leb",
    volId: UBI_LAYOUT_VOLUME_ID,
    lnum,
    data: table,
    sqnum: firstSqnum,
    volType: "dynamic",
    copyFlag: true,
    dataCrc: 0,
  },
  {
    kind: "leb",
    volId: UBI_LAYOUT_VOLUME_ID,
    lnum,
    data: table,
    sqnum: firstSqnum + 1n,
    volType: "dynamic",
    copyFlag: true,
    dataCrc: 0,
  },
];

it("falls back to layout LEB 1 when layout LEB 0 is unverified", async () => {
  const slots = ubiVolumeTableSlots();
  const staleTable = ubiVolumeTable(
    [{ id: 0, name: "stale", type: "dynamic", reservedPebs: 1 }],
    slots,
  );
  const soundTable = ubiVolumeTable(
    [{ id: 0, name: "current", type: "dynamic", reservedPebs: 4 }],
    slots,
  );
  const fallbackPath = await writeCarrier(
    "layout-fallback.ubi",
    ubiImage([
      ...unverifiedLayoutLeb(0, staleTable, 1n),
      {
        kind: "leb",
        volId: UBI_LAYOUT_VOLUME_ID,
        lnum: 1,
        data: soundTable,
        sqnum: 3n,
        volType: "dynamic",
      },
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x43, "CURRENT"),
        sqnum: 4n,
      },
    ]),
  );
  const fallbackReader = closedAfterTest(
    new UbiImageArtifactReader(fallbackPath),
  );
  const entries = await collectEntries(fallbackReader);
  expect(entries).toMatchObject([{ path: "volumes/current" }]);
  expect(fallbackReader.formatMetadata()).toMatchObject({
    volume_table_copies_found: 1,
    volume_table_copies_valid: 1,
    volume_table_copies_agree: null,
    volume_table_source_leb: 1,
    stale_leb_copy_count: 1,
  });
  const bytes = await buffer(await fallbackReader.open(entries[0]!));
  expect(bytes.subarray(0, 7).toString("latin1")).toBe("CURRENT");
});

it("refuses an image whose layout LEBs are both unverified wear-leveling copies", async () => {
  const slots = ubiVolumeTableSlots();
  const staleTable = ubiVolumeTable(
    [{ id: 0, name: "stale", type: "dynamic", reservedPebs: 1 }],
    slots,
  );
  const soundTable = ubiVolumeTable(
    [{ id: 0, name: "current", type: "dynamic", reservedPebs: 4 }],
    slots,
  );
  const refusedPath = await writeCarrier(
    "layout-unverified.ubi",
    ubiImage([
      ...unverifiedLayoutLeb(0, staleTable, 1n),
      ...unverifiedLayoutLeb(1, soundTable, 3n),
    ]),
  );
  const refusedReader = closedAfterTest(
    new UbiImageArtifactReader(refusedPath),
  );
  await expect(
    refusedReader.entries()[Symbol.asyncIterator]().next(),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringContaining("no valid volume table"),
  });
});

it("reports a UBI# file cut short before the erase-counter header as truncated", async () => {
  const header = twoVolumeUbiImage().subarray(0, 32);
  const reader = closedAfterTest(
    new UbiImageArtifactReader(await writeCarrier("short.ubi", header)),
  );
  await expect(collectEntries(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "ubi-image",
      offset: 0,
      field: "erase-counter",
      extent: { availableBytes: 32, requiredBytes: 64 },
    },
  });
});

it("keeps the LEB mapping private to the reader", async () => {
  const path = await writeCarrier("nand.ubi", twoVolumeUbiImage());
  const reader = closedAfterTest(new UbiImageArtifactReader(path));
  const entries = await collectEntries(reader);
  const kernel = entries.find((entry) => entry.path === "volumes/kernel");
  expect(kernel).toBeDefined();
  expect(kernel).not.toHaveProperty("volume");
  Object.assign(kernel!, { volume: { ranges: [] } });
  const bytes = await buffer(await reader.open(kernel!));
  expect(bytes.equals(UBI_FIXTURE_KERNEL)).toBe(true);
});

it("disposes volume stream abort listeners on close and aborts when lifecycle propagation stops", async () => {
  const path = await writeCarrier("nand-abort.ubi", twoVolumeUbiImage());
  const reader = new UbiImageArtifactReader(path);
  let observedSignal: AbortSignal | undefined;
  const originalMember = ArtifactStreamLifecycle.prototype.member;
  const memberSpy = vi
    .spyOn(ArtifactStreamLifecycle.prototype, "member")
    .mockImplementation(function (this: ArtifactStreamLifecycle, caller) {
      const lifecycle = originalMember.call(this, caller);
      observedSignal = lifecycle.signal;
      return lifecycle;
    });
  let pausedStream:
    | Awaited<ReturnType<UbiImageArtifactReader["open"]>>
    | undefined;
  try {
    const entries = await collectEntries(reader);
    const kernel = entries.find((entry) => entry.path === "volumes/kernel");
    expect(kernel).toBeDefined();

    const completed = await reader.open(kernel!);
    expect(observedSignal).toBeDefined();
    expect(getEventListeners(observedSignal!, "abort").length).toBeGreaterThan(
      0,
    );
    expect((await buffer(completed)).equals(UBI_FIXTURE_KERNEL)).toBe(true);
    expect(getEventListeners(observedSignal!, "abort")).toEqual([]);

    observedSignal!.addEventListener(
      "abort",
      (event) => event.stopImmediatePropagation(),
      { once: true },
    );
    pausedStream = await reader.open(kernel!);
    const activeStream = pausedStream;
    activeStream.pause();
    const closed = new Promise<unknown>((resolve) => {
      activeStream.once("close", () => resolve(activeStream.errored));
    });
    await reader.close();
    const outcome = await closed;
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    expect(outcome).toMatchObject({ reason: "unavailable" });
    expect(activeStream.destroyed).toBe(true);
    expect(getEventListeners(observedSignal!, "abort")).toEqual([]);
  } finally {
    memberSpy.mockRestore();
    pausedStream?.destroy();
    await reader.close();
  }
});

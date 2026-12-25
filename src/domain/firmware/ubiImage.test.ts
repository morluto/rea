import { crc32 } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  classifyUbiPeb,
  parseUbiImage,
  recognizeUbiImage,
  UBI_IMAGE_LIMITATIONS,
  UBI_LAYOUT_VOLUME_ID,
  UBI_MAX_CACHED_EC_HEADERS,
  UBI_MAX_PEB_BYTES,
  UBI_MAX_PEBS,
  UBI_STATIC_PAYLOAD_CRC_LIMIT,
  type UbiEcHeaderCacheStats,
  type UbiErasedBodyVerificationStats,
  type UbiImage,
  type UbiImageParseError,
} from "./ubiImage.js";
import {
  twoVolumeUbiImage,
  ubiImageWithEmbeddedPebHeaders,
  ubiImageWithLayoutPadding,
  ubiImageWithStaticGeometryEvidence,
  ubiImage,
  ubiLayoutPebs,
  ubiLebData,
  ubiVolumeTable,
  ubiVolumeTableSlots,
  UBI_FIXTURE_KERNEL,
  type UbiFixturePeb,
  type UbiFixtureVolumeRecord,
} from "./ubiImage.fixture.js";
import type { Result } from "../result.js";

const volumeZeroFirstLeb = (data: Uint8Array): UbiFixturePeb => ({
  kind: "leb",
  volId: 0,
  lnum: 0,
  data,
  sqnum: 2n,
});

const parse = (bytes: Buffer): Promise<Result<UbiImage, UbiImageParseError>> =>
  parseUbiImage(bytes.length, (offset, length) =>
    bytes.subarray(offset, offset + length),
  );

const image = async (bytes: Buffer): Promise<UbiImage> => {
  const parsed = await parse(bytes);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

const reassemble = async (bytes: Buffer, name: string): Promise<Buffer> => {
  const volume = (await image(bytes)).volumes.find((row) => row.name === name)!;
  return Buffer.concat(
    volume.ranges.map((range) =>
      bytes.subarray(range.offset, range.offset + range.length),
    ),
  );
};

const malformedResultContaining = (text: string) => ({
  ok: false,
  error: { kind: "malformed", message: expect.stringContaining(text) },
});

const RECORDS: readonly UbiFixtureVolumeRecord[] = [
  { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 4 },
];

it("decodes the volume table and per-volume facts of a two-volume image", async () => {
  const parsed = await image(twoVolumeUbiImage());
  expect(parsed.geometry).toMatchObject({
    pebSize: 2048,
    lebSize: 1920,
    pebCount: 9,
    vidHeaderOffset: 64,
    dataOffset: 128,
    imageSeq: 0x1234_5678,
    volumeTableSlots: 11,
  });
  expect(parsed).toMatchObject({
    mappedPebCount: 7,
    freePebCount: 1,
    erasedPebCount: 1,
    corruptPebCount: 0,
    layoutPebCount: 2,
    staleLebCopyCount: 1,
    interruptedCopyCount: 0,
    ignoredLebCount: 0,
    minEraseCounter: 1,
    maxEraseCounter: 9,
    volumeTable: { copiesFound: 2, copiesValid: 2, copiesAgree: true },
    limitations: [],
  });
  expect(parsed.volumes.map(({ ranges: _ranges, ...facts }) => facts)).toEqual([
    {
      id: 0,
      name: "kernel",
      nameBytesHex: null,
      path: "volumes/kernel",
      type: "static",
      reservedPebs: 2,
      alignment: 1,
      dataPad: 0,
      updateMarker: false,
      flags: 0,
      autoresize: false,
      usableLebSize: 1920,
      usedEbs: 2,
      mappedLebCount: 2,
      staleLebCopyCount: 0,
      missingLebCount: 0,
      firstMissingLeb: null,
      dataBytes: UBI_FIXTURE_KERNEL.length,
      extractRefusal: null,
      limitations: [],
    },
    {
      id: 1,
      name: "rootfs",
      nameBytesHex: null,
      path: "volumes/rootfs",
      type: "dynamic",
      reservedPebs: 4,
      alignment: 1,
      dataPad: 0,
      updateMarker: false,
      flags: 1,
      autoresize: true,
      usableLebSize: 1920,
      usedEbs: null,
      mappedLebCount: 2,
      staleLebCopyCount: 1,
      missingLebCount: 0,
      firstMissingLeb: null,
      dataBytes: 3840,
      extractRefusal: null,
      limitations: [],
    },
  ]);
});

it("reports bytes after a static payload that are not zero then erased padding", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
  ];
  const build = (tail: Buffer): Buffer => {
    const bytes = ubiImage([
      ...ubiLayoutPebs(records),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: Buffer.concat([Buffer.from("static payload"), tail]),
        sqnum: 2n,
        volType: "static",
        usedEbs: 1,
        dataSize: 14,
      },
    ]);
    return bytes;
  };
  const clean = await image(build(Buffer.from([0, 0, 0])));
  expect(clean.trailingDataPebCount).toBe(0);
  expect(clean.limitations).toEqual([]);
  for (const [tail, offset] of [
    [Buffer.from("HIDDEN"), 4238],
    [Buffer.from([0xff, 0]), 4239],
  ] as const) {
    const parsed = await image(build(tail));
    expect(parsed.trailingDataPebCount).toBe(1);
    expect(parsed.limitations).toEqual([
      expect.stringContaining(`first at offset ${String(offset)}`),
    ]);
    expect(parsed.volumes[0]?.extractRefusal).toBeNull();
  }
});

it("preserves the erased transition across reads and restarts it for each static volume", async () => {
  const geometry = { pebSize: 128 * 1024 };
  const records = [0, 1].map((id) => ({
    id,
    name: `kernel-${String(id)}`,
    type: "static" as const,
    reservedPebs: 1,
  }));
  const payload = Buffer.from("kept");
  const bytes = ubiImage(
    [
      ...ubiLayoutPebs(records, geometry),
      ...records.map(({ id }) => ({
        kind: "leb" as const,
        volId: id,
        lnum: 0,
        data: payload,
        sqnum: BigInt(id + 2),
        volType: "static" as const,
        usedEbs: 1,
      })),
    ],
    geometry,
  );
  const firstTail = 2 * geometry.pebSize + 128 + payload.length;
  const secondTail = firstTail + geometry.pebSize;
  bytes.fill(0, firstTail, firstTail + 64 * 1024 - 1);
  bytes.fill(0, secondTail, secondTail + 64 * 1024 + 1);
  expect((await image(bytes)).coverage).toBe("complete");
  const unexpected = firstTail + 64 * 1024;
  bytes[unexpected] = 0;
  bytes[secondTail + 64 * 1024 + 2] = 0x41;
  const parsed = await image(bytes);
  expect(parsed.coverage).toBe("unknown");
  expect(parsed.trailingDataPebCount).toBe(2);
  expect(parsed.limitations).toEqual([
    expect.stringContaining(`first at offset ${String(unexpected)}`),
  ]);
});

it("reports a short read of a static payload tail as truncated", async () => {
  const payload = Buffer.from("static payload");
  const bytes = ubiImage([
    ...ubiLayoutPebs([
      { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
    ]),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: payload,
      sqnum: 2n,
      volType: "static",
      usedEbs: 1,
      dataSize: payload.length,
    },
  ]);
  const tailStart = 2 * 2048 + 128 + payload.length;
  const result = await parseUbiImage(bytes.length, (offset, length) =>
    bytes.subarray(offset, offset + (offset === tailStart ? 1 : length)),
  );
  if (result.ok) throw new Error("Expected the short tail read to fail");
  expect(result.error.failure).toMatchObject({
    kind: "truncated",
    offset: tailStart,
    field: "eraseblock-trailing-data",
    extent: { availableBytes: 1, requiredBytes: bytes.length - tailStart },
  });
});

it("reports bytes in data_pad padding of an aligned volume", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic",
      reservedPebs: 1,
      alignment: 1024,
      dataPad: 896,
    },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("ROOTFS"),
      sqnum: 2n,
      dataPad: 896,
    },
  ]);
  expect((await image(bytes)).trailingDataPebCount).toBe(0);
  const hidden = Buffer.from(bytes);
  hidden[hidden.length - 1] = 0x41;
  const parsed = await image(hidden);
  expect(parsed.trailingDataPebCount).toBe(1);
  expect(parsed.limitations).toEqual([
    expect.stringContaining(`first at offset ${String(hidden.length - 1)}`),
  ]);
});

it("keeps the highest sqnum copy of a LEB and truncates a static volume at data_size", async () => {
  const bytes = twoVolumeUbiImage();
  expect((await reassemble(bytes, "kernel")).equals(UBI_FIXTURE_KERNEL)).toBe(
    true,
  );
  const rootfs = await reassemble(bytes, "rootfs");
  expect(rootfs.subarray(0, 8).toString("latin1")).toBe("ROOTFS-0");
  expect(rootfs.subarray(1920, 1928).toString("latin1")).toBe("ROOTFS-1");
  expect(rootfs.includes("STALE")).toBe(false);
});

it("recognizes UBI# with a valid header and refuses a bad CRC or version", () => {
  const bytes = twoVolumeUbiImage();
  expect(recognizeUbiImage(bytes.subarray(0, 64), bytes.length)).toEqual({
    state: "recognized",
  });
  expect(recognizeUbiImage(Buffer.from("UBI"), 3)).toBeUndefined();
  const badCrc = Buffer.from(bytes.subarray(0, 64));
  badCrc.writeUInt32BE(0, 60);
  expect(recognizeUbiImage(badCrc, bytes.length)).toEqual({
    state: "refused",
    reason: expect.stringContaining("erase-counter header CRC mismatch"),
  });
  const badVersion = ubiImage([{ kind: "free" }, { kind: "free" }]);
  badVersion[4] = 2;
  badVersion.writeUInt32BE(~crc32(badVersion.subarray(0, 60)) >>> 0, 60);
  expect(recognizeUbiImage(badVersion, badVersion.length)).toEqual({
    state: "refused",
    reason: expect.stringContaining("version 2 is unsupported"),
  });
});

it("refuses a UBI# file too short to hold the erase-counter header", () => {
  const header = twoVolumeUbiImage().subarray(0, 64);
  for (const size of [4, 32, 63]) {
    const truncated = Buffer.from(header.subarray(0, size));
    expect(recognizeUbiImage(truncated, truncated.length)).toEqual({
      state: "refused",
      reason: expect.stringContaining(
        `erase-counter header is truncated: the file holds ${String(size)} of its 64 bytes`,
      ),
    });
  }
  expect(recognizeUbiImage(header.subarray(0, 8), 4096)).toEqual({
    state: "recognized",
  });
});

it("reports a UBI# file too short for the erase-counter header as truncated", async () => {
  const header = twoVolumeUbiImage().subarray(0, 64);
  for (const size of [4, 32, 63]) {
    const truncated = Buffer.from(header.subarray(0, size));
    expect(await parse(truncated)).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        failure: {
          format: "ubi-image",
          offset: 0,
          field: "erase-counter",
          extent: { availableBytes: size, requiredBytes: 64 },
        },
      },
    });
  }
  expect(await parse(Buffer.from("NOPE"))).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("skips PEBs with a bad EC or VID header CRC and names the limitation", async () => {
  const records = RECORDS;
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    volumeZeroFirstLeb(ubiLebData(0x30, "LEB0")),
    {
      kind: "leb",
      volId: 0,
      lnum: 1,
      data: ubiLebData(0x31, "BADVID"),
      sqnum: 3n,
      vidCrc: 0,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 1,
      data: ubiLebData(0x31, "BADEC"),
      sqnum: 4n,
      ecCrc: 0,
    },
  ]);
  const parsed = await image(bytes);
  expect(parsed.corruptPebCount).toBe(2);
  expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.corruptPebs);
  expect(parsed.volumes[0]).toMatchObject({
    mappedLebCount: 1,
    extractRefusal: "lost_lebs",
    dataBytes: null,
  });
});

describe("a volume whose only LEB sits in a corrupt PEB", () => {
  const lostImage = (
    type: "dynamic" | "static",
    corruption: { readonly vidCrc: number } | { readonly ecCrc: number },
  ) =>
    ubiImage([
      ...ubiLayoutPebs([{ id: 0, name: "kernel", type, reservedPebs: 2 }]),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x30, "KERNEL"),
        sqnum: 2n,
        ...(type === "static" ? { usedEbs: 1 } : {}),
        ...corruption,
      },
    ]);

  it.each([
    ["static", "VID", { vidCrc: 0 }],
    ["static", "EC", { ecCrc: 0 }],
    ["dynamic", "VID", { vidCrc: 0 }],
    ["dynamic", "EC", { ecCrc: 0 }],
  ] as const)(
    "refuses a %s volume behind a bad %s header CRC instead of serving it empty",
    async (type, _header, bad) => {
      const parsed = await image(lostImage(type, bad));
      expect(parsed.corruptPebCount).toBe(1);
      expect(parsed.volumes[0]).toMatchObject({
        name: "kernel",
        usedEbs: null,
        mappedLebCount: 0,
        extractRefusal: "lost_lebs",
        dataBytes: null,
        ranges: [],
        limitations: [UBI_IMAGE_LIMITATIONS.lostLebs],
      });
      expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.lostLebs);
    },
  );

  it("still reads an unmapped volume as empty without corrupt PEBs", async () => {
    const parsed = await image(
      ubiImage(
        ubiLayoutPebs([
          { id: 0, name: "kernel", type: "static", reservedPebs: 2 },
        ]),
      ),
    );
    expect(parsed.volumes[0]).toMatchObject({
      usedEbs: 0,
      extractRefusal: null,
      dataBytes: 0,
    });
  });
});

it("refuses a dynamic volume with a missing LEB instead of inventing bytes", async () => {
  const bytes = ubiImage([
    ...ubiLayoutPebs(RECORDS),
    volumeZeroFirstLeb(ubiLebData(0x30)),
    {
      kind: "leb",
      volId: 0,
      lnum: 2,
      data: ubiLebData(0x32),
      sqnum: 3n,
    },
  ]);
  const [volume] = (await image(bytes)).volumes;
  expect(volume).toMatchObject({
    extractRefusal: "missing_lebs",
    missingLebCount: 1,
    firstMissingLeb: 1,
    dataBytes: null,
    ranges: [],
    limitations: [UBI_IMAGE_LIMITATIONS.missingLebs],
  });
});

it("refuses a static volume whose LEBs disagree on used_ebs", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 2 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: ubiLebData(0x30),
      sqnum: 2n,
      volType: "static",
      usedEbs: 2,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 1,
      data: Buffer.from("x"),
      sqnum: 3n,
      volType: "static",
      usedEbs: 1,
    },
  ]);
  expect((await image(bytes)).volumes[0]).toMatchObject({
    extractRefusal: "invalid_static_size",
    usedEbs: null,
  });
});

it("uses the first valid volume table copy and names a disagreement", async () => {
  const slots = ubiVolumeTableSlots();
  const first = ubiVolumeTable(RECORDS, slots);
  const second = ubiVolumeTable([{ ...RECORDS[0]!, name: "renamed" }], slots);
  const disagreeing = await image(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [first, second]),
      { kind: "free" },
    ]),
  );
  expect(disagreeing.volumeTable).toMatchObject({
    copiesValid: 2,
    copiesAgree: false,
    sourceLnum: 0,
  });
  expect(disagreeing.volumes[0]?.name).toBe("rootfs");
  expect(disagreeing.limitations).toContain(
    UBI_IMAGE_LIMITATIONS.volumeTableDisagreement,
  );

  const corrupt = Buffer.from(first);
  corrupt[20] = 0x7a;
  const fallback = await image(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [corrupt, second]),
      { kind: "free" },
    ]),
  );
  expect(fallback.volumeTable).toMatchObject({
    copiesFound: 2,
    copiesValid: 1,
    copiesAgree: null,
    sourceLnum: 1,
  });
  expect(fallback.volumes[0]?.name).toBe("renamed");
  expect(fallback.limitations).toContain(
    UBI_IMAGE_LIMITATIONS.volumeTableSingleCopy,
  );

  const none = await parse(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [corrupt, corrupt]),
      { kind: "free" },
    ]),
  );
  expect(none).toMatchObject(
    malformedResultContaining("no valid volume table"),
  );
});

it("refuses an inconsistent eraseblock size or header layout", async () => {
  const bytes = twoVolumeUbiImage();
  expect(await parse(bytes.subarray(0, bytes.length - 512))).toMatchObject(
    malformedResultContaining("is not a multiple of the 2048-byte"),
  );
  expect(await parse(bytes.subarray(0, 2048))).toMatchObject({
    ok: false,
    error: {
      message: expect.stringContaining("no second erase-counter header"),
    },
  });
  const mixed = Buffer.concat([
    bytes.subarray(0, 4096),
    ubiImage([{ kind: "free" }], { imageSeq: 7 }),
  ]);
  expect(await parse(mixed)).toMatchObject({
    ok: false,
    error: {
      message: expect.stringContaining(
        "declares image_seq 7, which differs from image_seq 305419896",
      ),
    },
  });
});

it("treats a zero image sequence as unspecified, as Linux UBI attach does", async () => {
  const legacy = ubiImage([{ kind: "free" }], { imageSeq: 0 });
  const tail = (imageSeq: number) =>
    ubiImage([volumeZeroFirstLeb(ubiLebData(0x30))], { imageSeq });
  const zeroFirst = (later: Buffer) =>
    Buffer.concat([
      ubiImage(ubiLayoutPebs(RECORDS), { imageSeq: 0 }),
      legacy,
      later,
    ]);
  const parsed = await image(zeroFirst(tail(0x1234_5678)));
  expect(parsed.geometry).toMatchObject({
    pebSize: 2048,
    imageSeq: 0x1234_5678,
  });
  expect(parsed.volumes[0]).toMatchObject({ dataBytes: 1920 });
  expect(
    (
      await image(
        Buffer.concat([
          ubiImage(ubiLayoutPebs(RECORDS).slice(0, 1)),
          legacy,
          ubiImage(ubiLayoutPebs(RECORDS).slice(1)),
        ]),
      )
    ).geometry,
  ).toMatchObject({ pebSize: 2048, pebCount: 3, imageSeq: 0x1234_5678 });
  expect(
    await parse(Buffer.concat([zeroFirst(tail(5)), tail(6)])),
  ).toMatchObject({
    ok: false,
    error: {
      message: expect.stringContaining(
        "eraseblock 4 declares image_seq 6, which differs from image_seq 5",
      ),
    },
  });
});

it("ignores LEBs of volumes without a volume table record", async () => {
  const bytes = ubiImage([
    ...ubiLayoutPebs(RECORDS),
    { kind: "leb", volId: 5, lnum: 0, data: ubiLebData(0x35), sqnum: 2n },
    { kind: "leb", volId: 0, lnum: 9, data: ubiLebData(0x39), sqnum: 3n },
  ]);
  const parsed = await image(bytes);
  expect(parsed.ignoredLebCount).toBe(2);
  expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.ignoredLebs);
  expect(parsed.volumes[0]).toMatchObject({ dataBytes: 0, mappedLebCount: 0 });
});

it("normalizes unsafe and duplicate volume names into distinct paths", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "../etc", type: "dynamic", reservedPebs: 1 },
    { id: 1, name: "a/b", type: "dynamic", reservedPebs: 1 },
    { id: 2, name: "a_b", type: "dynamic", reservedPebs: 1 },
  ];
  const parsed = await image(
    ubiImage([...ubiLayoutPebs(records), { kind: "free" }]),
  );
  expect(parsed.volumes.map((volume) => volume.path)).toEqual([
    "volumes/_etc",
    "volumes/a_b",
    "volumes/a_b-1",
  ]);
});

describe("a volume table copy whose names Linux UBI attach rejects", () => {
  const slots = ubiVolumeTableSlots();
  const named = (...names: readonly (string | Buffer)[]) =>
    ubiVolumeTable(
      names.map((name, id) => ({
        id,
        name: "",
        nameBytes: Buffer.from(name),
        type: "dynamic",
        reservedPebs: 1,
      })),
      slots,
    );
  const unterminated = () => {
    const table = named("rootfs");
    table.writeUInt16BE(5, 14);
    table.writeUInt32BE(~crc32(table.subarray(0, 168)) >>> 0, 168);
    return table;
  };

  it.each([
    ["an embedded NUL", () => named("a\0b"), "outside the UBI layout"],
    ["a leading NUL", () => named("\0ab"), "outside the UBI layout"],
    ["no NUL after name_len", unterminated, "outside the UBI layout"],
    [
      "a repeated name",
      () => named("rootfs", "rootfs"),
      "records 0 and 1 have the same name",
    ],
  ])("refuses a name with %s", async (_case, table, reason) => {
    const fallback = await image(
      ubiImage([
        ...ubiLayoutPebs(RECORDS, {}, [
          table(),
          ubiVolumeTable(RECORDS, slots),
        ]),
        { kind: "free" },
      ]),
    );
    expect(fallback.volumeTable).toMatchObject({
      copiesFound: 2,
      copiesValid: 1,
      sourceLnum: 1,
    });
    expect(fallback.volumes.map((volume) => volume.name)).toEqual(["rootfs"]);

    const none = await parse(
      ubiImage([
        ...ubiLayoutPebs(RECORDS, {}, [table(), table()]),
        { kind: "free" },
      ]),
    );
    expect(none).toMatchObject(
      malformedResultContaining("no valid volume table"),
    );
    expect(none).toMatchObject(malformedResultContaining(reason));
  });
});

it("counts missing LEBs from mapped entries when a volume declares billions", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "huge", type: "static", reservedPebs: 0xffff_fff0 },
    { id: 1, name: "sparse", type: "dynamic", reservedPebs: 0xffff_fff0 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: ubiLebData(0x30),
      sqnum: 2n,
      volType: "static",
      usedEbs: 0xffff_fff0,
    },
    { kind: "leb", volId: 1, lnum: 0, data: ubiLebData(0x31), sqnum: 3n },
    {
      kind: "leb",
      volId: 1,
      lnum: 0xffff_ffe0,
      data: ubiLebData(0x32),
      sqnum: 4n,
    },
  ]);
  const [huge, sparse] = (await image(bytes)).volumes;
  expect(huge).toMatchObject({
    extractRefusal: "missing_lebs",
    missingLebCount: 0xffff_ffef,
    firstMissingLeb: 1,
  });
  expect(sparse).toMatchObject({
    extractRefusal: "missing_lebs",
    missingLebCount: 0xffff_ffdf,
    firstMissingLeb: 1,
  });
});

it("refuses a PEB size measured across a skipped eraseblock", async () => {
  const bytes = ubiImage([
    ...ubiLayoutPebs(RECORDS).slice(0, 1),
    { kind: "erased" },
    ...ubiLayoutPebs(RECORDS).slice(1),
    volumeZeroFirstLeb(ubiLebData(0x30)),
  ]);
  expect(await parse(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { offset: 6144 },
      message: expect.stringContaining("eraseblock size is ambiguous"),
    },
  });
});

describe("interrupted wear-leveling copies", () => {
  const copied = (dataCrc?: number) =>
    ubiImage([
      ...ubiLayoutPebs(RECORDS),
      volumeZeroFirstLeb(ubiLebData(0x30, "ORIGINAL")),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x31, "COPY"),
        sqnum: 3n,
        copyFlag: true,
        ...(dataCrc === undefined ? {} : { dataCrc }),
      },
    ]);

  it("keeps a newer copy whose data CRC verifies", async () => {
    const bytes = copied();
    expect(
      (await reassemble(bytes, "rootfs")).subarray(0, 4).toString("latin1"),
    ).toBe("COPY");
    expect(await image(bytes)).toMatchObject({
      interruptedCopyCount: 0,
      staleLebCopyCount: 1,
    });
  });

  it("falls back to the older copy when the newer copy's data CRC fails", async () => {
    const bytes = copied(0);
    expect(
      (await reassemble(bytes, "rootfs")).subarray(0, 8).toString("latin1"),
    ).toBe("ORIGINAL");
    const parsed = await image(bytes);
    expect(parsed.interruptedCopyCount).toBe(1);
    expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.interruptedCopy);
  });

  const bothCopies = (olderCrc?: number) =>
    ubiImage([
      ...ubiLayoutPebs(RECORDS),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x30, "OLDCOPY"),
        sqnum: 2n,
        copyFlag: true,
        ...(olderCrc === undefined ? {} : { dataCrc: olderCrc }),
      },
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: ubiLebData(0x31, "NEWCOPY"),
        sqnum: 3n,
        copyFlag: true,
        dataCrc: 0,
      },
    ]);

  it("falls back to an older wear-leveling copy whose data CRC verifies", async () => {
    const bytes = bothCopies();
    expect(
      (await reassemble(bytes, "rootfs")).subarray(0, 7).toString("latin1"),
    ).toBe("OLDCOPY");
    expect((await image(bytes)).volumes[0]?.extractRefusal).toBeNull();
  });

  it("refuses the volume when both competing copies fail their data CRC", async () => {
    const parsed = await image(bothCopies(0));
    expect(parsed.interruptedCopyCount).toBe(1);
    expect(parsed.volumes[0]).toMatchObject({
      name: "rootfs",
      mappedLebCount: 1,
      staleLebCopyCount: 1,
      dataBytes: null,
      ranges: [],
      extractRefusal: "unverified_copy",
    });
    expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.unverifiedCopy);
  });
});

describe("unverified wear-leveling copies of the layout volume", () => {
  const unverifiedLayoutLeb = (
    lnum: 0 | 1,
    table: Uint8Array,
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

  it("ignores an unverified layout LEB 0 and uses the sound layout LEB 1 table", async () => {
    const slots = ubiVolumeTableSlots();
    const staleTable = ubiVolumeTable(
      [{ id: 0, name: "stale", type: "dynamic", reservedPebs: 1 }],
      slots,
    );
    const soundTable = ubiVolumeTable(
      [{ id: 0, name: "current", type: "dynamic", reservedPebs: 4 }],
      slots,
    );
    const bytes = ubiImage([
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
    ]);
    const parsed = await image(bytes);
    expect(parsed.volumeTable).toMatchObject({
      copiesFound: 1,
      copiesValid: 1,
      copiesAgree: null,
      sourceLnum: 1,
    });
    expect(parsed.volumes).toMatchObject([
      {
        id: 0,
        name: "current",
        reservedPebs: 4,
        mappedLebCount: 1,
        dataBytes: 1920,
        extractRefusal: null,
      },
    ]);
    expect(parsed.interruptedCopyCount).toBe(1);
    expect(parsed.limitations).toContain(
      UBI_IMAGE_LIMITATIONS.volumeTableSingleCopy,
    );
    expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.interruptedCopy);
    expect(
      (await reassemble(bytes, "current")).subarray(0, 7).toString("latin1"),
    ).toBe("CURRENT");
  });

  it("refuses the image when both layout LEBs are unverified wear-leveling copies", async () => {
    const slots = ubiVolumeTableSlots();
    const table = ubiVolumeTable(RECORDS, slots);
    const bytes = ubiImage([
      ...unverifiedLayoutLeb(0, table, 1n),
      ...unverifiedLayoutLeb(1, table, 3n),
    ]);
    expect(await parse(bytes)).toMatchObject(
      malformedResultContaining("no valid volume table"),
    );
  });
});

it("classifies a wear-leveling copy with data_size beyond leb_size - data_pad as corrupt", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic",
      reservedPebs: 1,
      alignment: 1000,
      dataPad: 920,
    },
  ];
  const original = ubiLebData(0x30, "ORIGINAL");
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: original,
      sqnum: 2n,
      dataPad: 920,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: ubiLebData(0x31, "OVERSIZE"),
      sqnum: 3n,
      dataPad: 920,
      dataSize: 1500,
      copyFlag: true,
    },
  ]);
  const parsed = await image(bytes);
  const oversizedPeb = classifyUbiPeb(
    bytes.subarray(
      3 * parsed.geometry.pebSize,
      3 * parsed.geometry.pebSize + parsed.geometry.headerReadBytes,
    ),
    3,
    parsed.geometry,
  );
  expect(oversizedPeb).toEqual({
    ok: true,
    value: {
      state: "corrupt",
      reason: expect.stringContaining(
        "data_size 1500 and data_pad 920, which do not fit a 1920-byte logical eraseblock",
      ),
      ec: { eraseCounter: 1n, imageSeq: parsed.geometry.imageSeq },
      vidMinPebSize: 128 + 920 + 1500,
    },
  });
  expect(parsed).toMatchObject({
    corruptPebCount: 1,
    mappedPebCount: 3,
    staleLebCopyCount: 0,
    interruptedCopyCount: 0,
  });
  expect(parsed.limitations).toContain(UBI_IMAGE_LIMITATIONS.corruptPebs);
  expect(parsed.volumes[0]).toMatchObject({
    name: "rootfs",
    usableLebSize: 1000,
    mappedLebCount: 1,
    staleLebCopyCount: 0,
    dataBytes: 1000,
    extractRefusal: null,
    ranges: [{ lnum: 0, peb: 2, offset: 2 * 2048 + 128, length: 1000 }],
  });
  expect(
    (await reassemble(bytes, "rootfs")).equals(original.subarray(0, 1000)),
  ).toBe(true);
});

it("refuses a static volume whose nonfinal LEB is short", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 2 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("short"),
      sqnum: 2n,
      volType: "static",
      usedEbs: 2,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 1,
      data: Buffer.from("last"),
      sqnum: 3n,
      volType: "static",
      usedEbs: 2,
    },
  ]);
  expect((await image(bytes)).volumes[0]).toMatchObject({
    extractRefusal: "invalid_static_size",
    dataBytes: null,
    ranges: [],
  });
});

it("refuses a volume whose VID type or data_pad differs from its record", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "typed", type: "dynamic", reservedPebs: 2 },
    {
      id: 1,
      name: "padded",
      type: "dynamic",
      reservedPebs: 2,
      alignment: 928,
      dataPad: 64,
    },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("static payload"),
      sqnum: 2n,
      volType: "static",
      usedEbs: 1,
    },
    { kind: "leb", volId: 1, lnum: 0, data: ubiLebData(0x31), sqnum: 3n },
  ]);
  const volumes = (await image(bytes)).volumes;
  for (const volume of volumes)
    expect(volume).toMatchObject({
      extractRefusal: "vid_record_mismatch",
      dataBytes: null,
      ranges: [],
      limitations: [UBI_IMAGE_LIMITATIONS.vidRecordMismatch],
    });
});

it("keeps the stored bytes of a volume name that is not valid UTF-8", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "",
      nameBytes: Buffer.from([0x61, 0xff]),
      type: "dynamic",
      reservedPebs: 1,
    },
    {
      id: 1,
      name: "",
      nameBytes: Buffer.from([0x61, 0xfe]),
      type: "dynamic",
      reservedPebs: 1,
    },
    { id: 2, name: "caf\u00e9", type: "dynamic", reservedPebs: 1 },
  ];
  const parsed = await image(
    ubiImage([...ubiLayoutPebs(records), { kind: "free" }]),
  );
  expect(
    parsed.volumes.map(({ name, nameBytesHex }) => ({ name, nameBytesHex })),
  ).toEqual([
    { name: "a\ufffd", nameBytesHex: "61ff" },
    { name: "a\ufffd", nameBytesHex: "61fe" },
    { name: "caf\u00e9", nameBytesHex: null },
  ]);
});

it("refuses an eraseblock size that also fits with erased eraseblocks between", async () => {
  const geometry = { pebSize: 32 * 1024 };
  const [layout0, layout1] = ubiLayoutPebs(RECORDS, geometry);
  const rootfs = {
    kind: "leb" as const,
    volId: 0,
    lnum: 0,
    data: Buffer.from("ROOTFS"),
    sqnum: 2n,
  };
  const alternating = ubiImage(
    [
      layout0!,
      { kind: "erased" },
      layout1!,
      { kind: "erased" },
      rootfs,
      { kind: "erased" },
    ],
    geometry,
  );
  expect(await parse(alternating)).toMatchObject(
    malformedResultContaining("also fits a 32768-byte eraseblock size"),
  );

  const wide = { pebSize: 64 * 1024 };
  const full = ubiImage(
    [
      ...ubiLayoutPebs(RECORDS, wide),
      { ...rootfs, data: Buffer.alloc(64 * 1024 - 128, 0x52) },
    ],
    wide,
  );
  const parsedFull = await image(full);
  expect(parsedFull.geometry).toMatchObject({ pebSize: 65536, pebCount: 3 });
  expect(parsedFull.volumes[0]).toMatchObject({ dataBytes: 65408 });
});

it("refuses a truncated image when embedded headers suggest a larger eraseblock", async () => {
  const bytes = ubiImageWithEmbeddedPebHeaders();
  expect((await image(bytes)).geometry.pebSize).toBe(32_768);
  expect(await parse(bytes.subarray(0, 73_728))).toMatchObject(
    malformedResultContaining("32768-byte eraseblock size"),
  );
});

it("refuses an image whose next erase-counter header disagrees with the first", async () => {
  const geometry = { pebSize: 32 * 1024 };
  const [layout0, layout1] = ubiLayoutPebs(RECORDS, geometry);
  const rootfs = {
    kind: "leb" as const,
    volId: 0,
    lnum: 0,
    data: Buffer.from("ROOTFS"),
    sqnum: 2n,
  };
  const withSecond = (second: Buffer) =>
    Buffer.concat([
      ubiImage([layout0!], geometry),
      second,
      ubiImage([layout1!, { kind: "erased" }], geometry),
    ]);
  expect(
    await parse(withSecond(ubiImage([rootfs], { ...geometry, imageSeq: 7 }))),
  ).toMatchObject(
    malformedResultContaining(
      "eraseblock 1 declares image_seq 7, which differs",
    ),
  );
  expect(
    await parse(
      withSecond(
        ubiImage([rootfs], {
          ...geometry,
          vidHeaderOffset: 128,
          dataOffset: 192,
        }),
      ),
    ),
  ).toMatchObject(
    malformedResultContaining(
      "eraseblock 1 declares vid_hdr_offset 128 and data_offset 192",
    ),
  );

  const alternating = Buffer.concat(
    [layout0!, rootfs, layout1!, { kind: "free" as const }].map((peb, index) =>
      ubiImage([peb], { ...geometry, imageSeq: index % 2 === 0 ? 5 : 6 }),
    ),
  );
  expect(await parse(alternating)).toMatchObject({
    ok: false,
    error: {
      message: expect.stringContaining(
        "eraseblock 1 declares image_seq 6, which differs from image_seq 5",
      ),
    },
  });
});

it("accepts an eraseblock size whose volume table padding rules out the smaller one", async () => {
  const parsed = await image(ubiImageWithLayoutPadding(10_240, 4096));
  expect(parsed.geometry).toMatchObject({ pebSize: 131072, pebCount: 3 });
  expect(parsed.volumes[0]).toMatchObject({
    name: "rootfs",
    alignment: 10_240,
    dataPad: 4096,
  });

  const unaligned = ubiImageWithLayoutPadding(1, 0);
  expect(await parse(unaligned)).toMatchObject({
    ok: false,
    error: {
      message: expect.stringContaining(
        "also fits a 65536-byte eraseblock size",
      ),
    },
  });
});

it("refuses two copies of one LEB that share a sequence number", async () => {
  const copy = (lnum: number, fill: number, volId = 0) => ({
    kind: "leb" as const,
    volId,
    lnum,
    data: ubiLebData(fill),
    sqnum: 2n,
  });
  expect(
    await parse(
      ubiImage([...ubiLayoutPebs(RECORDS), copy(0, 0x30), copy(0, 0x31)]),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { offset: 3 * 2048 },
      message: expect.stringContaining(
        "eraseblocks 2 and 3 both hold LEB 0 of volume 0 with sqnum 2",
      ),
    },
  });
  const [layout0] = ubiLayoutPebs(RECORDS);
  expect(
    await parse(
      ubiImage([layout0!, ...ubiLayoutPebs(RECORDS), { kind: "free" }]),
    ),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("so neither copy is newer") },
  });
  expect(
    (
      await image(
        ubiImage([...ubiLayoutPebs(RECORDS), copy(0, 0x30), copy(1, 0x31)]),
      )
    ).volumes[0],
  ).toMatchObject({ dataBytes: 3840 });
});

it("rejects a volume table record whose data_pad is not leb_size % alignment", async () => {
  const slots = ubiVolumeTableSlots();
  const padded = (alignment: number, dataPad: number) =>
    ubiVolumeTable([{ ...RECORDS[0]!, alignment, dataPad }], slots);
  const bad = padded(1, 1);
  const fallback = await image(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [bad, ubiVolumeTable(RECORDS, slots)]),
      { kind: "free" },
    ]),
  );
  expect(fallback.volumeTable).toMatchObject({ copiesValid: 1, sourceLnum: 1 });
  expect(fallback.volumes[0]).toMatchObject({
    dataPad: 0,
    usableLebSize: 1920,
  });
  expect(
    await parse(
      ubiImage([...ubiLayoutPebs(RECORDS, {}, [bad, bad]), { kind: "free" }]),
    ),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("outside the UBI layout") },
  });
  const aligned = await image(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [padded(1000, 920), padded(1000, 920)]),
      { kind: "free" },
    ]),
  );
  expect(aligned.volumes[0]).toMatchObject({
    alignment: 1000,
    usableLebSize: 1000,
  });
});

it("refuses a mapped static LEB that declares zero used_ebs", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 2 },
    { id: 1, name: "empty", type: "static", reservedPebs: 2 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("payload"),
      sqnum: 2n,
      volType: "static",
      usedEbs: 0,
    },
  ]);
  const [kernel, empty] = (await image(bytes)).volumes;
  expect(kernel).toMatchObject({
    extractRefusal: "invalid_static_size",
    mappedLebCount: 1,
    dataBytes: null,
    ranges: [],
    limitations: [UBI_IMAGE_LIMITATIONS.invalidStaticSize],
  });
  expect(empty).toMatchObject({
    extractRefusal: null,
    usedEbs: 0,
    dataBytes: 0,
  });
});

const withEcField = (
  bytes: Buffer,
  peb: number,
  pebSize: number,
  write: (header: Buffer) => void,
): Buffer => {
  const copy = Buffer.from(bytes);
  const header = copy.subarray(peb * pebSize, peb * pebSize + 64);
  write(header);
  header.writeUInt32BE(~crc32(header.subarray(0, 60)) >>> 0, 60);
  return copy;
};

it("refuses a header on a smaller grid beyond the spacing check", async () => {
  const erased = { kind: "erased" as const };
  const [layout0, layout1] = ubiLayoutPebs(RECORDS);
  const bytes = ubiImage([
    layout0!,
    erased,
    layout1!,
    erased,
    volumeZeroFirstLeb(ubiLebData(0x30)),
    erased,
    erased,
    erased,
    erased,
    erased,
    { kind: "leb", volId: 0, lnum: 1, data: ubiLebData(0x31), sqnum: 3n },
    { kind: "free" },
  ]);
  expect(await parse(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { offset: 11 * 2048 },
      message: expect.stringContaining(
        "contradicts the 4096-byte eraseblock size",
      ),
    },
  });
});

it("refuses a smaller-grid header after written positions and on a finer grid", async () => {
  const erased = { kind: "erased" as const };
  const [layout0, layout1] = ubiLayoutPebs(RECORDS);
  const pebs: UbiFixturePeb[] = Array.from({ length: 24 }, () => erased);
  pebs[0] = layout0!;
  pebs[2] = {
    kind: "leb",
    volId: 0,
    lnum: 1,
    data: ubiLebData(0x31),
    sqnum: 9n,
    ecCrc: 0,
  };
  pebs[4] = layout1!;
  pebs[8] = volumeZeroFirstLeb(ubiLebData(0x30));
  pebs[21] = { kind: "free" };
  expect(await parse(ubiImage(pebs))).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { offset: 21 * 2048 },
      message: expect.stringContaining(
        "contradicts the 8192-byte eraseblock size",
      ),
    },
  });
});

it("accepts an eraseblock size whose static LEB cannot fit the smaller one", async () => {
  const wide = { pebSize: 64 * 1024 };
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
  ];
  const data = Buffer.alloc(64 * 1024 - 128, 0x4b);
  data.fill(0xff, 32 * 1024 - 128, 32 * 1024);
  const parsed = await image(
    ubiImage(
      [
        ...ubiLayoutPebs(records, wide),
        {
          kind: "leb",
          volId: 0,
          lnum: 0,
          data,
          sqnum: 2n,
          volType: "static",
          usedEbs: 1,
        },
      ],
      wide,
    ),
  );
  expect(parsed.geometry).toMatchObject({ pebSize: 65536, pebCount: 3 });
  expect(parsed.volumes[0]).toMatchObject({ dataBytes: data.length });
});

it("probes finer PEB divisors even when a coarser divisor fails volume-table padding", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic",
      reservedPebs: 1,
      alignment: 12_288,
      dataPad: 4096,
    },
  ];
  const erasedOffGrid = Buffer.alloc(
    wide.pebSize - wide.dataOffset - 4096,
    0x52,
  );
  for (const pos of [32 * 1024, 64 * 1024, 96 * 1024]) {
    erasedOffGrid.fill(
      0xff,
      pos - wide.dataOffset,
      pos - wide.dataOffset + 256,
    );
  }
  const ambiguous = ubiImage(
    [
      ...ubiLayoutPebs(records, wide),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: erasedOffGrid,
        sqnum: 2n,
        dataPad: 4096,
      },
    ],
    wide,
  );
  expect(await parse(ambiguous)).toMatchObject(
    malformedResultContaining("32768-byte eraseblock size"),
  );

  const written = Buffer.from(erasedOffGrid);
  written.fill(
    0x52,
    32 * 1024 - wide.dataOffset,
    32 * 1024 - wide.dataOffset + 256,
  );
  const unambiguous = ubiImage(
    [
      ...ubiLayoutPebs(records, wide),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: written,
        sqnum: 2n,
        dataPad: 4096,
      },
    ],
    wide,
  );
  expect(await parse(unambiguous)).toMatchObject({
    ok: true,
    value: { geometry: { pebSize: 128 * 1024, pebCount: 3 } },
  });
});

it("does not let an orphan VID with oversized data_size hide a real smaller-grid EC header", async () => {
  const narrow = { pebSize: 32 * 1024, dataOffset: 128 };
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 2 },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, narrow);
  const bytes = ubiImage(
    [
      layout0!,
      { kind: "erased" },
      layout1!,
      { kind: "erased" },
      volumeZeroFirstLeb(
        Buffer.alloc(narrow.pebSize - narrow.dataOffset, 0x41),
      ),
      { kind: "erased" },
      {
        kind: "leb",
        volId: 99,
        lnum: 0,
        data: Buffer.alloc(narrow.pebSize - narrow.dataOffset, 0x42),
        dataSize: 40_000,
        sqnum: 3n,
      },
      { kind: "free" },
    ],
    narrow,
  );
  expect(await parse(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { offset: 7 * narrow.pebSize },
      message: expect.stringContaining("65536-byte eraseblock size"),
    },
  });
});

it("preserves smaller-PEB ambiguity when an off-grid EC header is corrupt", async () => {
  const narrow = { pebSize: 128 * 1024, dataOffset: 4096 };
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, narrow);
  const bytes = ubiImage(
    [
      layout0!,
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: Buffer.alloc(narrow.pebSize - narrow.dataOffset, 0x52),
        sqnum: 2n,
        ecCrc: 0,
      },
      layout1!,
      { kind: "erased" },
    ],
    narrow,
  );
  expect(await parse(bytes)).toMatchObject(
    malformedResultContaining("131072-byte eraseblock size"),
  );
});

it("refuses a dynamic volume with a corrupt trailing PEB instead of truncating it", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 2 },
    { id: 1, name: "full", type: "dynamic", reservedPebs: 1 },
  ];
  for (const corruption of [{ ecCrc: 0 }, { vidCrc: 0 }] as const) {
    const bytes = ubiImage(
      [
        ...ubiLayoutPebs(records, wide),
        volumeZeroFirstLeb(Buffer.alloc(lebBytes, 0x30)),
        {
          kind: "leb",
          volId: 0,
          lnum: 1,
          data: Buffer.alloc(lebBytes, 0x31),
          sqnum: 3n,
          ...corruption,
        },
        {
          kind: "leb",
          volId: 1,
          lnum: 0,
          data: Buffer.alloc(lebBytes, 0x32),
          sqnum: 4n,
        },
      ],
      wide,
    );
    const parsed = await image(bytes);
    expect(parsed.corruptPebCount).toBe(1);
    expect(parsed.volumes[0]).toMatchObject({
      name: "rootfs",
      mappedLebCount: 1,
      extractRefusal: "lost_lebs",
      dataBytes: null,
      ranges: [],
    });
    expect(parsed.volumes[1]).toMatchObject({
      name: "full",
      mappedLebCount: 1,
      extractRefusal: null,
      dataBytes: lebBytes,
    });
  }
});

it("probes the full grid of a passed-over non-dividing candidate beyond the prefix window", async () => {
  const real = { pebSize: 128 * 1024, dataOffset: 4096 };
  const trial = { pebSize: 192 * 1024, dataOffset: 4096 };
  const realLeb = real.pebSize - real.dataOffset - 61_440;
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic",
      reservedPebs: 9,
      alignment: 65_536,
      dataPad: 61_440,
    },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, real);
  const fakeHeader = ubiImage(
    [
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: Buffer.alloc(realLeb, 0x52),
        sqnum: 20n,
        dataPad: 61_440,
      },
    ],
    trial,
  ).subarray(0, real.dataOffset);
  const lebWithFake = (lnum: number, sqnum: bigint): UbiFixturePeb => {
    const data = Buffer.alloc(realLeb, 0x40 + lnum);
    fakeHeader.copy(data, 64 * 1024 - real.dataOffset);
    return {
      kind: "leb",
      volId: 0,
      lnum,
      data,
      sqnum,
      dataPad: 61_440,
    };
  };
  const pebs: UbiFixturePeb[] = [
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.alloc(realLeb, 0x30),
      sqnum: 2n,
      dataPad: 61_440,
    },
    lebWithFake(1, 3n),
    {
      kind: "leb",
      volId: 0,
      lnum: 2,
      data: Buffer.alloc(realLeb, 0x32),
      sqnum: 4n,
      dataPad: 61_440,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 3,
      data: Buffer.alloc(realLeb, 0x33),
      sqnum: 5n,
      dataPad: 61_440,
    },
    lebWithFake(4, 6n),
    {
      kind: "leb",
      volId: 0,
      lnum: 5,
      data: Buffer.alloc(realLeb, 0x35),
      sqnum: 7n,
      dataPad: 61_440,
    },
    layout0!,
    { kind: "free" },
    {
      kind: "leb",
      volId: 0,
      lnum: 6,
      data: Buffer.alloc(realLeb, 0x36),
      sqnum: 8n,
      dataPad: 61_440,
    },
    layout1!,
    { kind: "free" },
  ];
  const full = ubiImage(pebs, real);
  const truncated = full.subarray(0, 11 * real.pebSize - 64 * 1024);
  expect(truncated.length).toBe(7 * trial.pebSize);
  expect(await parse(truncated)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("retries past a trial-grid layout conflict when a later static LEB proves the larger PEB size", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;
  const innerHeader = ubiImage([{ kind: "free" }], {
    pebSize: 64 * 1024,
    dataOffset: 128,
  }).subarray(0, 64);
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 },
    { id: 1, name: "kernel", type: "static", reservedPebs: 1 },
  ];
  const rootfsData = Buffer.alloc(lebBytes, 0x52);
  innerHeader.copy(rootfsData, 64 * 1024 - wide.dataOffset);
  const kernelData = Buffer.alloc(lebBytes, 0x4b);
  const bytes = ubiImage(
    [
      volumeZeroFirstLeb(rootfsData),
      ...ubiLayoutPebs(records, wide),
      {
        kind: "leb",
        volId: 1,
        lnum: 0,
        data: kernelData,
        sqnum: 3n,
        volType: "static",
        usedEbs: 1,
      },
    ],
    wide,
  );
  const parsed = await image(bytes);
  expect(parsed.geometry).toMatchObject({ pebSize: wide.pebSize, pebCount: 4 });
  expect(parsed.volumes).toMatchObject([
    { name: "rootfs", dataBytes: lebBytes, extractRefusal: null },
    { name: "kernel", dataBytes: lebBytes, extractRefusal: null },
  ]);
});

describe("erase-counter headers inside static LEB payload", () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;
  const nestedHeader = ubiImage([{ kind: "free" }], wide).subarray(0, 64);
  const nestedImage = (
    type: "dynamic" | "static",
    headers: ReadonlyMap<number, number>,
  ) => {
    const records: UbiFixtureVolumeRecord[] = [
      { id: 0, name: "nested", type, reservedPebs: 6 },
    ];
    return ubiImage(
      [
        ...ubiLayoutPebs(records, wide),
        ...Array.from({ length: 6 }, (_, lnum): UbiFixturePeb => {
          const data = Buffer.alloc(lebBytes, 0x40 + lnum);
          const at = headers.get(lnum);
          if (at !== undefined) nestedHeader.copy(data, at);
          return {
            kind: "leb",
            volId: 0,
            lnum,
            data,
            sqnum: BigInt(lnum + 2),
            ...(type === "static" ? { volType: "static", usedEbs: 6 } : {}),
          };
        }),
      ],
      wide,
    );
  };
  const inSpacingCheck = new Map([[0, 64 * 1024 - wide.dataOffset]]);
  const beyondSpacingCheck = new Map([[5, 32 * 1024 - wide.dataOffset]]);

  it.each([
    ["inside the spacing check", inSpacingCheck],
    ["beyond the spacing check", beyondSpacingCheck],
  ])(
    "accepts a header %s that no smaller LEB could hold",
    async (_case, at) => {
      const parsed = await parse(nestedImage("static", at));
      expect(parsed).toMatchObject({
        ok: true,
        value: {
          geometry: { pebSize: wide.pebSize, pebCount: 8 },
          volumes: [{ extractRefusal: null, dataBytes: 6 * lebBytes }],
        },
      });
    },
  );

  it.each([
    ["inside the spacing check", inSpacingCheck, 2 * 128 * 1024 + 64 * 1024],
    [
      "beyond the spacing check",
      beyondSpacingCheck,
      7 * 128 * 1024 + 32 * 1024,
    ],
  ])(
    "still refuses a header %s when a smaller LEB fits",
    async (_case, at, offset) => {
      expect(await parse(nestedImage("dynamic", at))).toMatchObject({
        ok: false,
        error: {
          kind: "malformed",
          failure: { offset },
          message: expect.stringContaining(
            "contradicts the 131072-byte eraseblock size",
          ),
        },
      });
    },
  );
});

describe("erase-counter headers no eraseblock could begin at", () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;

  it("reads a dynamic LEB holding a nested image the same in any PEB", async () => {
    const nested = ubiImage([{ kind: "free" }, { kind: "free" }]);
    const records: UbiFixtureVolumeRecord[] = [
      { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 6 },
    ];
    const withNestedLeb = (nestedLnum: number) =>
      ubiImage(
        [
          ...ubiLayoutPebs(records, wide),
          ...Array.from({ length: 6 }, (_, lnum): UbiFixturePeb => {
            const data = Buffer.alloc(lebBytes, 0x40 + lnum);
            if (lnum === nestedLnum) nested.copy(data, 0);
            return {
              kind: "leb",
              volId: 0,
              lnum,
              data,
              sqnum: BigInt(lnum + 2),
            };
          }),
        ],
        wide,
      );
    const inSpacingCheck = await parse(withNestedLeb(0));
    expect(inSpacingCheck).toMatchObject({
      ok: true,
      value: {
        geometry: { pebSize: wide.pebSize, pebCount: 8 },
        volumes: [{ extractRefusal: null, mappedLebCount: 6 }],
      },
    });
    expect(inSpacingCheck).toEqual(await parse(withNestedLeb(3)));
  });

  it.each([
    ["the same layout", wide],
    ["a different layout", { pebSize: 64 * 1024, dataOffset: 2048 }],
  ])(
    "measures past a nested header of %s inside the first PEB's static data",
    async (_case, inner) => {
      const nestedHeader = ubiImage([{ kind: "free" }], inner).subarray(0, 64);
      const records: UbiFixtureVolumeRecord[] = [
        { id: 0, name: "kernel", type: "static", reservedPebs: 6 },
      ];
      const lebs = Array.from({ length: 6 }, (_, lnum): UbiFixturePeb => {
        const data = Buffer.alloc(lebBytes, 0x40 + lnum);
        if (lnum === 0) nestedHeader.copy(data, 64 * 1024 - wide.dataOffset);
        return {
          kind: "leb",
          volId: 0,
          lnum,
          data,
          sqnum: BigInt(lnum + 2),
          volType: "static",
          usedEbs: 6,
        };
      });
      const bytes = ubiImage(
        [lebs[0]!, ...ubiLayoutPebs(records, wide), ...lebs.slice(1)],
        wide,
      );
      expect(await parse(bytes)).toMatchObject({
        ok: true,
        value: {
          geometry: { pebSize: wide.pebSize, pebCount: 8 },
          corruptPebCount: 0,
          volumes: [{ extractRefusal: null, dataBytes: 6 * lebBytes }],
        },
      });
    },
  );

  it("reads no VID header the eraseblock ceiling rules out", async () => {
    const vidHeaderOffset = UBI_MAX_PEB_BYTES * 4;
    const header = ubiImage([{ kind: "free" }], {
      vidHeaderOffset,
      dataOffset: vidHeaderOffset + 64,
    }).subarray(0, 64);
    const reads: Array<{ offset: number; length: number }> = [];
    const parsed = await parseUbiImage(
      vidHeaderOffset + 4096,
      (offset, length) => {
        reads.push({ offset, length });
        return offset === 0 ? header.subarray(0, length) : Buffer.alloc(length);
      },
    );
    expect(parsed).toMatchObject({
      ok: false,
      error: { kind: "limit" },
    });
    expect(reads).toEqual([{ offset: 0, length: 64 }]);
  });

  it("measures past a nested image in the first PEB's dynamic data", async () => {
    const nested = ubiImage([{ kind: "free" }, { kind: "free" }]);
    const records: UbiFixtureVolumeRecord[] = [
      { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 2 },
    ];
    const lebs = Array.from({ length: 2 }, (_, lnum): UbiFixturePeb => {
      const data = Buffer.alloc(lebBytes, 0x40 + lnum);
      if (lnum === 0) nested.copy(data, 0);
      return { kind: "leb", volId: 0, lnum, data, sqnum: BigInt(lnum + 2) };
    });
    const bytes = ubiImage(
      [lebs[0]!, ...ubiLayoutPebs(records, wide), lebs[1]!],
      wide,
    );
    expect(bytes.length).toBe(4 * wide.pebSize);
    expect(await parse(bytes)).toMatchObject({
      ok: true,
      value: {
        geometry: { pebSize: wide.pebSize, pebCount: 4 },
        volumes: [{ extractRefusal: null, mappedLebCount: 2 }],
      },
    });
  });
});

it("retries past a dividing small EC header whose PEB count exceeds the ceiling", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 128 };
  const smallCandidate = 512;
  const lebBytes = wide.pebSize - wide.dataOffset;
  const records = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic" as const,
      reservedPebs: 1,
      alignment: lebBytes,
      dataPad: 0,
    },
  ];
  const rootfsData = Buffer.alloc(lebBytes, 0x52);
  ubiImage([{ kind: "free" }], wide)
    .subarray(0, 64)
    .copy(rootfsData, smallCandidate - wide.dataOffset);
  const rootfsLeb = {
    kind: "leb" as const,
    volId: 0,
    lnum: 0,
    data: rootfsData,
    sqnum: 2n,
  };
  const bytes = ubiImage([rootfsLeb, ...ubiLayoutPebs(records, wide)], wide);
  const pebCount =
    Math.floor((UBI_MAX_PEBS * smallCandidate) / wide.pebSize) + 1;
  const fileSize = pebCount * wide.pebSize;
  expect(fileSize % smallCandidate).toBe(0);
  expect(fileSize / smallCandidate).toBeGreaterThan(UBI_MAX_PEBS);
  expect(pebCount).toBeLessThanOrEqual(UBI_MAX_PEBS);
  const zeroes = Buffer.alloc(wide.pebSize);
  const parsed = await parseUbiImage(fileSize, (offset, length) => {
    if (offset >= bytes.length) return zeroes.subarray(0, length);
    const prefix = bytes.subarray(offset, offset + length);
    return prefix.length === length
      ? prefix
      : Buffer.concat([prefix, zeroes.subarray(0, length - prefix.length)]);
  });
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize: wide.pebSize, pebCount },
      volumes: [
        {
          name: "rootfs",
          dataBytes: lebBytes,
          extractRefusal: null,
          ranges: [{ offset: wide.dataOffset, length: lebBytes }],
        },
      ],
    },
  });
});

it("records vidMinPebSize when classifying PEB 0 with an oversized data_pad", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;
  const bytes = ubiImage(
    [
      {
        kind: "leb",
        volId: 1,
        lnum: 0,
        data: Buffer.alloc(lebBytes, 0x50),
        sqnum: 1n,
        dataPad: wide.pebSize,
      },
      ...ubiLayoutPebs(
        [{ id: 0, name: "config", type: "static", reservedPebs: 1 }],
        wide,
      ),
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        data: Buffer.from("CONFIG", "latin1"),
        sqnum: 2n,
        volType: "static",
        usedEbs: 1,
      },
    ],
    wide,
  );
  const parsed = await image(bytes);
  expect(
    classifyUbiPeb(
      bytes.subarray(0, parsed.geometry.headerReadBytes),
      0,
      parsed.geometry,
    ),
  ).toEqual({
    ok: true,
    value: {
      state: "corrupt",
      reason: expect.stringContaining("data_pad 131072"),
      ec: { eraseCounter: 1n, imageSeq: parsed.geometry.imageSeq },
      vidMinPebSize: wide.dataOffset + wide.pebSize + 1,
    },
  });
  expect(parsed).toMatchObject({
    geometry: { pebSize: wide.pebSize, pebCount: 4 },
    corruptPebCount: 1,
    volumes: [{ name: "config", dataBytes: 6, extractRefusal: null }],
  });
});

it.each([
  ["the same layout", { pebSize: 128 * 1024, dataOffset: 4096 }],
  ["a different layout", { pebSize: 64 * 1024, dataOffset: 2048 }],
  [
    "a different image_seq",
    { pebSize: 128 * 1024, dataOffset: 4096, imageSeq: 7 },
  ],
])(
  "retries past a dividing 64 KiB EC header (%s) in a dynamic first LEB when the volume table rules out smaller sizes",
  async (_case, inner) => {
    const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
    const lebBytes = wide.pebSize - wide.dataOffset;
    const records: UbiFixtureVolumeRecord[] = [
      {
        id: 0,
        name: "rootfs",
        type: "dynamic",
        reservedPebs: 1,
        alignment: 10_240,
        dataPad: 4_096,
      },
    ];
    const usableLebBytes = lebBytes - 4_096;
    expect(usableLebBytes).toBe(122_880);
    const rootfsData = Buffer.alloc(usableLebBytes, 0x52);
    ubiImage([{ kind: "free" }], inner)
      .subarray(0, 64)
      .copy(rootfsData, 64 * 1024 - wide.dataOffset);
    const rootfsLeb: UbiFixturePeb = {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: rootfsData,
      sqnum: 2n,
      dataPad: 4_096,
    };
    const firstLebImage = ubiImage(
      [rootfsLeb, ...ubiLayoutPebs(records, wide)],
      wide,
    );
    const trailingLebImage = ubiImage(
      [...ubiLayoutPebs(records, wide), rootfsLeb],
      wide,
    );
    expect(firstLebImage.length % (64 * 1024)).toBe(0);
    const parsed = await image(firstLebImage);
    expect(parsed.geometry).toMatchObject({
      pebSize: wide.pebSize,
      pebCount: 3,
    });
    expect(parsed.volumes[0]).toMatchObject({
      name: "rootfs",
      usableLebSize: 122_880,
      dataBytes: 122_880,
      extractRefusal: null,
    });
    const firstRootfs = await reassemble(firstLebImage, "rootfs");
    expect(firstRootfs.equals(rootfsData)).toBe(true);
    expect(
      firstRootfs.equals(await reassemble(trailingLebImage, "rootfs")),
    ).toBe(true);
  },
);

it("reads both volumes when a full static LEB verifies a wider geometry past an earlier sequence conflict", async () => {
  const { bytes, wide, rootfsData, kernelData } =
    ubiImageWithStaticGeometryEvidence(7);
  const parsed = await image(bytes);
  expect(parsed.geometry).toMatchObject({ pebSize: wide.pebSize, pebCount: 4 });
  expect(parsed.volumes).toMatchObject([
    { name: "rootfs", dataBytes: 126_976 },
    { name: "kernel", dataBytes: 126_976 },
  ]);
  expect((await reassemble(bytes, "rootfs")).equals(rootfsData)).toBe(true);
  expect((await reassemble(bytes, "kernel")).equals(kernelData)).toBe(true);
});

it.each(["static CRC mismatch", "extra header in a layout PEB"] as const)(
  "keeps a sequence conflict fatal with %s",
  async (failure) => {
    const { bytes, wide } = ubiImageWithStaticGeometryEvidence(7);
    if (failure === "static CRC mismatch") {
      bytes[2 * wide.pebSize - 1] = 0;
    } else {
      bytes.copy(
        bytes,
        2 * wide.pebSize + 64 * 1024,
        64 * 1024,
        64 * 1024 + 64,
      );
    }
    expect(await parse(bytes)).toMatchObject(
      malformedResultContaining("eraseblock 1 declares image_seq 7"),
    );
  },
);

it("rejects an image sequence conflict outside the undersized LEB span", async () => {
  const narrow = { pebSize: 64 * 1024, dataOffset: 4096 };
  const rootfs: UbiFixturePeb = volumeZeroFirstLeb(
    Buffer.alloc(narrow.pebSize - narrow.dataOffset, 0x52),
  );
  const [layout0, layout1] = ubiLayoutPebs(RECORDS, narrow);
  const bytes = Buffer.concat([
    ubiImage([rootfs], { ...narrow, imageSeq: 5 }),
    ubiImage([{ kind: "free" }], { ...narrow, imageSeq: 6 }),
    ubiImage(
      [
        layout0!,
        { kind: "erased" },
        layout1!,
        { kind: "erased" },
        {
          kind: "leb",
          volId: 1,
          lnum: 0,
          data: Buffer.from("orphan"),
          dataSize: 81_920,
          sqnum: 3n,
        },
        { kind: "erased" },
      ],
      { ...narrow, imageSeq: 5 },
    ),
  ]);
  expect(await parse(bytes)).toMatchObject(
    malformedResultContaining(
      "eraseblock 1 declares image_seq 6, which differs from image_seq 5",
    ),
  );
});

it("bounds reads of overlapping static payloads during geometry checks", async () => {
  const geometry = { pebSize: 512, imageSeq: 5 };
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "kernel", type: "static", reservedPebs: 1 },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, geometry);
  const dataSize = 16 * 1024;
  const bytes = Buffer.concat([
    ubiImage([layout0!], geometry),
    ubiImage([{ kind: "free" }], { ...geometry, imageSeq: 6 }),
    ubiImage(
      [
        layout1!,
        ...Array.from({ length: 61 }, (_, index): UbiFixturePeb => ({
          kind: "leb",
          volId: 0,
          lnum: 0,
          volType: "static",
          usedEbs: 1,
          data: Buffer.alloc(0),
          dataSize,
          dataCrc: 0,
          sqnum: BigInt(index),
        })),
      ],
      geometry,
    ),
  ]);
  let bytesRead = 0;
  let payloadBytesRead = 0;
  const parsed = await parseUbiImage(bytes.length, (offset, length) => {
    bytesRead += length;
    if (length === dataSize) payloadBytesRead += length;
    return bytes.subarray(offset, offset + length);
  });
  expect(parsed).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: {
          name: UBI_STATIC_PAYLOAD_CRC_LIMIT,
          maximum: 2 * bytes.length,
        },
      },
    },
  });
  expect(payloadBytesRead).toBe(2 * bytes.length);
  expect(bytesRead).toBeLessThan(4 * bytes.length);
});

it("reuses static payload CRCs across PEB size candidates", async () => {
  const geometry = { pebSize: 1536, dataOffset: 512, imageSeq: 5 };
  const bytes = Buffer.alloc(18_432, 0xff);
  const free: UbiFixturePeb = { kind: "free" };
  for (const offset of [0, 1024, 1536])
    ubiImage([free], geometry).subarray(0, 64).copy(bytes, offset);
  ubiImage([free], { ...geometry, imageSeq: 6 }).copy(bytes, 3072);
  const [layout] = ubiLayoutPebs(
    [{ id: 0, name: "kernel", type: "static", reservedPebs: 1 }],
    geometry,
  );
  ubiImage([layout!], geometry).copy(bytes, 6144);
  const data = Buffer.alloc(2048, 0x53);
  const staticPeb: UbiFixturePeb = {
    kind: "leb",
    volId: 0,
    lnum: 0,
    volType: "static",
    usedEbs: 1,
    data,
    sqnum: 1n,
  };
  ubiImage([{ ...staticPeb, dataCrc: 0 }], geometry).copy(bytes, 9216);
  ubiImage([staticPeb], geometry).copy(bytes, 12_288);
  data.copy(bytes, 12_288 + geometry.dataOffset);

  const payloadReads: number[] = [];
  const tableReads: number[] = [];
  const parsed = await parseUbiImage(bytes.length, (offset, length) => {
    if (length === data.length) payloadReads.push(offset);
    if (offset === 6144 + geometry.dataOffset) tableReads.push(length);
    return bytes.subarray(offset, offset + length);
  });
  expect(parsed).toMatchObject({ ok: false, error: { kind: "malformed" } });
  expect(tableReads.slice(0, 2)).toEqual([344, 860]);
  expect(payloadReads).toEqual([
    9216 + geometry.dataOffset,
    12_288 + geometry.dataOffset,
  ]);
});

describe("passed-over candidate boundaries", () => {
  const narrow = { pebSize: 64 * 1024, dataOffset: 4096 };
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "rootfs",
      type: "dynamic",
      reservedPebs: 1,
      alignment: 10_240,
      dataPad: 4_096,
    },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, narrow);
  const rootfs: UbiFixturePeb = {
    kind: "leb",
    volId: 0,
    lnum: 0,
    data: Buffer.alloc(narrow.pebSize - narrow.dataOffset - 4096, 0x52),
    sqnum: 2n,
    dataPad: 4096,
  };

  it.each([
    [
      "layout-first (header inside PEB 0 layout volume)",
      [
        layout0!,
        { kind: "free" },
        layout1!,
        { kind: "free" },
        rootfs,
        { kind: "free" },
      ],
    ],
    [
      "rootfs-first (later header on retried grid inside layout volume)",
      [
        rootfs,
        { kind: "free" },
        layout0!,
        { kind: "free" },
        layout1!,
        { kind: "free" },
      ],
    ],
    [
      "free-first (header inside PEB 0 free block)",
      [
        { kind: "free" },
        { kind: "free" },
        layout0!,
        { kind: "free" },
        layout1!,
        { kind: "free" },
      ],
    ],
  ] as const)(
    "refuses a 128 KiB retry when passed-over 64 KiB headers lie outside mapped non-layout LEBs (%s)",
    async (_case, pebs) => {
      const parsed = await parse(ubiImage(pebs, narrow));
      expect(parsed).toMatchObject(
        malformedResultContaining("no valid volume table"),
      );
    },
  );

  it("accepts a later dividing candidate that places a non-dividing mapped nested header inside mapped non-layout LEB data", async () => {
    const lebBytes = wide.pebSize - wide.dataOffset;
    const nested = ubiImage(
      [
        {
          kind: "leb",
          volId: 0,
          lnum: 0,
          data: Buffer.alloc(100, 1),
          sqnum: 1n,
        },
        {
          kind: "leb",
          volId: 0,
          lnum: 1,
          data: Buffer.alloc(100, 2),
          sqnum: 2n,
        },
      ],
      { pebSize: 32 * 1024, dataOffset: 4096 },
    );
    const first = Buffer.alloc(lebBytes, 0x52);
    nested.copy(first, 0);
    const second = Buffer.alloc(lebBytes, 0x53);
    const bytes = ubiImage(
      [
        volumeZeroFirstLeb(first),
        ...ubiLayoutPebs(
          [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 2 }],
          wide,
        ),
        { kind: "leb", volId: 0, lnum: 1, data: second, sqnum: 3n },
      ],
      wide,
    );
    const parsed = await image(bytes);
    expect(parsed.geometry).toMatchObject({
      pebSize: wide.pebSize,
      pebCount: 4,
    });
    expect(parsed.volumes).toMatchObject([
      { name: "rootfs", dataBytes: 2 * lebBytes, extractRefusal: null },
    ]);
    expect(
      (await reassemble(bytes, "rootfs")).equals(
        Buffer.concat([first, second]),
      ),
    ).toBe(true);
  });

  it("keeps refusing a truncated dump when the later dividing candidate puts the mapped boundary inside a layout PEB", async () => {
    const truncated = ubiImageWithEmbeddedPebHeaders().subarray(0, 73_728);
    expect(await parse(truncated)).toMatchObject(
      malformedResultContaining("32768-byte eraseblock size"),
    );
  });
});

it("keeps erase-counter facts of an eraseblock whose VID header is corrupt", async () => {
  const bytes = ubiImage([
    ...ubiLayoutPebs(RECORDS),
    volumeZeroFirstLeb(ubiLebData(0x30)),
    {
      kind: "leb",
      volId: 0,
      lnum: 1,
      data: ubiLebData(0x31),
      sqnum: 3n,
      vidCrc: 0,
      eraseCounter: 99n,
    },
  ]);
  const parsed = await image(bytes);
  expect(parsed).toMatchObject({
    corruptPebCount: 1,
    mappedPebCount: 3,
    maxEraseCounter: 99,
  });
  expect(parsed.volumes[0]).toMatchObject({ mappedLebCount: 1 });

  const conflicting = withEcField(bytes, 3, 2048, (header) =>
    header.writeUInt32BE(0x9999, 24),
  );
  expect(await parse(conflicting)).toMatchObject(
    malformedResultContaining("UBI eraseblock 3 declares image_seq 39321"),
  );
});

it("falls back to the other volume table copy when an update marker is invalid", async () => {
  const slots = ubiVolumeTableSlots();
  const valid = ubiVolumeTable([{ ...RECORDS[0]!, name: "second" }], slots);
  const invalid = ubiVolumeTable(RECORDS, slots);
  invalid[13] = 2;
  invalid.writeUInt32BE(~crc32(invalid.subarray(0, 168)) >>> 0, 168);
  const parsed = await image(
    ubiImage([
      ...ubiLayoutPebs(RECORDS, {}, [invalid, valid]),
      { kind: "free" },
    ]),
  );
  expect(parsed.volumeTable).toMatchObject({
    copiesFound: 2,
    copiesValid: 1,
    sourceLnum: 1,
  });
  expect(parsed.volumes[0]).toMatchObject({
    name: "second",
    updateMarker: false,
  });
});

it("counts known LEB gaps even when an earlier refusal prevents extraction", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "short-static", type: "static", reservedPebs: 3 },
    { id: 1, name: "mismatched-dynamic", type: "dynamic", reservedPebs: 4 },
    { id: 2, name: "overlarge-static", type: "static", reservedPebs: 3 },
    { id: 3, name: "inconsistent-static", type: "static", reservedPebs: 4 },
  ];
  const bytes = ubiImage([
    ...ubiLayoutPebs(records),
    {
      kind: "leb",
      volId: 0,
      lnum: 0,
      data: Buffer.from("short"),
      sqnum: 2n,
      volType: "static",
      usedEbs: 3,
    },
    {
      kind: "leb",
      volId: 0,
      lnum: 2,
      data: Buffer.from("last"),
      sqnum: 3n,
      volType: "static",
      usedEbs: 3,
    },
    {
      kind: "leb",
      volId: 1,
      lnum: 0,
      data: Buffer.from("wrong-type"),
      sqnum: 4n,
      volType: "static",
      usedEbs: 1,
    },
    {
      kind: "leb",
      volId: 1,
      lnum: 2,
      data: ubiLebData(0x32),
      sqnum: 5n,
    },
    {
      kind: "leb",
      volId: 2,
      lnum: 0,
      data: ubiLebData(0x30),
      sqnum: 6n,
      volType: "static",
      usedEbs: 100,
    },
    {
      kind: "leb",
      volId: 3,
      lnum: 0,
      data: ubiLebData(0x30),
      sqnum: 7n,
      volType: "static",
      usedEbs: 3,
    },
    {
      kind: "leb",
      volId: 3,
      lnum: 2,
      data: Buffer.from("tail"),
      sqnum: 8n,
      volType: "static",
      usedEbs: 4,
    },
  ]);
  const [shortStatic, mismatchedDynamic, overlargeStatic, inconsistentStatic] =
    (await image(bytes)).volumes;
  expect(shortStatic).toMatchObject({
    extractRefusal: "invalid_static_size",
    missingLebCount: 1,
    firstMissingLeb: 1,
    dataBytes: null,
    ranges: [],
  });
  expect(mismatchedDynamic).toMatchObject({
    extractRefusal: "vid_record_mismatch",
    missingLebCount: 1,
    firstMissingLeb: 1,
    dataBytes: null,
    ranges: [],
  });
  expect(overlargeStatic).toMatchObject({
    extractRefusal: "invalid_static_size",
    missingLebCount: 2,
    firstMissingLeb: 1,
    dataBytes: null,
    ranges: [],
  });
  expect(inconsistentStatic).toMatchObject({
    extractRefusal: "invalid_static_size",
    usedEbs: null,
    missingLebCount: 0,
    firstMissingLeb: null,
    dataBytes: null,
    ranges: [],
  });
});

it("classifies a block with erased headers and written payload as corrupt instead of truncating", async () => {
  const records: UbiFixtureVolumeRecord[] = [
    { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 2 },
  ];
  const intact = ubiImage([
    ...ubiLayoutPebs(records),
    volumeZeroFirstLeb(ubiLebData(0x30)),
    { kind: "leb", volId: 0, lnum: 1, data: ubiLebData(0x31), sqnum: 3n },
  ]);
  expect((await image(intact)).volumes[0]).toMatchObject({
    extractRefusal: null,
    dataBytes: 3840,
  });

  const headersErased = Buffer.from(intact);
  headersErased.fill(0xff, 3 * 2048, 3 * 2048 + 128);
  const damaged = await image(headersErased);
  expect(damaged).toMatchObject({
    corruptPebCount: 1,
    erasedPebCount: 0,
  });
  expect(damaged.volumes[0]).toMatchObject({
    name: "rootfs",
    mappedLebCount: 1,
    extractRefusal: "lost_lebs",
    dataBytes: null,
    ranges: [],
  });

  const fullyErased = Buffer.from(intact);
  fullyErased.fill(0xff, 3 * 2048, 4 * 2048);
  const clean = await image(fullyErased);
  expect(clean).toMatchObject({
    corruptPebCount: 0,
    erasedPebCount: 1,
  });
  expect(clean.volumes[0]).toMatchObject({
    name: "rootfs",
    mappedLebCount: 1,
    extractRefusal: null,
    dataBytes: 1920,
  });

  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const wideLeb = wide.pebSize - wide.dataOffset;
  const wideBytes = ubiImage(
    [
      ...ubiLayoutPebs(records, wide),
      volumeZeroFirstLeb(Buffer.alloc(wideLeb, 0x30)),
      { kind: "erased" },
    ],
    wide,
  );
  wideBytes[wideBytes.length - 1] = 0x42;
  let maxChunkRead = 0;
  const parsedWide = await parseUbiImage(wideBytes.length, (offset, length) => {
    if (offset >= 3 * wide.pebSize)
      maxChunkRead = Math.max(maxChunkRead, length);
    return wideBytes.subarray(offset, offset + length);
  });
  expect(parsedWide.ok).toBe(true);
  if (!parsedWide.ok) return;
  expect(maxChunkRead).toBeLessThanOrEqual(64 * 1024 + 64);
  expect(parsedWide.value).toMatchObject({
    corruptPebCount: 1,
    erasedPebCount: 0,
  });
  expect(parsedWide.value.volumes[0]).toMatchObject({
    extractRefusal: "lost_lebs",
    dataBytes: null,
  });
});

it("keeps total read bytes bounded when many dividing EC headers appear in a mostly-erased file", async () => {
  const unit = 512;
  const units = 5040;
  const probe = Buffer.alloc(unit * units, 0xff);
  const ecHeader = ubiImage([{ kind: "free" }]).subarray(0, 64);
  ecHeader.copy(probe, 0);
  for (let d = 1; d < units; d += 1) {
    if (units % d === 0) ecHeader.copy(probe, d * unit);
  }
  let bytesRead = 0;
  const result = await parseUbiImage(probe.length, (offset, length) => {
    bytesRead += length;
    return probe.subarray(offset, offset + length);
  });
  expect(result).toMatchObject(
    malformedResultContaining("no valid volume table"),
  );
  expect(bytesRead).toBeLessThanOrEqual(2 * probe.length);
});

it.each(["free", "erased"] as const)(
  "reports a short body read while verifying eraseblocks marked %s",
  async (kind) => {
    const geometry = { pebSize: 512, vidHeaderOffset: 64, dataOffset: 128 };
    const bytes = ubiImage(
      [...ubiLayoutPebs([], geometry), { kind }],
      geometry,
    );
    const start = 2 * geometry.pebSize + geometry.dataOffset;
    const length = bytes.length - start;
    const read = (offset: number, requested: number) =>
      bytes.subarray(offset, offset + requested - (offset === start ? 1 : 0));
    expect(await parseUbiImage(bytes.length, read)).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        failure: {
          format: "ubi-image",
          field: "eraseblock-body",
          offset: start,
          extent: { availableBytes: length - 1, requiredBytes: length },
        },
      },
    });
  },
);

it("verifies tens of thousands of free and erased blocks in linear time", async () => {
  const geometry = { pebSize: 512, dataOffset: 128 };
  const [layout0, layout1] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    geometry,
  );
  const prefix = ubiImage([layout0!, layout1!], geometry);
  const freeBlock = ubiImage([{ kind: "free" }], geometry);
  const erasedBlock = Buffer.alloc(geometry.pebSize, 0xff);
  const consecutiveErased = 20_000;
  const alternatingPairs = 10_000;
  const pebCount = 2 + consecutiveErased + alternatingPairs * 2;
  const fileSize = pebCount * geometry.pebSize;
  const blockAt = (pebIndex: number): Buffer => {
    if (pebIndex < 2)
      return prefix.subarray(
        pebIndex * geometry.pebSize,
        (pebIndex + 1) * geometry.pebSize,
      );
    if (pebIndex < 2 + consecutiveErased) return erasedBlock;
    return (pebIndex - 2 - consecutiveErased) % 2 === 0
      ? freeBlock
      : erasedBlock;
  };
  let bodyBytesRead = 0;
  const verificationPasses: UbiErasedBodyVerificationStats[] = [];
  const startedAt = performance.now();
  const parsed = await parseUbiImage(
    fileSize,
    (offset, length) => {
      const pebIndex = Math.floor(offset / geometry.pebSize);
      const inPeb = offset % geometry.pebSize;
      if (inPeb === geometry.dataOffset && length === geometry.pebSize - inPeb)
        bodyBytesRead += length;
      if (inPeb + length <= geometry.pebSize)
        return blockAt(pebIndex).subarray(inPeb, inPeb + length);
      const out = Buffer.alloc(length);
      let written = 0;
      while (written < length) {
        const pos = offset + written;
        const idx = Math.floor(pos / geometry.pebSize);
        const local = pos % geometry.pebSize;
        const take = Math.min(length - written, geometry.pebSize - local);
        blockAt(idx).copy(out, written, local, local + take);
        written += take;
      }
      return out;
    },
    { onErasedBodyVerification: (pass) => verificationPasses.push(pass) },
  );
  const elapsedMs = performance.now() - startedAt;
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize: geometry.pebSize, pebCount },
      mappedPebCount: 2,
      freePebCount: alternatingPairs,
      coverage: "complete",
      erasedPebCount: consecutiveErased + alternatingPairs,
      corruptPebCount: 0,
    },
  });
  expect(bodyBytesRead).toBe(
    (consecutiveErased + 2 * alternatingPairs) *
      (geometry.pebSize - geometry.dataOffset),
  );
  expect(verificationPasses).toHaveLength(1);
  expect(verificationPasses[0]).toMatchObject({
    erasedRangeCount: 1 + alternatingPairs,
    nonErasedOffsetCount: 0,
  });
  expect(verificationPasses[0]!.rangeWalkSteps).toBeLessThanOrEqual(
    3 * pebCount,
  );
  expect(elapsedMs).toBeLessThan(5_000);
});

it("reuses dynamic wear-leveling copy CRCs across PEB size candidates", async () => {
  const unit = 512;
  const units = 5040;
  const half = 2520;
  const dataOffset = 128;
  const dataSize = unit - dataOffset;
  const probe = Buffer.alloc(unit * units, 0xff);
  const ecHeader = ubiImage([{ kind: "free" }], {
    pebSize: unit,
    dataOffset,
  }).subarray(0, 64);
  for (let d = 1; d < units; d += 1) {
    if (units % d === 0) ecHeader.copy(probe, d * unit);
  }
  const copy0 = ubiImage(
    [
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        volType: "dynamic",
        copyFlag: true,
        data: Buffer.alloc(dataSize, 0x41),
        sqnum: 1n,
      },
    ],
    { pebSize: unit, dataOffset },
  );
  const copy1 = ubiImage(
    [
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        volType: "dynamic",
        copyFlag: true,
        data: Buffer.alloc(dataSize, 0x42),
        sqnum: 2n,
      },
    ],
    { pebSize: unit, dataOffset },
  );
  copy0.copy(probe, 0);
  copy1.copy(probe, half * unit);

  let bytesRead = 0;
  const copyPayloadReads = new Map<number, number>();
  const result = await parseUbiImage(probe.length, (offset, length) => {
    bytesRead += length;
    if (
      length === dataSize &&
      (offset === dataOffset || offset === half * unit + dataOffset)
    )
      copyPayloadReads.set(offset, (copyPayloadReads.get(offset) ?? 0) + 1);
    return probe.subarray(offset, offset + length);
  });
  expect(result).toMatchObject(
    malformedResultContaining("no valid volume table"),
  );
  expect(copyPayloadReads).toEqual(
    new Map([
      [dataOffset, 1],
      [half * unit + dataOffset, 1],
    ]),
  );
  expect(bytesRead).toBeLessThanOrEqual(2 * probe.length);
});

it("reuses cached EC header locations across multi-trial oversized-VID retries", async () => {
  const unit = 32 * 1024;
  const fileSize = 3 * 5 * 7 * unit;
  const trials = [3 * unit, 5 * unit, 7 * unit] as const;
  const smallerProbes = [48 * 1024, 80 * 1024, 112 * 1024] as const;
  const probe = Buffer.alloc(fileSize, 0x55);
  const layoutGeometry = { pebSize: trials[0], dataOffset: unit };
  const [layout0] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    layoutGeometry,
  );
  ubiImage([layout0!], layoutGeometry).copy(probe, 0);
  const oversizedHeader = ubiImage(
    [
      {
        kind: "leb",
        volId: 1,
        lnum: 0,
        data: Buffer.alloc(0),
        dataSize: 512 * 1024,
        sqnum: 2n,
      },
    ],
    layoutGeometry,
  ).subarray(0, 128);
  for (const offset of trials) oversizedHeader.copy(probe, offset);

  let bytesRead = 0;
  const seenSmallerProbes = new Set<number>();
  const parsed = await parseUbiImage(probe.length, (offset, length) => {
    bytesRead += length;
    if (length === 128 && (smallerProbes as readonly number[]).includes(offset))
      seenSmallerProbes.add(offset);
    return probe.subarray(offset, offset + length);
  });
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize: trials[0], pebCount: fileSize / trials[0] },
    },
  });
  expect([...seenSmallerProbes].sort((a, b) => a - b)).toEqual([
    ...smallerProbes,
  ]);
  expect(bytesRead).toBeLessThanOrEqual(2 * probe.length);
});

it("bounds the EC header scan cache when payloads are stuffed with valid UBI# headers", async () => {
  const wide = { pebSize: 128 * 1024, dataOffset: 4096 };
  const lebBytes = wide.pebSize - wide.dataOffset;
  const dynamicPebs = 300;
  const pebCount = 2 + dynamicPebs;
  const fileSize = pebCount * wide.pebSize;
  const [layout0, layout1] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: dynamicPebs }],
    wide,
  );
  const layoutPrefix = ubiImage([layout0!, layout1!], wide);
  const validEcHeader = ubiImage([{ kind: "free" }], wide).subarray(0, 64);

  const stuffedPayload = Buffer.alloc(lebBytes, 0x55);
  for (let inPeb = wide.dataOffset; inPeb < wide.pebSize; inPeb += 512) {
    if (inPeb % 8192 === 0) continue;
    validEcHeader.copy(stuffedPayload, inPeb - wide.dataOffset);
  }
  const makeLebBlock = (lnum: number): Buffer =>
    ubiImage(
      [
        {
          kind: "leb",
          volId: 0,
          lnum,
          data: stuffedPayload,
          sqnum: BigInt(lnum + 2),
        },
      ],
      wide,
    );
  const templateBlock = makeLebBlock(0);
  const dynamicHeaders = Array.from({ length: dynamicPebs }, (_, lnum) =>
    makeLebBlock(lnum).subarray(0, wide.dataOffset),
  );
  const conflictOffset = (pebCount - 1) * wide.pebSize + 64 * 1024;
  const readVirtual =
    (injectTailConflict: boolean) =>
    (offset: number, length: number): Buffer => {
      const out = Buffer.alloc(length);
      let written = 0;
      while (written < length) {
        const pos = offset + written;
        const pebIndex = Math.floor(pos / wide.pebSize);
        const inPeb = pos % wide.pebSize;
        const take = Math.min(length - written, wide.pebSize - inPeb);
        if (pebIndex < 2) {
          layoutPrefix.copy(out, written, pos, pos + take);
        } else if (inPeb < wide.dataOffset) {
          const headerTake = Math.min(take, wide.dataOffset - inPeb);
          dynamicHeaders[pebIndex - 2]!.copy(
            out,
            written,
            inPeb,
            inPeb + headerTake,
          );
          if (headerTake < take)
            templateBlock.copy(
              out,
              written + headerTake,
              wide.dataOffset,
              wide.dataOffset + (take - headerTake),
            );
        } else {
          templateBlock.copy(out, written, inPeb, inPeb + take);
        }
        written += take;
      }
      if (
        injectTailConflict &&
        offset < conflictOffset + 64 &&
        offset + length > conflictOffset
      ) {
        const start = Math.max(0, conflictOffset - offset);
        const srcStart = Math.max(0, offset - conflictOffset);
        const copyLen = Math.min(length - start, 64 - srcStart);
        validEcHeader.copy(out, start, srcStart, srcStart + copyLen);
      }
      return out;
    };

  let cleanStats: UbiEcHeaderCacheStats | undefined;
  const clean = await parseUbiImage(fileSize, readVirtual(false), {
    onEcHeaderCacheStats: (stats) => {
      cleanStats = stats;
    },
  });
  expect(clean).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize: wide.pebSize, pebCount },
      volumes: [
        {
          name: "rootfs",
          dataBytes: dynamicPebs * lebBytes,
          extractRefusal: null,
        },
      ],
    },
  });
  expect(cleanStats).toBeDefined();
  expect(cleanStats!.cachedHeaderCount).toBe(UBI_MAX_CACHED_EC_HEADERS);
  expect(cleanStats!.cacheCapped).toBe(true);
  expect(cleanStats!.ecHeaderScanEnd).toBeLessThan(fileSize);

  let conflictStats: UbiEcHeaderCacheStats | undefined;
  const conflicted = await parseUbiImage(fileSize, readVirtual(true), {
    onEcHeaderCacheStats: (stats) => {
      conflictStats = stats;
    },
  });
  expect(conflicted).toMatchObject(
    malformedResultContaining(
      `offset ${String(conflictOffset)} contradicts the ${String(wide.pebSize)}-byte eraseblock size`,
    ),
  );
  expect(conflictStats).toBeDefined();
  expect(conflictStats!.cachedHeaderCount).toBe(UBI_MAX_CACHED_EC_HEADERS);
  expect(conflictStats!.cacheCapped).toBe(true);
});

describe("layout volume VID validation", () => {
  const slots = ubiVolumeTableSlots();
  const staleTable = ubiVolumeTable(
    [{ id: 0, name: "stale", type: "dynamic", reservedPebs: 1 }],
    slots,
  );
  const soundTable = ubiVolumeTable(
    [{ id: 0, name: "current", type: "dynamic", reservedPebs: 4 }],
    slots,
  );

  it.each([
    [
      "excessive data_pad leaving 1 usable byte",
      { volType: "dynamic" as const, dataPad: 1919 },
    ],
    [
      "static layout VID with data_size=1",
      { volType: "static" as const, dataSize: 1, usedEbs: 1 },
    ],
    [
      "dynamic wear-leveling copy with data_size=1",
      { volType: "dynamic" as const, copyFlag: true, dataSize: 1 },
    ],
  ])(
    "rejects an invalid layout VID (%s), falls back to LEB 1, and refuses when both are invalid",
    async (_label, invalidVid) => {
      const invalidCopy = (lnum: 0 | 1, sqnum: bigint): UbiFixturePeb => ({
        kind: "leb",
        volId: UBI_LAYOUT_VOLUME_ID,
        lnum,
        data: staleTable,
        sqnum,
        ...invalidVid,
      });
      const soundCopy: UbiFixturePeb = {
        kind: "leb",
        volId: UBI_LAYOUT_VOLUME_ID,
        lnum: 1,
        data: soundTable,
        sqnum: 2n,
        volType: "dynamic",
      };

      const fallback = await image(
        ubiImage([
          invalidCopy(0, 1n),
          soundCopy,
          { kind: "leb", volId: 0, lnum: 0, data: ubiLebData(0x43), sqnum: 3n },
        ]),
      );
      expect(fallback.volumeTable).toMatchObject({
        copiesFound: 1,
        copiesValid: 1,
        copiesAgree: null,
        sourceLnum: 1,
      });
      expect(fallback.volumes).toMatchObject([
        { name: "current", reservedPebs: 4, extractRefusal: null },
      ]);

      expect(
        await parse(
          ubiImage([
            invalidCopy(0, 1n),
            invalidCopy(1, 2n),
            {
              kind: "leb",
              volId: 0,
              lnum: 0,
              data: ubiLebData(0x43),
              sqnum: 3n,
            },
          ]),
        ),
      ).toMatchObject(malformedResultContaining("no valid volume table"));
    },
  );
});

it("honors raised eraseblock_bytes above the 16 MiB default", async () => {
  const pebSize = 32_771 * 512;
  const geometry = { pebSize, vidHeaderOffset: 512, dataOffset: 1024 };
  const [layout0, layout1] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    geometry,
  );
  const pebs = [layout0!, layout1!];
  const virtualHeader = (peb: UbiFixturePeb): Buffer => {
    const buf = Buffer.alloc(1024, 0xff);
    const full = ubiImage([peb], {
      pebSize: 2048,
      vidHeaderOffset: 512,
      dataOffset: 1024,
    });
    full.subarray(0, 1024).copy(buf);
    return buf;
  };
  const headers = pebs.map(virtualHeader);
  const tableBytes = ubiVolumeTable(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    ubiVolumeTableSlots(geometry),
  );
  const fileSize = pebSize * pebs.length;
  const erasedChunk = Buffer.alloc(64 * 1024, 0xff);
  const read = (offset: number, length: number): Buffer => {
    const hitsPeb =
      offset < headers[0]!.length + tableBytes.length ||
      (offset + length > pebSize &&
        offset < pebSize + headers[1]!.length + tableBytes.length);
    if (!hitsPeb)
      return length <= erasedChunk.length
        ? erasedChunk.subarray(0, length)
        : Buffer.alloc(length, 0xff);
    const out = Buffer.alloc(length, 0xff);
    for (let i = 0; i < pebs.length; i += 1) {
      const pebStart = i * pebSize;
      const header = headers[i]!;
      const hStart = Math.max(offset, pebStart);
      const hEnd = Math.min(offset + length, pebStart + header.length);
      if (hStart < hEnd)
        header
          .subarray(hStart - pebStart, hEnd - pebStart)
          .copy(out, hStart - offset);
      const tStart = Math.max(offset, pebStart + 1024);
      const tEnd = Math.min(
        offset + length,
        pebStart + 1024 + tableBytes.length,
      );
      if (tStart < tEnd)
        tableBytes
          .subarray(tStart - (pebStart + 1024), tEnd - (pebStart + 1024))
          .copy(out, tStart - offset);
    }
    return out;
  };
  const refused = await parseUbiImage(fileSize, read);
  expect(refused).toMatchObject({ ok: false, error: { kind: "limit" } });
  const raised = await parseUbiImage(fileSize, read, {
    limits: {
      eraseblock_bytes: pebSize,
      eraseblock_count: UBI_MAX_PEBS,
    },
  });
  expect(raised).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize, pebCount: 2 },
      volumes: [{ name: "rootfs", extractRefusal: null }],
    },
  });
});

it("streams uncached candidate EC headers past UBI_MAX_CACHED_EC_HEADERS without looping", async () => {
  const pebSize = 131_071 * 512;
  const maxPebBytes = 64 * 1024 * 1024;
  const geometry = { pebSize, vidHeaderOffset: 512, dataOffset: 1024 };
  const [layout0, layout1] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    geometry,
  );
  const headers = [layout0!, layout1!].map((peb) => {
    const buf = Buffer.alloc(1024, 0xff);
    ubiImage([peb], { pebSize: 2048, vidHeaderOffset: 512, dataOffset: 1024 })
      .subarray(0, 1024)
      .copy(buf);
    return buf;
  });
  const fakeEcHeader = ubiImage([{ kind: "free" }], geometry).subarray(0, 64);
  const fakeStart = 32 * 1024;
  const fakeCount = UBI_MAX_CACHED_EC_HEADERS + 10;
  const fakeEnd = fakeStart + fakeCount * 512;
  const tableBytes = ubiVolumeTable(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    ubiVolumeTableSlots(geometry),
  );
  const fileSize = pebSize * 2;
  const erasedChunk = Buffer.alloc(64 * 1024, 0xff);
  const fakeTile = Buffer.alloc(64 * 1024 + 512, 0xff);
  for (let at = 0; at + 64 <= fakeTile.length; at += 512)
    fakeEcHeader.copy(fakeTile, at);
  const read = (offset: number, length: number): Buffer => {
    const hitsPeb =
      offset < headers[0]!.length + tableBytes.length ||
      (offset + length > pebSize &&
        offset < pebSize + headers[1]!.length + tableBytes.length);
    const hitsFake = offset < fakeEnd && offset + length > fakeStart;
    if (!hitsPeb && !hitsFake)
      return length <= erasedChunk.length
        ? erasedChunk.subarray(0, length)
        : Buffer.alloc(length, 0xff);
    if (
      !hitsPeb &&
      offset >= fakeStart &&
      offset + length <= fakeEnd &&
      length <= 64 * 1024
    ) {
      const tileAt = (offset - fakeStart) % 512;
      return fakeTile.subarray(tileAt, tileAt + length);
    }
    const out = Buffer.alloc(length, 0xff);
    for (let i = 0; i < 2; i += 1) {
      const pebStart = i * pebSize;
      const header = headers[i]!;
      const hStart = Math.max(offset, pebStart);
      const hEnd = Math.min(offset + length, pebStart + header.length);
      if (hStart < hEnd)
        header
          .subarray(hStart - pebStart, hEnd - pebStart)
          .copy(out, hStart - offset);
      const tStart = Math.max(offset, pebStart + 1024);
      const tEnd = Math.min(
        offset + length,
        pebStart + 1024 + tableBytes.length,
      );
      if (tStart < tEnd)
        tableBytes
          .subarray(tStart - (pebStart + 1024), tEnd - (pebStart + 1024))
          .copy(out, tStart - offset);
    }
    const overlapStart = Math.max(offset, fakeStart);
    const overlapEnd = Math.min(offset + length, fakeEnd);
    if (overlapStart < overlapEnd) {
      const tileAt = (overlapStart - fakeStart) % 512;
      const span = overlapEnd - overlapStart;
      if (tileAt + span <= fakeTile.length)
        fakeTile.copy(out, overlapStart - offset, tileAt, tileAt + span);
      else {
        const firstSlot = Math.floor((overlapStart - fakeStart) / 512);
        const lastSlot = Math.floor((overlapEnd - 1 - fakeStart) / 512);
        for (let slot = firstSlot; slot <= lastSlot; slot += 1) {
          const at = fakeStart + slot * 512;
          const cStart = Math.max(offset, at);
          const cEnd = Math.min(offset + length, at + 64);
          if (cStart < cEnd)
            fakeEcHeader
              .subarray(cStart - at, cEnd - at)
              .copy(out, cStart - offset);
        }
      }
    }
    return out;
  };
  let stats: UbiEcHeaderCacheStats | undefined;
  const parsed = await parseUbiImage(fileSize, read, {
    limits: {
      eraseblock_bytes: maxPebBytes,
      eraseblock_count: UBI_MAX_PEBS,
    },
    onEcHeaderCacheStats: (observed) => {
      stats = observed;
    },
  });
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize, pebCount: 2 },
      volumes: [{ name: "rootfs", extractRefusal: null }],
    },
  });
  expect(stats).toBeDefined();
  expect(stats!.cachedHeaderCount).toBe(UBI_MAX_CACHED_EC_HEADERS);
  expect(stats!.cacheCapped).toBe(true);
  expect(stats!.ecHeaderScanEnd).toBeLessThan(pebSize);
});

it("honors raised eraseblock_count above the 262,144 default", async () => {
  const pebSize = 2048;
  const geometry = { pebSize, vidHeaderOffset: 64, dataOffset: 128 };
  const [layout0, layout1] = ubiLayoutPebs(
    [{ id: 0, name: "rootfs", type: "dynamic", reservedPebs: 1 }],
    geometry,
  );
  const peb0 = ubiImage([layout0!], geometry);
  const peb1 = ubiImage([layout1!], geometry);
  const freePeb = ubiImage([{ kind: "free" }], geometry);
  const pebCount = UBI_MAX_PEBS + 1;
  const fileSize = pebCount * pebSize;
  const read = (offset: number, length: number): Buffer => {
    const startPeb = Math.floor(offset / pebSize);
    const inPeb = offset % pebSize;
    if (inPeb + length <= pebSize) {
      const block = startPeb === 0 ? peb0 : startPeb === 1 ? peb1 : freePeb;
      return block.subarray(inPeb, inPeb + length);
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const pos = offset + written;
      const idx = Math.floor(pos / pebSize);
      const local = pos % pebSize;
      const take = Math.min(length - written, pebSize - local);
      const block = idx === 0 ? peb0 : idx === 1 ? peb1 : freePeb;
      block.copy(out, written, local, local + take);
      written += take;
    }
    return out;
  };
  const refused = await parseUbiImage(fileSize, read);
  expect(refused).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      failure: {
        limit: {
          name: "UBI eraseblock count",
          maximum: UBI_MAX_PEBS,
          required: pebCount,
        },
      },
    },
  });
  const raised = await parseUbiImage(fileSize, read, {
    limits: {
      eraseblock_bytes: UBI_MAX_PEB_BYTES,
      eraseblock_count: pebCount,
    },
  });
  expect(raised).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize, pebCount },
      volumes: [{ name: "rootfs", extractRefusal: null }],
    },
  });
});

it("keeps an intact 16 MiB-PEB fallback in a 64 MiB image when an orphan VID declares an impossible data_pad", async () => {
  const pebSize = UBI_MAX_PEB_BYTES;
  const geometry = { pebSize, vidHeaderOffset: 512, dataOffset: 1024 };
  const records: UbiFixtureVolumeRecord[] = [
    {
      id: 0,
      name: "kernel",
      type: "static",
      reservedPebs: 1,
      alignment: pebSize - 1024,
      dataPad: 0,
    },
  ];
  const [layout0, layout1] = ubiLayoutPebs(records, geometry);
  const tableBytes = ubiVolumeTable(records, ubiVolumeTableSlots(geometry));
  const layoutHeaders = [layout0!, layout1!].map((peb) => {
    const buf = Buffer.alloc(1024, 0xff);
    ubiImage([peb], { pebSize: 2048, vidHeaderOffset: 512, dataOffset: 1024 })
      .subarray(0, 1024)
      .copy(buf);
    return buf;
  });
  const kernelPayload = Buffer.from("KERNEL-16M", "latin1");
  const peb2Header = Buffer.alloc(1024, 0xff);
  ubiImage(
    [
      {
        kind: "leb",
        volId: 0,
        lnum: 0,
        volType: "static",
        usedEbs: 1,
        data: kernelPayload,
        sqnum: 2n,
      },
    ],
    { pebSize: 2048, vidHeaderOffset: 512, dataOffset: 1024 },
  )
    .subarray(0, 1024)
    .copy(peb2Header);
  const peb3Header = Buffer.alloc(1024, 0xff);
  ubiImage(
    [
      {
        kind: "leb",
        volId: 9,
        lnum: 0,
        data: Buffer.alloc(0),
        dataPad: 0xffff_ffff,
        sqnum: 3n,
      },
    ],
    { pebSize: 2048, vidHeaderOffset: 512, dataOffset: 1024 },
  )
    .subarray(0, 1024)
    .copy(peb3Header);
  const pebHeaders = [
    layoutHeaders[0]!,
    layoutHeaders[1]!,
    peb2Header,
    peb3Header,
  ];
  const pebBodies = [tableBytes, tableBytes, kernelPayload, Buffer.alloc(0)];
  const fileSize = 4 * pebSize;
  const erasedChunk = Buffer.alloc(64 * 1024, 0xff);
  const read = (offset: number, length: number): Buffer => {
    const startPeb = Math.floor(offset / pebSize);
    const endPeb = Math.floor((offset + length - 1) / pebSize);
    if (startPeb === endPeb && startPeb >= 0 && startPeb < 4) {
      const inPeb = offset % pebSize;
      const bodyEnd = 1024 + pebBodies[startPeb]!.length;
      if (inPeb >= bodyEnd)
        return length <= erasedChunk.length
          ? erasedChunk.subarray(0, length)
          : Buffer.alloc(length, 0xff);
    }
    const out = Buffer.alloc(length, 0xff);
    for (let i = 0; i < 4; i += 1) {
      const pebStart = i * pebSize;
      const header = pebHeaders[i]!;
      const hStart = Math.max(offset, pebStart);
      const hEnd = Math.min(offset + length, pebStart + header.length);
      if (hStart < hEnd)
        header
          .subarray(hStart - pebStart, hEnd - pebStart)
          .copy(out, hStart - offset);
      const body = pebBodies[i]!;
      const bStart = Math.max(offset, pebStart + 1024);
      const bEnd = Math.min(offset + length, pebStart + 1024 + body.length);
      if (bStart < bEnd)
        body
          .subarray(bStart - (pebStart + 1024), bEnd - (pebStart + 1024))
          .copy(out, bStart - offset);
    }
    return out;
  };
  const parsed = await parseUbiImage(fileSize, read);
  expect(parsed).toMatchObject({
    ok: true,
    value: {
      geometry: { pebSize: UBI_MAX_PEB_BYTES, pebCount: 4 },
      corruptPebCount: 1,
      volumes: [{ name: "kernel", dataBytes: 10, extractRefusal: null }],
    },
  });
});

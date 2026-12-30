import { crc32 } from "node:zlib";

import { expect, it } from "vitest";

import {
  hasTrxHeaderPrefix,
  parseTrxLayout,
  TRX_CRC_START,
  TRX_MAGIC,
  trxStoredCrc32,
  trxV2BinHeaderFlagBytes,
} from "./trx.js";
import {
  buildOpenWrtTrxV2Image,
  buildTrxImage,
  openWrtCrc32buf,
} from "./trx.fixture.js";

const layoutOf = (bytes: Uint8Array) => {
  const parsed = parseTrxLayout(bytes.subarray(0, 32), bytes.length);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

const failureOf = (bytes: Uint8Array, fileSize = bytes.length) => {
  const parsed = parseTrxLayout(bytes.subarray(0, 32), fileSize);
  if (parsed.ok) throw new Error("expected a parse failure");
  return parsed.error;
};

it("stores the CRC the way OpenWrt's trx tool computes it", () => {
  const image = buildTrxImage({ padding: 5 });
  const covered = image.subarray(TRX_CRC_START);
  expect(trxStoredCrc32(crc32(covered))).toBe(openWrtCrc32buf(covered));
  expect(image.readUInt32LE(8)).toBe(openWrtCrc32buf(covered));
});

it("reads a version 1 header and sizes each partition up to the next", () => {
  const image = buildTrxImage({ flags: 0x22, padding: 4 });
  expect(layoutOf(image)).toEqual({
    version: 1,
    headerSize: 28,
    declaredLength: image.length,
    headerCrc32: image.readUInt32LE(8),
    flags: 0x22,
    offsets: [28, 34, 40],
    partitions: [
      { slot: 0, offset: 28, size: 6 },
      { slot: 1, offset: 34, size: 6 },
      { slot: 2, offset: 40, size: 10 },
    ],
  });
});

it("reads the fourth offset of a version 2 header", () => {
  const image = buildTrxImage({
    version: 2,
    partitions: [
      Buffer.from("lzma-loader"),
      Buffer.from("kernel"),
      Buffer.from("rootfs"),
      Buffer.from("bin-header"),
    ],
  });
  const layout = layoutOf(image);
  expect(layout).toMatchObject({
    version: 2,
    headerSize: 32,
    offsets: [32, 43, 49, 55],
  });
  expect(layout.partitions.map(({ slot, size }) => [slot, size])).toEqual([
    [0, 11],
    [1, 6],
    [2, 6],
    [3, 10],
  ]);
});

it("skips zero offset slots", () => {
  const image = buildTrxImage({
    partitions: [Buffer.from("kernel"), Buffer.from("rootfs")],
    offsets: [28, 0, 34],
  });
  expect(layoutOf(image).partitions).toEqual([
    { slot: 0, offset: 28, size: 6 },
    { slot: 2, offset: 34, size: 6 },
  ]);
  const empty = buildTrxImage({ partitions: [], padding: 8, offsets: [] });
  expect(layoutOf(empty).partitions).toEqual([]);
});

it("claims only HDR0 prefixes that declare version 1 or 2", () => {
  expect(hasTrxHeaderPrefix(buildTrxImage())).toBe(true);
  expect(hasTrxHeaderPrefix(buildTrxImage({ version: 2 }))).toBe(true);
  expect(hasTrxHeaderPrefix(buildTrxImage({ version: 3 }))).toBe(false);
  expect(hasTrxHeaderPrefix(Buffer.from("HDR0 is just text here"))).toBe(false);
  expect(hasTrxHeaderPrefix(buildTrxImage().subarray(0, 15))).toBe(false);
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(TRX_MAGIC, 0);
  expect(magic.toString("latin1")).toBe("HDR0");
});

it.each([
  {
    label: "a missing magic",
    bytes: Buffer.from("NOPE".padEnd(32, "\0")),
    kind: "unrecognized",
    field: "magic",
  },
  {
    label: "an unsupported version",
    bytes: buildTrxImage({ version: 3 }),
    kind: "unsupported",
    field: "flag_version",
  },
  {
    label: "a header cut short",
    bytes: buildTrxImage({ version: 2 }).subarray(0, 30),
    kind: "truncated",
    field: "trx_header",
  },
  {
    label: "a len smaller than the header",
    bytes: buildTrxImage({ declaredLength: 20 }),
    kind: "malformed",
    field: "len",
  },
  {
    label: "a len past the end of the file",
    bytes: buildTrxImage({ declaredLength: 4096 }),
    kind: "truncated",
    field: "len",
  },
  {
    label: "an offset inside the header",
    bytes: buildTrxImage({ offsets: [12, 34, 40] }),
    kind: "malformed",
    field: "offsets[0]",
  },
  {
    label: "an offset past len",
    bytes: buildTrxImage({ offsets: [28, 34, 4096] }),
    kind: "malformed",
    field: "offsets[2]",
  },
  {
    label: "offsets out of order",
    bytes: buildTrxImage({ offsets: [28, 40, 34] }),
    kind: "malformed",
    field: "offsets[2]",
  },
] as const)("refuses $label", ({ bytes, kind, field }) => {
  const failure = failureOf(bytes);
  expect(failure.failure.kind).toBe(kind);
  expect(failure.failure).toMatchObject({ field });
});

it.each([
  ["a version 1 image", buildTrxImage(), undefined],
  [
    "a version 2 image without a fourth partition",
    buildOpenWrtTrxV2Image([Buffer.from("kernel"), Buffer.from("rootfs")]),
    undefined,
  ],
  [
    "a fourth partition of 28 bytes",
    buildOpenWrtTrxV2Image([Buffer.from("kernel"), Buffer.alloc(28)], {
      pageAlign: false,
    }),
    undefined,
  ],
  [
    "a fourth partition of 32 bytes",
    buildOpenWrtTrxV2Image(
      [
        Buffer.from("loader"),
        Buffer.from("kernel"),
        Buffer.from("rootfs"),
        Buffer.alloc(32),
      ],
      { pageAlign: false },
    ),
    { start: 56 + 22, end: 56 + 30 },
  ],
])(
  "selects the Linksys flag bytes that trx -2 sets to 0xFF for %s",
  (_case, image, expected) => {
    expect(trxV2BinHeaderFlagBytes(layoutOf(image), image.length)).toEqual(
      expected,
    );
  },
);

it("keeps the Linksys flag bytes inside the declared length", () => {
  const image = buildOpenWrtTrxV2Image(
    [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(40)],
    { pageAlign: false },
  );
  image.writeUInt32LE(56 + 26, 4);
  expect(trxV2BinHeaderFlagBytes(layoutOf(image), image.length)).toEqual({
    start: 56 + 22,
    end: 56 + 26,
  });
});

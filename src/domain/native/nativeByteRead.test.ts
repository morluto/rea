import { expect, it } from "vitest";

import {
  MAX_READ_BYTES_PER_PAGE,
  nativeByteReadSchema,
  pageNativeByteRead,
  readBytesPageLength,
} from "./nativeByteRead.js";

const page = (
  overrides: Record<string, unknown> = {},
): {
  address: string;
  requested_bytes: number;
  returned_bytes: number;
  bytes_hex: string;
  complete: boolean;
  next_cursor?: string | null;
} => ({
  address: "0x400000",
  requested_bytes: 256,
  returned_bytes: 256,
  bytes_hex: "ff".repeat(256),
  complete: true,
  ...overrides,
});

it("keeps the page within the default agent result budget after hex expansion", () => {
  // 2 hex chars per byte plus the Evidence envelope must fit 32,768 B.
  expect(MAX_READ_BYTES_PER_PAGE * 2).toBeLessThan(32_768);
  expect(readBytesPageLength(10_000_000)).toBe(MAX_READ_BYTES_PER_PAGE);
  expect(readBytesPageLength(256)).toBe(256);
  expect(readBytesPageLength(MAX_READ_BYTES_PER_PAGE)).toBe(
    MAX_READ_BYTES_PER_PAGE,
  );
});

it("accepts a paged result and rejects a continuation on a complete read", () => {
  expect(
    nativeByteReadSchema.safeParse(
      page({
        requested_bytes: 20_000,
        returned_bytes: MAX_READ_BYTES_PER_PAGE,
        bytes_hex: "ff".repeat(MAX_READ_BYTES_PER_PAGE),
        complete: false,
        next_cursor: "0x402000",
      }),
    ).success,
  ).toBe(true);
  expect(
    nativeByteReadSchema.safeParse(page({ next_cursor: "0x401000" })).success,
  ).toBe(false);
  expect(
    nativeByteReadSchema.safeParse(
      page({
        requested_bytes: 20_000,
        returned_bytes: MAX_READ_BYTES_PER_PAGE,
        bytes_hex: "ff".repeat(MAX_READ_BYTES_PER_PAGE),
        complete: false,
        next_cursor: "0x401000",
      }),
    ).success,
  ).toBe(false);
});

it("still accepts provider replies that predate next_cursor", () => {
  const { next_cursor: _omitted, ...legacy } = page();
  expect(nativeByteReadSchema.safeParse(legacy).success).toBe(true);
});

it("pages a long read at the next address and keeps the caller request", () => {
  const paged = pageNativeByteRead(
    { address: "0x400000", length: 20_000 },
    nativeByteReadSchema.parse(
      page({
        requested_bytes: MAX_READ_BYTES_PER_PAGE,
        returned_bytes: MAX_READ_BYTES_PER_PAGE,
        bytes_hex: "ff".repeat(MAX_READ_BYTES_PER_PAGE),
        complete: true,
      }),
    ),
  );
  expect(paged).toMatchObject({
    address: "0x400000",
    requested_bytes: 20_000,
    returned_bytes: MAX_READ_BYTES_PER_PAGE,
    complete: false,
    next_cursor: "0x402000",
  });
  expect(paged.bytes_hex).toHaveLength(MAX_READ_BYTES_PER_PAGE * 2);
});

it("ends paging at the segment end instead of inventing a continuation", () => {
  const paged = pageNativeByteRead(
    { address: "0x400000", length: 20_000 },
    nativeByteReadSchema.parse(
      page({
        requested_bytes: MAX_READ_BYTES_PER_PAGE,
        returned_bytes: 4096,
        bytes_hex: "ff".repeat(4096),
        complete: false,
      }),
    ),
  );
  expect(paged).toMatchObject({
    requested_bytes: 20_000,
    returned_bytes: 4096,
    complete: false,
    next_cursor: null,
  });
});

it("does not page a read that fits on one page", () => {
  const paged = pageNativeByteRead(
    { address: "0x400000", length: 256 },
    nativeByteReadSchema.parse(page()),
  );
  expect(paged).toMatchObject({
    requested_bytes: 256,
    returned_bytes: 256,
    complete: true,
    next_cursor: null,
  });
});

it("keeps an address-space prefix on the continuation address", () => {
  const paged = pageNativeByteRead(
    { address: "overlay:0x401000", length: 20_000 },
    nativeByteReadSchema.parse(
      page({
        address: "overlay:0x401000",
        requested_bytes: MAX_READ_BYTES_PER_PAGE,
        returned_bytes: MAX_READ_BYTES_PER_PAGE,
        bytes_hex: "ff".repeat(MAX_READ_BYTES_PER_PAGE),
        complete: true,
      }),
    ),
  );
  expect(paged.next_cursor).toBe("overlay:0x403000");
});

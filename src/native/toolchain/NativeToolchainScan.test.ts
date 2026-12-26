import { expect, it } from "vitest";
import type { BinaryContainer } from "../../domain/binaryContainer.js";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  scanToolchainMarkers,
  toolchainScanOrder,
  toolchainScanRetry,
} from "./NativeToolchainScan.js";

const container = (
  sections: readonly { offset: number; size: number; code?: boolean }[],
): BinaryContainer =>
  ({
    format: "elf",
    sections: sections.map(({ offset, size, code }) => ({
      format: "elf",
      name: ".s",
      type: 1,
      flags: code === true ? 6n : 2n,
      address: 0n,
      declared_range: { offset: BigInt(offset), size: BigInt(size) },
      offset,
      size,
      file_backed: true,
      read_only: false,
      compressed: false,
    })),
  }) as unknown as BinaryContainer;

const covers = (
  ranges: readonly { start: number; end: number }[],
  size: number,
) => {
  const seen = new Uint8Array(size);
  for (const { start, end } of ranges)
    for (let at = start; at < end; at += 1) seen[at]! += 1;
  return seen.every((count) => count === 1);
};

it("orders data sections, then unsectioned bytes, then instruction sections", () => {
  const order = toolchainScanOrder(
    container([
      { offset: 100, size: 100, code: true },
      { offset: 150, size: 100 },
      { offset: 400, size: 50 },
    ]),
    500,
  );
  expect(order).toEqual([
    { start: 150, end: 250 },
    { start: 400, end: 450 },
    { start: 0, end: 100 },
    { start: 250, end: 400 },
    { start: 450, end: 500 },
    { start: 100, end: 150 },
  ]);
  expect(covers(order, 500)).toBe(true);
});

it("clips sections that leave the image", () => {
  const order = toolchainScanOrder(container([{ offset: 80, size: 50 }]), 100);
  expect(order).toEqual([
    { start: 80, end: 100 },
    { start: 0, end: 80 },
  ]);
});

it("orders tens of thousands of interleaved sections exactly once", () => {
  const sections = Array.from({ length: 50_000 }, (_, index) => ({
    offset: index * 16,
    size: 8,
    code: index % 2 === 0,
  }));
  const size = 50_000 * 16;
  const order = toolchainScanOrder(container(sections), size);
  expect(covers(order, size)).toBe(true);
});

it("matches an exact marker on a final run that reaches the end of the image", async () => {
  const bytes = Buffer.from("\0hs_init", "latin1");
  const source = bufferByteSource(bytes, 0);
  const full = await scanToolchainMarkers(
    source,
    container([]),
    bytes.length,
    65_536,
    0,
    () => Promise.resolve(),
  );
  expect(full.markers.map((marker) => marker.id)).toEqual(["haskell.hs_init"]);
  expect(full.coverage.status).toBe("complete");
});

it("does not match an exact marker on a run cut by the scan budget", async () => {
  const bytes = Buffer.from("\0GHCRTSX\0hs_init\0", "latin1");
  const source = bufferByteSource(bytes, 0);
  const empty = container([]);
  const cut = await scanToolchainMarkers(source, empty, 7, 65_536, 0, () =>
    Promise.resolve(),
  );
  expect(cut.markers.map((marker) => marker.id)).toEqual([]);
  const full = await scanToolchainMarkers(
    source,
    empty,
    bytes.length,
    65_536,
    0,
    () => Promise.resolve(),
  );
  expect(full.markers.map((marker) => marker.id)).toEqual(["haskell.hs_init"]);
});

it("asks for a larger limit only while the control can still be raised", () => {
  expect(toolchainScanRetry("max_version_bytes", 65_536, 16_777_216)).toBe(
    "Retry with a larger max_version_bytes (at most 16777216) to search further.",
  );
  const atMaximum = toolchainScanRetry(
    "max_version_bytes",
    16_777_216,
    16_777_216,
  );
  expect(atMaximum).not.toContain("Retry");
  expect(atMaximum).toContain("cannot finish the search");
});

it.each([
  ["hs_init", ["haskell.hs_init"]],
  ["GHCRTSX", []],
] as const)(
  "rejects a short read before classifying the final run in %s",
  async (text, expected) => {
    const bytes = Buffer.from(`\0${text}`, "latin1");
    const source = bufferByteSource(bytes, 0);
    const scan = (available: number) =>
      scanToolchainMarkers(
        {
          ...source,
          readRange: (offset, length) =>
            source.readRange(offset, Math.min(length, available)),
        },
        container([]),
        bytes.length,
        65_536,
        0,
        async () => {},
      );
    const full = await scan(bytes.length);
    expect(full.markers.map((marker) => marker.id)).toEqual(expected);
    await expect(scan(bytes.length - 1)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  },
);

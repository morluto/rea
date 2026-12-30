import { expect, it } from "vitest";
import { unaccountedBytes, unaccountedRanges } from "./unaccountedBytes.js";

it("reports the same gaps and totals for clipped, overlapping and adjacent extents in either order", () => {
  const extents = [
    { offset: 17, size: 3 },
    { offset: 4, size: 8 },
    { offset: 14, size: 2 },
    { offset: 13, size: 0 },
    { offset: 15, size: 2 },
    { offset: 23, size: 13 },
    { offset: 16, size: 1 },
    { offset: 1, size: 2 },
    { offset: 34, size: 1 },
  ];
  for (const order of [extents, extents.toReversed()]) {
    const original = [...order];
    expect([...unaccountedRanges(10, 30, order)]).toEqual([
      { offset: 12, length: 2 },
      { offset: 20, length: 3 },
    ]);
    expect(unaccountedBytes(10, 30, order)).toEqual({
      bytes: 5,
      ranges: 2,
      firstOffset: 12,
    });
    expect(order).toEqual(original);
  }
});
it("keeps an empty window distinct from an entirely unclaimed one", () => {
  expect([...unaccountedRanges(4, 4, [])]).toEqual([]);
  expect([...unaccountedRanges(4, 8, [])]).toEqual([{ offset: 4, length: 4 }]);
  expect(unaccountedBytes(4, 8, [{ offset: 3, size: 7 }])).toEqual({
    bytes: 0,
    ranges: 0,
    firstOffset: null,
  });
});

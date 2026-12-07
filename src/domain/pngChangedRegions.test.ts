import { expect, it } from "vitest";
import { ChangedRegionGrid } from "./pngChangedRegions.js";

it("keeps only the largest regions and counts the rest", () => {
  // Isolated boxes of varying size on a 4-pixel grid, two cells apart.
  const grid = new ChangedRegionGrid(4096, 64, 4);
  const sizes = [3, 1, 4, 2, 4, 1, 3, 2, 1, 4];
  sizes.forEach((size, index) => {
    for (let y = 0; y < size; y += 1)
      for (let x = 0; x < size; x += 1) grid.record(index * 16 + x, y);
  });
  const all = grid.regions(1024);
  expect(all.total).toBe(sizes.length);
  const top = grid.regions(3);
  expect(top).toEqual({
    cell_pixels: 4,
    total: sizes.length,
    omitted: sizes.length - 3,
    items: all.items.slice(0, 3),
  });
  expect(top.items.map(({ x, width }) => [x, width])).toEqual([
    [32, 4],
    [64, 4],
    [144, 4],
  ]);
});

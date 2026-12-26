import { expect, it } from "vitest";
import type { ProcessTableEntry } from "./ProcessOwnership.js";
import { descendantsOf } from "./ProcessOwnershipProcessTree.js";

const row = (pid: number, parentPid: number): ProcessTableEntry => ({
  pid,
  parentPid,
  processGroupId: 1000,
  state: "S",
  command: "modeled process",
});

it("retains a wide family directly and through an intermediate parent", () => {
  const table = [row(99, 0), row(1000, 0), row(1001, 1000)];
  for (let i = 0; i < 130_000; i++) table.push(row(1002 + i, 1001));
  for (const [root, offset] of [
    [1000, 2],
    [1001, 3],
  ] as const) {
    const found = descendantsOf([root], table);
    expect(found).toHaveLength(table.length - offset);
    expect(
      found.every((process, index) => process === table[index + offset]),
    ).toBe(true);
  }
});

it("keeps breadth-first table order across several parents", () => {
  const table = [
    row(10, 1),
    row(1, 0),
    row(4, 3),
    row(2, 1),
    row(6, 2),
    row(3, 1),
    row(5, 3),
    row(99, 0),
  ];
  expect(descendantsOf([1], table).map(({ pid }) => pid)).toEqual([
    10, 2, 3, 6, 4, 5,
  ]);
});

it("excludes all selected roots and visits repeated or cyclic PIDs once", () => {
  const first = row(3, 2);
  const leaf = row(4, 3);
  const table = Object.freeze([
    row(1, 3),
    row(2, 1),
    first,
    { ...first, command: "later duplicate" },
    leaf,
  ]);
  const found = descendantsOf([1, 2, 1], table);
  expect(found).toHaveLength(2);
  expect(found[0]).toBe(first);
  expect(found[1]).toBe(leaf);
});

it("returns no descendants for empty or unobserved roots", () => {
  const table = [row(1, 0), row(2, 1)];
  expect(descendantsOf([], table)).toEqual([]);
  expect(descendantsOf([99], table)).toEqual([]);
});

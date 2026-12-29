import { expect, it } from "vitest";
import { pageViewCoverage } from "./analysisViewCoverage.js";

it.each([
  { offset: 0, examined: 2, total: 5, status: "page", next_offset: 2 },
  { offset: 1, examined: 2, total: 5, status: "page", next_offset: 3 },
  { offset: 3, examined: 2, total: 5, status: "page", next_offset: null },
  { offset: 0, examined: 0, total: 5, status: "empty", next_offset: 0 },
  { offset: 5, examined: 0, total: 5, status: "empty", next_offset: null },
  { offset: 9, examined: 0, total: 5, status: "empty", next_offset: null },
  { offset: 0, examined: 0, total: 0, status: "empty", next_offset: null },
])(
  "continues only while rows remain: $offset + $examined of $total",
  ({ offset, examined, total, status, next_offset }) => {
    expect(pageViewCoverage(offset, examined, total)).toEqual({
      status,
      examined,
      total,
      next_offset,
      exhausted: next_offset === null,
    });
  },
);

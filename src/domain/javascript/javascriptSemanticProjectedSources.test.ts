import * as t from "@babel/types";
import { expect, it } from "vitest";
import {
  semanticNormalizeCapturedSelections,
  type SemanticCapturedSelection,
} from "./javascriptSemanticProjectedSources.js";

const capture = (name: string, depth: number): SemanticCapturedSelection => ({
  at: t.identifier(name),
  depth,
});

it("returns captures that are already normalized without copying them", () => {
  const captures = [capture("outer", 1), capture("inner", 3)];

  expect(semanticNormalizeCapturedSelections(captures)).toBe(captures);
  expect(semanticNormalizeCapturedSelections(captures, 3)).toBe(captures);
});

it("orders captures, keeps the last at each depth and drops depths outside the path", () => {
  const first = capture("first", 2);
  const last = capture("last", 2);
  const shallow = capture("shallow", 1);
  const deep = capture("deep", 4);
  const consumed = capture("consumed", 0);

  expect(
    semanticNormalizeCapturedSelections([deep, first, last, shallow]),
  ).toEqual([shallow, last, deep]);
  expect(semanticNormalizeCapturedSelections([shallow, deep], 3)).toEqual([
    shallow,
  ]);
  expect(semanticNormalizeCapturedSelections([consumed, shallow])).toEqual([
    shallow,
  ]);
  expect(semanticNormalizeCapturedSelections([consumed])).toBeUndefined();
  expect(semanticNormalizeCapturedSelections([deep], 3)).toBeUndefined();
});

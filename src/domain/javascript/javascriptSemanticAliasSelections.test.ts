import { afterEach, expect, it, vi } from "vitest";
import {
  SemanticAliasSelections,
  type SemanticAliasSelectionPath,
} from "./javascriptSemanticAliasSelections.js";

const normalizer = () => new SemanticAliasSelections(() => undefined);

afterEach(() => {
  vi.restoreAllMocks();
});

it("normalizes a first path of single keys without serializing any key", () => {
  const path = Array.from({ length: 64 }, (_, index) =>
    index % 8 === 0 ? null : `key${String(index)}`,
  );
  const serialize = vi.spyOn(JSON, "stringify");
  const normalized = normalizer().normalize({}, path);
  const serializations = serialize.mock.calls.length;
  serialize.mockRestore();

  expect(serializations).toBe(0);
  expect(normalized).toEqual(path);
});

it.each<{
  readonly name: string;
  readonly path: SemanticAliasSelectionPath;
  readonly expected: SemanticAliasSelectionPath;
}>([
  {
    name: "sorts and deduplicates alternatives",
    path: [{ alternatives: ["b", "a", "b"] }],
    expected: [{ alternatives: ["a", "b"] }],
  },
  {
    name: "collapses equal alternatives to their key",
    path: [{ alternatives: ["a", "a"] }],
    expected: ["a"],
  },
  {
    name: "unwraps a single alternative",
    path: [{ alternatives: ["a"] }],
    expected: ["a"],
  },
  {
    name: "widens alternatives that include an unknown key",
    path: [{ alternatives: ["a", null] }],
    expected: [null],
  },
])("$name", ({ path, expected }) => {
  expect(normalizer().normalize({}, path)).toEqual(expected);
});

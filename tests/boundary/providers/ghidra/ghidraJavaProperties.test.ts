import { describe, expect, it } from "vitest";
import { parseGhidraJavaProperties } from "../../../../src/ghidra/GhidraJavaProperties.js";

const entries = (content: string): ReadonlyArray<readonly [string, string]> => {
  const parsed = parseGhidraJavaProperties(content);
  if (!parsed.ok) throw new Error(parsed.error);
  return [...parsed.value];
};

describe("Ghidra Java properties at end of file", () => {
  it.each([
    ["\\", [["", ""]]],
    ["\\\n", [["", ""]]],
    [
      "a=1\n\\",
      [
        ["a", "1"],
        ["", ""],
      ],
    ],
    [
      "a=1\r\n\\\r\n",
      [
        ["a", "1"],
        ["", ""],
      ],
    ],
    ["\\\n\\\n", [["", ""]]],
  ] as const)(
    "keeps the empty property OpenJDK Properties.load records for %j",
    (content, expected) => {
      expect(entries(content)).toEqual(expected);
    },
  );

  it.each([
    ["", []],
    ["\n", []],
    ["\\\n\n", []],
    ["a=1\n\n", [["a", "1"]]],
    ["a=1\n\\\n\n", [["a", "1"]]],
    ["# comment \\\n", []],
    [
      "a=\\\n\nb=2\n",
      [
        ["a", ""],
        ["b", "2"],
      ],
    ],
  ] as const)(
    "still ignores blank and comment lines for %j",
    (content, expected) => {
      expect(entries(content)).toEqual(expected);
    },
  );
});

import { describe, expect, it } from "vitest";
import { svdDimNames } from "./firmwareSvdXml.js";

describe("svdDimNames", () => {
  it.each([
    ["UART[%s]", 3, null, ["UART[0]", "UART[1]", "UART[2]"]],
    ["CH%s_%s", 2, "A,BC", ["CHA_A", "CHBC_BC"]],
    ["GPIO", 2, "8-9", ["GPIO8", "GPIO9"]],
    ["P%s", 3, "x-z", ["Px", "Py", "Pz"]],
    ["R%s", 11, null, Array.from({ length: 11 }, (_, i) => `R${String(i)}`)],
  ] as const)(
    "names %s instances and reports each name's length without building it",
    (rawName, dim, dimIndex, expected) => {
      const names = svdDimNames(rawName, dim, dimIndex);
      const indexes = Array.from({ length: dim }, (_, i) => i);
      expect(indexes.map((i) => names.nameAt(i))).toEqual(expected);
      expect(indexes.map((i) => names.lengthAt(i))).toEqual(
        expected.map((name) => name.length),
      );
    },
  );
});

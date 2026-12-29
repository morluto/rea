import { expect, it } from "vitest";
import { BinaryReader } from "./binaryContainer.js";
import { ShapePath, ShapeReader, type Paint } from "./swfShape.js";

it.each([
  { kind: "horizontal", bits: 0b1_0111_0_0_111111111, to: "-1 0" },
  { kind: "vertical", bits: 0b1_0111_0_1_000000010, to: "0 2" },
  { kind: "general", bits: 0b1_0011_1_11111_00010, to: "-1 2" },
])(
  "reads the exact flags and signed deltas of a $kind edge",
  ({ bits, to }) => {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(bits);
    const input = new ShapeReader(new BinaryReader(bytes, true, "swf"), 32, 0);
    const path = new ShapePath();
    const fill: Paint = { attrs: "", edges: [] };
    path.styles([fill], [], 0, 1, 0);
    path.edge(input);
    expect(input.offset).toBe(bytes.length);
    expect(fill.edges).toEqual([{ from: "0 0", to, control: undefined }]);
  },
);

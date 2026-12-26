import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { morphSvg } from "./swfMorphShape.js";
import { exportSwfShape } from "./swfShape.js";
import { morphGradient, morphShape } from "../../tests/fixtures/swfShape.js";

const exportMorph = (tag: Buffer) => {
  const header = (tag.readUInt16LE(0) & 63) === 63 ? 6 : 2;
  const bytes = tag.subarray(header);
  return exportSwfShape(
    { code: 84, tagOffset: 0, payloadOffset: header, bytes },
    {
      work: new Budget(1024),
      output: new Budget(1 << 20),
      movieBytes: tag.length,
      expandedBytes: tag.length,
      inflatedBytes: tag.length,
    },
    morphSvg,
  );
};

it.each([1, 2] as const)(
  "preserves morph gradient spread mode %i and linear RGB interpolation",
  (spread) => {
    const tag = morphShape(84, {
      paint: morphGradient(0x10, { spread, interpolation: 1 }),
    });
    const pair = exportMorph(tag);
    expect(pair.map((shape) => shape.metadata.conversion)).toEqual([
      "svg",
      "svg",
    ]);
    for (const shape of pair) {
      const svg = shape.bytes.toString();
      expect(svg).toContain(
        `spreadMethod="${spread === 1 ? "reflect" : "repeat"}"`,
      );
      expect(svg).toContain('color-interpolation="linearRGB"');
    }
  },
);

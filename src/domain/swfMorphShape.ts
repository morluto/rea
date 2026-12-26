import { BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import { reserve } from "./swfMedia.js";
import {
  readStroke,
  renderSvg,
  type ShapeLayer,
  type Paint,
  ShapeGradient,
  ShapePath,
  ShapeReader,
  ShapeStop,
} from "./swfShape.js";

const paints = (input: ShapeReader, work: Budget) => {
  const start: ShapeLayer = { fills: [], strokes: [] };
  const end: ShapeLayer = { fills: [], strokes: [] };
  const style = (
    kind: number,
    attribute: "fill" | "stroke",
    index: number,
  ): [Paint, Paint] => {
    if (!kind)
      return [
        { attrs: input.color(attribute), edges: [] },
        { attrs: input.color(attribute), edges: [] },
      ];
    if (kind !== 0x10 && kind !== 0x12) throw new ShapeStop("unsupported");
    const id = attribute + String(index + 1);
    const a = new ShapeGradient(input, id, kind);
    const b = new ShapeGradient(input, id, kind);
    const spread = ["pad", "reflect", "repeat"][input.bits(2)];
    const interpolation = ["sRGB", "linearRGB"][input.bits(2)];
    const count = input.bits(4);
    if (!spread || !interpolation || count < 1 || count > 8)
      throw new ShapeStop("malformed");
    reserve(work, count * 2);
    for (let i = 0; i < count; i++) {
      a.readStop(input);
      b.readStop(input);
    }
    return [
      a.paint(attribute, spread, interpolation),
      b.paint(attribute, spread, interpolation),
    ];
  };
  const fills = input.count();
  reserve(work, fills);
  for (let i = 0; i < fills; i++) {
    const [a, b] = style(input.bits(8), "fill", i);
    start.fills.push(a);
    end.fills.push(b);
  }
  const lines = input.count();
  reserve(work, lines);
  for (let i = 0; i < lines; i++) {
    const startWidth = input.short(),
      endWidth = input.short();
    const flags = input.code === 84 ? input.bits(16) : 0;
    const stroke = readStroke(input, flags);
    const [a, b] = style(flags & 0x800 ? input.bits(8) : 0, "stroke", i);
    start.strokes.push(stroke(startWidth, a));
    end.strokes.push(stroke(endWidth, b));
  }
  return { start, end };
};

const edges = (
  first: ShapeReader,
  last: ShapeReader,
  layers: ReturnType<typeof paints>,
  work: Budget,
) => {
  const a = new ShapePath(),
    b = new ShapePath();
  const fillBits = first.bits(4),
    lineBits = first.bits(4);
  last.bits(8);
  let left = 0,
    right = 0,
    line = 0;
  const nextStart = () => {
    while (true) {
      reserve(work);
      if (first.bits(1)) return true;
      const flags = first.bits(5);
      if (!flags) return false;
      if (flags & 16) throw new ShapeStop("malformed");
      if (flags & 1) a.move(first);
      if (flags & 2) left = first.bits(fillBits);
      if (flags & 4) right = first.bits(fillBits);
      if (flags & 8) line = first.bits(lineBits);
      a.styles(layers.start.fills, layers.start.strokes, left, right, line);
      b.styles(layers.end.fills, layers.end.strokes, left, right, line);
    }
  };
  const nextEnd = () => {
    while (true) {
      reserve(work);
      if (last.bits(1)) return true;
      const flags = last.bits(5);
      if (!flags) return false;
      if (flags !== 1) throw new ShapeStop("malformed");
      b.move(last);
    }
  };
  while (true) {
    const more = nextStart();
    if (more !== nextEnd()) throw new ShapeStop("malformed");
    if (!more) break;
    a.edge(first);
    b.edge(last);
  }
  first.finish();
  last.finish();
};

export const morphSvg = (input: ShapeReader, work: Budget, output: Budget) => {
  const start = input.rect(),
    end = input.rect();
  if (start.w <= 0 || start.h <= 0 || end.w <= 0 || end.h <= 0)
    throw new ShapeStop("unsupported");
  if (input.code === 84) {
    input.rect();
    input.rect();
    if (input.bits(8) & 0xfc) throw new ShapeStop("malformed");
  }
  const offset = input.long();
  const bytes = input.source.bytes;
  const split = input.offset + offset;
  if (split >= bytes.length) throw new ShapeStop("malformed");
  const part = (from: number, to: number) =>
    new ShapeReader(
      new BinaryReader(bytes.subarray(from, to), true, "swf"),
      input.code,
      0,
    );
  const first = part(input.offset, split),
    last = part(split, bytes.length);
  const layers = paints(first, work);
  edges(first, last, layers, work);
  const render = (bounds: typeof start, layer: ShapeLayer) =>
    renderSvg(bounds, false, output, [layer]);
  return [render(start, layers.start), render(end, layers.end)] as const;
};

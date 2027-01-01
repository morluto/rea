import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import {
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";
import type { SwfShapeMetadata } from "./formatMetadata/swfMetadata.js";
import { appendToMapList } from "./appendToMapList.js";

export interface SwfShapeRecord {
  readonly code: SwfShapeMetadata["tag_code"];
  readonly tagOffset: number;
  readonly payloadOffset: number;
  readonly bytes: Buffer;
}

export class ShapeStop extends Error {
  constructor(readonly reason: "unsupported" | "malformed") {
    super(reason);
  }
}

export class ShapeReader {
  #bit: number;
  constructor(
    readonly source: BinaryReader,
    readonly code: SwfShapeRecord["code"],
    start = 2,
  ) {
    this.#bit = start * 8;
  }

  get offset() {
    return this.#bit / 8;
  }

  long() {
    const value = this.source.u32(this.offset);
    this.#bit += 32;
    return value;
  }

  align() {
    this.#bit = Math.ceil(this.#bit / 8) * 8;
  }

  bits(count: number) {
    let value = 0;
    while (count > 0) {
      const available = 8 - (this.#bit & 7);
      const take = Math.min(count, available);
      const b = this.source.u8(this.#bit >>> 3);
      value =
        value * (1 << take) + ((b >> (available - take)) & ((1 << take) - 1));
      this.#bit += take;
      count -= take;
    }
    return value;
  }

  signed(count: number) {
    const value = this.bits(count);
    return value >= 2 ** (count - 1) ? value - 2 ** count : value;
  }

  short(signed = false) {
    const value = signed
      ? this.source.i16(this.#bit >>> 3)
      : this.source.u16(this.#bit >>> 3);
    this.#bit += 16;
    return value;
  }

  rect() {
    const width = this.bits(5);
    const x = this.signed(width);
    const w = this.signed(width) - x;
    const y = this.signed(width);
    const h = this.signed(width) - y;
    this.align();
    return { x, y, w, h };
  }

  matrix() {
    const pair = (fallback: number) => {
      if (!this.bits(1)) return [fallback, fallback] as const;
      const width = this.bits(5);
      return [this.signed(width) / 65536, this.signed(width) / 65536] as const;
    };
    const [a, d] = pair(1);
    const [b, c] = pair(0);
    const width = this.bits(5);
    const x = this.signed(width);
    const y = this.signed(width);
    this.align();
    if (a * d === b * c) throw new ShapeStop("unsupported");
    return `matrix(${a} ${b} ${c} ${d} ${x} ${y})`;
  }

  color(attribute: "fill" | "stroke" | "stop") {
    const color = this.bits(24).toString(16).padStart(6, "0");
    const alpha = this.code >= 32 ? this.bits(8) : 255;
    const opacity =
      alpha === 255 ? "" : ` ${attribute}-opacity="${alpha / 255}"`;
    return `${attribute === "stop" ? "stop-color" : attribute}="#${color}"${opacity}`;
  }

  count() {
    const first = this.bits(8);
    return first === 255 && this.code !== 2 ? this.short() : first;
  }

  finish(end = this.source.bytes.length) {
    this.align();
    if (this.offset !== end) throw new ShapeStop("malformed");
  }
}

interface Edge {
  readonly from: string;
  readonly to: string;
  readonly control: string | undefined;
}

export interface Paint {
  readonly attrs: string;
  readonly define?: (add: Append) => void;
  readonly noClose?: boolean;
  readonly edges: Edge[];
}

type Append = (chunk: string) => void;

export class ShapeGradient {
  readonly #matrix: string;
  readonly #stops: { ratio: number; color: string }[] = [];

  constructor(
    input: ShapeReader,
    readonly id: string,
    readonly kind: number,
  ) {
    this.#matrix = input.matrix();
  }

  readStop(input: ShapeReader) {
    const ratio = input.bits(8);
    if (ratio < (this.#stops.at(-1)?.ratio ?? -1))
      throw new ShapeStop("malformed");
    this.#stops.push({ ratio, color: input.color("stop") });
  }

  paint(
    attribute: "fill" | "stroke",
    spread: string,
    interpolation: string,
    focal = 0,
  ): Paint {
    const { id } = this;
    return {
      attrs: `${attribute}="url(#${id})"`,
      edges: [],
      define: (add) => this.#write(add, spread, interpolation, focal),
    };
  }

  #write(add: Append, spread: string, interpolation: string, focal: number) {
    const { id, kind } = this;
    const matrix = this.#matrix;
    const tag = kind === 0x10 ? "linearGradient" : "radialGradient";
    const geometry =
      kind === 0x10
        ? 'x1="-16384" y1="0" x2="16384" y2="0"'
        : `cx="0" cy="0" r="16384" fx="${focal * 64}" fy="0"`;
    add(
      `  <defs><${tag} id="${id}" gradientUnits="userSpaceOnUse" ${geometry} gradientTransform="${matrix}" spreadMethod="${spread}" color-interpolation="${interpolation}">\n`,
    );
    for (const stop of this.#stops)
      add(`    <stop offset="${stop.ratio / 255}" ${stop.color}/>\n`);
    add(`  </${tag}></defs>\n`);
  }
}

export const readGradientHeader = (input: ShapeReader, kind: number) => {
  const spread = ["pad", "reflect", "repeat"][input.bits(2)];
  const interpolation = ["sRGB", "linearRGB"][input.bits(2)];
  const count = input.bits(4);
  const legacy = input.code === 2 || input.code === 22 || input.code === 32;
  if (
    !spread ||
    !interpolation ||
    !count ||
    (input.code !== 83 && (count > 8 || kind === 0x13)) ||
    (legacy && (spread !== "pad" || interpolation !== "sRGB"))
  )
    throw new ShapeStop("malformed");
  return { spread, interpolation, count };
};

const paintStyle = (
  input: ShapeReader,
  work: Budget,
  attribute: "fill" | "stroke",
  index: number,
): Paint => {
  const kind = input.bits(8);
  if (kind === 0) return { attrs: input.color(attribute), edges: [] };
  const id = attribute + String(index + 1);
  if (kind !== 0x10 && kind !== 0x12 && kind !== 0x13)
    throw new ShapeStop("unsupported");
  const gradient = new ShapeGradient(input, id, kind);
  const { spread, interpolation, count } = readGradientHeader(input, kind);
  reserve(work, count);
  for (let i = 0; i < count; i++) gradient.readStop(input);
  const focal = kind === 0x13 ? input.short(true) : 0;
  if (Math.abs(focal) > 256) throw new ShapeStop("malformed");
  return gradient.paint(attribute, spread, interpolation, focal);
};

const strokeStyle = (
  input: ShapeReader,
  work: Budget,
  index: number,
): Paint => {
  const width = input.short();
  const flags = input.code === 83 ? input.bits(16) : 0;
  const stroke = readStroke(input, flags);
  const paint =
    flags & 0x800
      ? paintStyle(input, work, "stroke", index)
      : { attrs: input.color("stroke"), edges: [] };
  return stroke(width, paint);
};

export const readStroke = (input: ShapeReader, flags: number) => {
  const caps = ["round", "butt", "square"];
  const cap = caps[flags >>> 14];
  const end = caps[flags & 3];
  const join = ["round", "bevel", "miter"][(flags >>> 12) & 3];
  if (!cap || !end || !join || flags & 0xf8) throw new ShapeStop("malformed");
  const scaling = (flags >>> 9) & 3;
  if (cap !== end || flags & 0x100 || scaling === 1 || scaling === 2)
    throw new ShapeStop("unsupported");
  const miter = join === "miter" ? input.short() / 256 : undefined;
  if (miter !== undefined && miter < 1) throw new ShapeStop("unsupported");
  const limit = miter === undefined ? "" : ` stroke-miterlimit="${miter}"`;
  return (width: number, paint: Paint): Paint => {
    const thickness =
      width && scaling === 0
        ? `stroke-width="${width}"`
        : `stroke-width="${width ? width / 20 : 1}" vector-effect="non-scaling-stroke"`;
    return {
      ...paint,
      attrs: `fill="none" ${paint.attrs} ${thickness} stroke-linejoin="${join}" stroke-linecap="${cap}"${limit}`,
      noClose: Boolean(flags & 4),
    };
  };
};

const styles = (
  input: ShapeReader,
  work: Budget,
  stroke: boolean,
  base: number,
) => {
  const count = input.count();
  reserve(work, count);
  return Array.from({ length: count }, (_, index): Paint =>
    stroke
      ? strokeStyle(input, work, base + index)
      : paintStyle(input, work, "fill", base + index),
  );
};

const select = (styles: Paint[], index: number) => {
  if (!index) return undefined;
  const paint = styles[index - 1];
  if (!paint) throw new ShapeStop("malformed");
  return paint;
};

export class ShapePath {
  #x = 0;
  #y = 0;
  #left: Paint | undefined;
  #right: Paint | undefined;
  #line: Paint | undefined;
  move(input: ShapeReader) {
    const width = input.bits(5);
    this.#x = input.signed(width);
    this.#y = input.signed(width);
  }

  styles(
    fills: Paint[],
    strokes: Paint[],
    left: number,
    right: number,
    line: number,
  ) {
    this.#left = select(fills, left);
    this.#right = select(fills, right);
    this.#line = select(strokes, line);
  }

  edge(input: ShapeReader) {
    let x = this.#x,
      y = this.#y;
    const from = `${x} ${y}`;
    const straight = input.bits(1) === 1;
    const width = input.bits(4) + 2;
    let control: string | undefined;
    if (!straight) {
      x += input.signed(width);
      y += input.signed(width);
      control = `${x} ${y}`;
    }
    const bothAxes = !straight || input.bits(1) === 1;
    if (bothAxes) {
      x += input.signed(width);
      y += input.signed(width);
    } else {
      const vertical = input.bits(1) === 1;
      const delta = input.signed(width);
      if (vertical) y += delta;
      else x += delta;
    }
    const to = `${x} ${y}`;
    this.#x = x;
    this.#y = y;
    const left = this.#left,
      right = this.#right,
      line = this.#line;
    if (left !== right) {
      left?.edges.push({ from: to, to: from, control });
      right?.edges.push({ from, to, control });
    }
    line?.edges.push({ from, to, control });
  }
}

function* layers(input: ShapeReader, work: Budget) {
  let fills = styles(input, work, false, 0);
  let strokes = styles(input, work, true, 0);
  let fillBits = input.bits(4);
  let lineBits = input.bits(4);
  let fillBase = 0,
    strokeBase = 0;
  let leftId = 0,
    rightId = 0,
    lineId = 0;
  const path = new ShapePath();
  while (true) {
    reserve(work);
    if (!input.bits(1)) {
      const flags = input.bits(5);
      if (!flags) break;
      if (flags & 1) path.move(input);
      if (flags & 2) leftId = input.bits(fillBits);
      if (flags & 4) rightId = input.bits(fillBits);
      if (flags & 8) lineId = input.bits(lineBits);
      if (flags & 16) {
        if (input.code === 2) throw new ShapeStop("unsupported");
        yield { fills, strokes };
        input.align();
        fillBase += fills.length;
        strokeBase += strokes.length;
        fills = styles(input, work, false, fillBase);
        strokes = styles(input, work, true, strokeBase);
        fillBits = input.bits(4);
        lineBits = input.bits(4);
      }
      path.styles(fills, strokes, leftId, rightId, lineId);
      continue;
    }
    path.edge(input);
  }
  input.finish();
  yield { fills, strokes };
}

const segment = (edge: Edge) =>
  edge.control ? `Q${edge.control} ${edge.to}` : `L${edge.to}`;

function* contours(edges: Edge[]) {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) appendToMapList(outgoing, edge.from, edge);
  for (const [start, list] of outgoing) {
    while (list.length) {
      let point = start;
      yield "M" + start;
      do {
        const edge = outgoing.get(point)?.pop();
        if (!edge) throw new ShapeStop("malformed");
        yield segment(edge);
        point = edge.to;
      } while (point !== start);
      yield "Z";
    }
  }
}

function* lines(edges: Edge[], noClose = false) {
  let start: string | undefined, last: string | undefined;
  for (const edge of edges) {
    if (edge.from !== last) {
      start = edge.from;
      yield "M" + start;
    }
    yield segment(edge);
    last = edge.to;
    if (!noClose && last === start) {
      yield "Z";
      last = undefined;
    }
  }
}

export interface ShapeLayer {
  fills: Paint[];
  strokes: Paint[];
}

export const renderSvg = (
  bounds: ReturnType<ShapeReader["rect"]>,
  nonzero: boolean,
  output: Budget,
  drawLayers: Iterable<ShapeLayer>,
) => {
  const { x, y, w, h } = bounds;
  const chunks: string[] = [];
  const add = (ascii: string) => {
    reserve(output, ascii.length, mediaLimit);
    chunks.push(ascii);
  };
  add(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w / 20}" height="${h / 20}" viewBox="${x} ${y} ${w} ${h}" fill-rule="${nonzero ? "nonzero" : "evenodd"}">\n`,
  );
  const draw = (paints: Paint[], path: typeof lines) => {
    for (const paint of paints) {
      if (!paint.edges.length) continue;
      add(`  <path ${paint.attrs} d="`);
      for (const part of path(paint.edges, paint.noClose)) add(part);
      add('"/>\n');
    }
  };
  for (const { fills, strokes } of drawLayers) {
    for (const group of [fills, strokes]) {
      for (const paint of group) if (paint.edges.length) paint.define?.(add);
    }
    draw(fills, contours);
    draw(strokes, lines);
  }
  add("</svg>\n");
  return Buffer.from(chunks.join(""));
};

const svg = (input: ShapeReader, work: Budget, output: Budget) => {
  const bounds = input.rect();
  const { w, h } = bounds;
  if (w <= 0 || h <= 0) throw new ShapeStop("unsupported");
  let nonzero = false;
  if (input.code === 83) {
    input.rect();
    const flags = input.bits(8);
    if (flags & 0xf8) throw new ShapeStop("malformed");
    nonzero = Boolean(flags & 4);
  }
  return renderSvg(bounds, nonzero, output, layers(input, work));
};

export interface SwfShape {
  readonly bytes: Buffer;
  readonly metadata: SwfShapeMetadata;
}

export const exportSwfShape = (
  tag: SwfShapeRecord,
  budgets: SwfMediaBudgets,
  convert: (
    input: ShapeReader,
    work: Budget,
    output: Budget,
  ) => Buffer | readonly [Buffer, Buffer] = svg,
): SwfShape[] => {
  const { work, output } = budgets;
  const { code, tagOffset, payloadOffset, bytes } = tag;
  const source = new BinaryReader(bytes, true, "swf");
  const id = bytes.length < 2 ? null : source.u16(0) || null;
  const result = (
    conversion: SwfShapeMetadata["conversion"],
    value: Buffer = bytes,
    endpoint?: "start" | "end",
    limits?: SwfShapeMetadata["conversion_limits"],
  ): SwfShape => ({
    bytes: value,
    metadata: {
      kind: "swf-shape",
      tag_code: code,
      character_id: id,
      normalized_tag_offset: tagOffset,
      normalized_payload_offset: payloadOffset,
      conversion,
      ...(limits ? { conversion_limits: limits } : {}),
      ...(endpoint ? { morph_endpoint: endpoint } : {}),
    },
  });
  if (!id) return [result("malformed")];
  const mark = output.used;
  try {
    const images = convert(new ShapeReader(source, code), work, output);
    return Buffer.isBuffer(images)
      ? [result("svg", images)]
      : [result("svg", images[0], "start"), result("svg", images[1], "end")];
  } catch (error) {
    output.restore(mark);
    if (error instanceof ShapeStop) return [result(error.reason)];
    if (error instanceof BinaryFormatFailure) return [result("malformed")];
    return [result("limited", bytes, undefined, stoppedBy(error, budgets))];
  }
};

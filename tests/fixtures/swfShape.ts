import { swfTag } from "./swfMovie.js";

const bits = (value: number, width: number) =>
  (value & ((1 << width) - 1)).toString(2).padStart(width, "0");

const pack = (data: string) =>
  Buffer.from(
    Array.from({ length: Math.ceil(data.length / 8) }, (_, index) =>
      Number.parseInt(
        data.substring(index * 8, index * 8 + 8).padEnd(8, "0"),
        2,
      ),
    ),
  );

const rect = (top: number, margin: number) =>
  pack(
    bits(11, 5) +
      [-margin, 1000 + margin, top - margin, 600 + margin]
        .map((v) => bits(v, 11))
        .join(""),
  );
const line = (vertical: boolean, delta: number) =>
  "11" + bits(9, 4) + (vertical ? "01" : "00") + bits(delta, 11);
const curve =
  "10" + bits(9, 4) + [500, -100, 500, 100].map((n) => bits(n, 11)).join("");

export const swfShape = (
  code: 2 | 22 | 32 | 83,
  {
    reverse = false,
    open = false,
    stroke = false,
    drawStroke = true,
    strokeTail = false,
    lineStyle = Buffer.of(0, 0),
    linePaint = false,
    curved = false,
    fill = 0,
    paint = Buffer.alloc(0),
    extraFill = Buffer.alloc(0),
    rule = 0,
  } = {},
) => {
  const alpha = code === 2 || code === 22 ? [] : [128];
  const top = curved ? -50 : 0;
  const fillBits = extraFill.length ? 2 : 1;
  const records =
    (stroke ? "001" : "000") +
    (reverse ? "010" : "100") +
    bits(1, fillBits) +
    (stroke ? Number(drawStroke).toString() : "") +
    (curved ? curve : line(false, 1000)) +
    line(true, 600) +
    line(false, -1000) +
    (open ? "" : line(true, -600)) +
    (strokeTail ? "000100" + bits(0, fillBits) + line(false, 300) : "") +
    "000000";
  return swfTag(
    code,
    Buffer.concat([
      Buffer.of(41, 0),
      rect(top, stroke ? 20 : 0),
      ...(code === 83 ? [rect(top, 0), Buffer.of(rule)] : []),
      Buffer.of(extraFill.length ? 2 : 1, fill),
      paint.length ? paint : Buffer.from([20, 100, 180, ...alpha]),
      extraFill,
      stroke
        ? Buffer.from([
            1,
            40,
            0,
            ...(code === 83 ? lineStyle : []),
            ...(linePaint ? [] : [50, 20, 40, ...alpha]),
          ])
        : Buffer.of(0),
      Buffer.of((fillBits << 4) | Number(stroke)),
      pack(records),
    ]),
  );
};

export const lastStyleShape = (
  code: 2 | 22,
  count: number,
  encodedCount: readonly number[],
) => {
  const width = Math.ceil(Math.log2(count + 1));
  const selectLast = bits(count, width);
  const records =
    "001100" +
    selectLast +
    selectLast +
    line(false, 1000) +
    line(true, 600) +
    line(false, -1000) +
    line(true, -600) +
    "000000";
  return swfTag(
    code,
    Buffer.concat([
      Buffer.of(41, 0),
      rect(0, 20),
      Buffer.from(encodedCount),
      Buffer.alloc(4 * (count - 1)),
      Buffer.of(0, 20, 100, 180),
      Buffer.from(encodedCount),
      Buffer.alloc(5 * (count - 1), Buffer.of(40, 0, 0, 0, 0)),
      Buffer.of(40, 0, 50, 20, 40),
      Buffer.of((width << 4) | width),
      pack(records),
    ]),
  );
};

export const gradientShape = (
  code: 2 | 22 | 32 | 83,
  fill: number,
  {
    mode = 2,
    first = 0,
    last = 255,
    focal = 0,
    rotate = false,
    unused = false,
  } = {},
) => {
  const matrix = pack(
    "1" +
      bits(13, 5) +
      bits(2000, 13) +
      bits(1200, 13) +
      (rotate ? "1" + bits(12, 5) + bits(1024, 12) + bits(-1024, 12) : "0") +
      bits(10, 5) +
      bits(500, 10) +
      bits(300, 10),
  );
  const colors = Buffer.from([
    mode,
    first,
    255,
    20,
    0,
    ...(code >= 32 ? [255] : []),
    last,
    0,
    80,
    255,
    ...(code >= 32 ? [128] : []),
  ]);
  const focus = Buffer.alloc(fill === 0x13 ? 2 : 0);
  if (focus.length) focus.writeInt16LE(focal);
  const paint = Buffer.concat([matrix, colors, focus]);
  return swfShape(
    code,
    unused
      ? { extraFill: Buffer.concat([Buffer.of(fill), paint]) }
      : { fill, paint },
  );
};

const box = (w: number, h: number) =>
  line(false, w) + line(true, h) + line(false, -w) + line(true, -h);

export const layeredShape = (
  code: 2 | 22 | 32 | 83,
  {
    gradients = false,
    invalid = false,
    cut = false,
    retain = false,
    strokes = false,
  } = {},
) => {
  const alpha = code >= 32 ? [255] : [];
  const color = (r: number, g: number, b: number) => [r, g, b, ...alpha];
  const paint = (rgb: number[]) =>
    gradients
      ? [16, 0, 2, 0, ...rgb, 255, ...color(255, 255, 255)]
      : [0, ...rgb];
  const change = retain
    ? strokes
      ? "010000"
      : "0110000"
    : strokes
      ? "01110011"
      : "01110010";
  const first = "00110011" + box(1000, 600) + change;
  const stroke = (rgb: number[]) => [8, 0, ...paint(rgb)];
  const second =
    box(500, 600) +
    "000101" +
    bits(11, 5) +
    bits(500, 11) +
    bits(0, 11) +
    bits(invalid ? 3 : 2, 2) +
    box(500, 600) +
    "000000";
  const replacement = Buffer.from([
    2,
    ...paint(color(0, 128, 0)),
    ...paint(color(0, 0, 255)),
    ...(strokes ? [1, 60, 0, ...stroke(color(160, 64, 80)), 0x21] : [0, 0x20]),
  ]);
  return swfTag(
    code,
    Buffer.concat([
      Buffer.of(41, 0),
      rect(0, 20),
      ...(code === 83 ? [rect(0, 0), Buffer.of(0)] : []),
      Buffer.from([
        1,
        ...paint(color(255, 0, 0)),
        1,
        40,
        0,
        ...(strokes
          ? stroke(color(16, 24, 32))
          : [...(code === 83 ? [0, 0] : []), ...color(16, 24, 32)]),
        0x11,
      ]),
      pack(first),
      cut
        ? replacement.subarray(0, 3)
        : Buffer.concat([replacement, pack(second)]),
    ]),
  );
};

export const morphGradient = (
  kind: number,
  {
    count = 2,
    first = 0,
    last = 192,
    endFirst = 64,
    endLast = 255,
    spread = 0,
    interpolation = 0,
  } = {},
) =>
  Buffer.concat([
    Buffer.of(kind, 0),
    pack("00" + bits(6, 5) + bits(12, 6) + bits(-8, 6)),
    Buffer.of(
      (spread << 6) | (interpolation << 4) | count,
      first,
      255,
      0,
      0,
      255,
      endFirst,
      0,
      255,
      0,
      128,
      last,
      0,
      0,
      255,
      255,
      endLast,
      255,
      255,
      255,
      255,
    ),
  ]);

export const morphShape = (
  code: 46 | 84,
  {
    id = 72,
    offsetDelta = 0,
    fewerEdges = false,
    moveFlag = 1,
    fillType = 0,
    paint = Buffer.of(fillType, 20, 100, 180, 255, 200, 50, 60, 128),
    strokePaint = Buffer.alloc(0),
    flags = 1,
    startFill = 1,
    changeFill = false,
    extra = false,
    stroke = true,
  } = {},
) => {
  const move = (x: number, y: number, width = 10) =>
    bits(width, 5) + bits(x, width) + bits(y, width);
  const start =
    bits(stroke ? 13 : 5, 6) +
    move(40, 40) +
    bits(startFill, 2) +
    (stroke ? "1" : "") +
    box(800, 400) +
    (changeFill
      ? bits(5, 6) + move(880, 80, 11) + bits(2, 2) + box(80, 160)
      : "") +
    "000000";
  const end =
    bits(moveFlag, 6) +
    move(160, 80) +
    "10" +
    bits(9, 4) +
    [300, -60, 300, 60].map((n) => bits(n, 11)).join("") +
    line(true, 480) +
    line(false, -600) +
    (fewerEdges ? "" : line(true, -480)) +
    (changeFill ? bits(1, 6) + move(840, 160, 11) + box(80, 240) : "") +
    "000000";
  const content = Buffer.concat([
    Buffer.of(changeFill ? 2 : 1),
    paint,
    ...(changeFill ? [Buffer.of(0, 17, 34, 51, 255, 170, 187, 204, 255)] : []),
    stroke
      ? Buffer.from([
          1,
          40,
          0,
          60,
          0,
          ...(code === 84 ? [strokePaint.length ? 8 : 0, 0] : []),
          ...(strokePaint.length
            ? strokePaint
            : [0, 0, 0, 255, 80, 0, 10, 255]),
        ])
      : Buffer.of(0),
    Buffer.of(stroke ? 0x21 : 0x20),
    pack(start),
  ]);
  const offset = Buffer.alloc(4);
  offset.writeUInt32LE(content.length + offsetDelta);
  return swfTag(
    code,
    Buffer.concat([
      Buffer.of(id, 0),
      rect(0, 0),
      rect(-20, 0),
      ...(code === 84 ? [rect(0, 0), rect(0, 0), Buffer.of(flags)] : []),
      offset,
      content,
      Buffer.of(0),
      pack(end),
      ...(extra ? [Buffer.of(0)] : []),
    ]),
  );
};

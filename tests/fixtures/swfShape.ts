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
    curved = false,
    fill = 0,
    rule = 0,
  } = {},
) => {
  const alpha = code === 2 || code === 22 ? [] : [128];
  const top = curved ? -50 : 0;
  const records =
    (stroke ? "001" : "000") +
    (reverse ? "010" : "100") +
    (stroke ? "11" : "1") +
    (curved ? curve : line(false, 1000)) +
    line(true, 600) +
    line(false, -1000) +
    (open ? "" : line(true, -600)) +
    "000000";
  return swfTag(
    code,
    Buffer.concat([
      Buffer.of(41, 0),
      rect(top, stroke ? 20 : 0),
      ...(code === 83 ? [rect(top, 0), Buffer.of(rule)] : []),
      Buffer.from([1, fill, 20, 100, 180, ...alpha]),
      stroke
        ? Buffer.from([
            1,
            40,
            0,
            ...(code === 83 ? [0, 0] : []),
            50,
            20,
            40,
            ...alpha,
          ])
        : Buffer.of(0),
      Buffer.of(stroke ? 0x11 : 0x10),
      pack(records),
    ]),
  );
};

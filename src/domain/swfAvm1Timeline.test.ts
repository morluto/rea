import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const record = (code: number, ...bytes: number[]) => [
  code,
  bytes.length,
  0,
  ...bytes,
];
const label = (name: string) => record(0x8c, ...Buffer.from(name), 0);
const push = (name: string) => record(0x96, 0, ...Buffer.from(name), 0);
const frame = [...push("frame"), 0x1c];
const infer = (code: readonly number[], version = 7, budget = 2048) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(budget));

it("converts fixed frame indexes to one-based destinations and keeps Play separate", () => {
  expect(
    infer([...record(0x81, 0, 0), 0x06, ...record(0x81, 1, 1)], 3),
  ).toEqual({
    status: "inferred",
    source: "gotoAndStop(1);\nplay();\ngotoAndStop(258);",
  });
});
it("quotes label destinations and keeps constant pools across navigation", () => {
  expect(
    infer(
      [
        ...record(0x88, 1, 0, 97, 0),
        ...label('menu "α"'),
        ...record(0x96, 8, 0),
        0x26,
      ],
      6,
    ),
  ).toEqual({
    status: "inferred",
    source: 'gotoAndStop("menu \\"α\\"");\ntrace("a");',
  });
});
it("uses the stack destination and play bit without incrementing the frame", () => {
  expect(
    infer([
      ...frame,
      ...record(0x9f, 1),
      ...record(0x96, 7, 6, 0, 0, 0),
      ...record(0x9f, 0),
      ...push("intro"),
      ...record(0x9f, 3, 0, 0),
    ]),
  ).toEqual({
    status: "inferred",
    source: 'gotoAndPlay(frame);\ngotoAndStop(6);\ngotoAndPlay("intro");',
  });
});
it.each([
  record(0x81, 1),
  record(0x81, 1, 0, 0),
  record(0x8c, 97),
  record(0x8c, 97, 0, 98),
  record(0x8c, 255, 0),
  record(0x9f),
  record(0x9f, 1, 0),
  record(0x9f, 2, 1),
  record(0x9f, 4),
  record(0x9f, 1),
])("rejects a malformed timeline action %#", (...code) => {
  expect(infer(code)).toEqual({ status: "malformed", offset: 0 });
});
it.each([
  [record(0x81, 0, 0), 2],
  [label("intro"), 2],
  [label("α"), 5],
  [label("12"), 7],
  [label("clip:menu"), 7],
  [[...frame, ...record(0x9f, 1)], 3],
  [[...frame, ...record(0x9f, 2, 1, 0)], 7],
  [[...frame, ...frame, ...record(0x9f, 0)], 7],
  [[...push("gotoAndPlay"), 0x1c, 0x26], 7],
  [[...push("gotoAndStop"), 0x1c, 0x26], 7],
] as const)(
  "declines ambiguous or unavailable destinations %#",
  (code, version) => {
    expect(infer(code, version)).toMatchObject({ status: "unsupported" });
  },
);
it("charges label text as well as the generated statement", () => {
  const code = label("menu");
  expect(infer(code, 7, code.length + 7)).toEqual({
    status: "limited",
    offset: 0,
  });
});

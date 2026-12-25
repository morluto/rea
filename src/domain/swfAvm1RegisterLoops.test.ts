import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...data: number[]) => [0x96, data.length, 0, ...data];
const number = (n: number) => push(7, n, 0, 0, 0);
const slot = (n: number) => push(4, n);
const store = (n: number) => [0x87, 1, 0, n, 0x17];
const jump = (distance: number, code = 0x99) => [
  code,
  2,
  0,
  distance & 255,
  (distance >> 8) & 255,
];
const init = [...number(0), ...store(2)];
const update = [...slot(2), 0x50, ...store(2)];
const condition = [...push(4, 2, 4, 1), 0x48, 0x12];
const loop = (body: number[], step = update, test = condition, adjust = 0) => [
  ...jump(step.length),
  ...step,
  ...test,
  ...jump(body.length + 5, 0x9d),
  ...body,
  ...jump(-(step.length + test.length + body.length + 10) + adjust),
];
const infer = (code: number[], budget = 8192) => {
  const body = [...code, ...slot(2), 0x3e];
  const header = [
    102,
    0,
    1,
    0,
    5,
    0,
    0,
    1,
    110,
    0,
    body.length & 255,
    body.length >> 8,
  ];
  return inferAvm1(
    Buffer.from([0x8e, header.length, 0, ...header, ...body, 0]),
    7,
    new Budget(budget),
  );
};

it("skips the counter step before the first test and runs it on each back edge", () => {
  expect(infer([...init, ...loop([...slot(2), 0x26])])).toEqual({
    status: "inferred",
    source: [
      "var f = function(n) {",
      "  var register2 = 0;",
      "  for (; (register2 < n); register2++) {",
      "    trace(register2);",
      "  }",
      "  return register2;",
      "};",
    ].join("\n"),
  });
});
it.each([
  [[...slot(2), 0x51, ...store(2)], "register2--"],
  [
    [...push(4, 2, 7, 2, 0, 0, 0), 0x47, ...store(2)],
    "register2 = (register2 + 2)",
  ],
] as const)(
  "keeps the update expression in an empty loop %#",
  (step, expected) => {
    expect(infer([...init, ...loop([], [...step])])).toMatchObject({
      source: expect.stringContaining(
        "for (; (register2 < n); " + expected + ") {}",
      ),
    });
  },
);
it("declines a shifted back edge, a different store and side effects in the test", () => {
  for (const body of [
    loop([6], update, condition, 1),
    loop([6], [...slot(2), 0x50, ...store(1)]),
    loop([6], [...update, 6]),
    loop([6], update, [6, ...condition]),
    loop([6], update, [...number(1), ...store(2), ...condition]),
    [...jump(update.length), ...update],
    [
      ...jump(update.length),
      ...update,
      ...condition,
      ...jump(-condition.length - 5, 0x9d),
    ],
  ])
    expect(infer([...init, ...body])).toMatchObject({ status: "unsupported" });
});
it("assigns the new value when a member receives the same register step", () => {
  const field = push(0, 120, 0);
  const code = [
    ...number(1),
    ...store(2),
    ...field,
    0x1c,
    ...field,
    ...slot(2),
    0x50,
    0x87,
    1,
    0,
    2,
    0x4f,
    0,
  ];
  expect(inferAvm1(Buffer.from(code), 7, new Budget(8192))).toEqual({
    status: "inferred",
    source: 'var register2 = 1;\n(x)["x"] = (++register2);',
  });
});
it("declines an inline step that writes the register name on the timeline", () => {
  const code = [
    ...init,
    ...push(0, ...Buffer.from("this"), 0),
    0x1c,
    ...push(0, ...Buffer.from("register2"), 0),
    ...slot(2),
    0x50,
    0x87,
    1,
    0,
    2,
    0x4f,
    0,
  ];
  expect(inferAvm1(Buffer.from(code), 7, new Budget(8192))).toMatchObject({
    status: "unsupported",
  });
});
it("charges the step and test to the enclosing listing", () => {
  const code = [...init, ...loop([6])];
  expect(infer(code, code.length + 60)).toMatchObject({ status: "limited" });
});

const guard = [...slot(1), 0x12, ...jump(5, 0x9d)];
const toUpdate = -(update.length + condition.length + guard.length + 10);
it.each([
  [toUpdate, "continue;"],
  [6, "break;"],
] as const)(
  "keeps a guarded transfer to %i in the counter loop",
  (distance, word) => {
    const body = [...guard, ...jump(distance), 6];
    expect(infer([...init, ...loop(body)])).toMatchObject({
      source: expect.stringContaining(
        `if (n) {\n      ${word}\n    }\n    play();`,
      ),
    });
  },
);
it("does not round a nearby instruction to a break or continue target", () => {
  for (const delta of [toUpdate + 1, 7]) {
    expect(
      infer([...init, ...loop([...guard, ...jump(delta), 6]), 7]),
    ).toMatchObject({ status: "unsupported" });
  }
  expect(
    infer([...init, ...loop([...guard, ...jump(20), 6]), 7]),
  ).toMatchObject({ status: "malformed" });
});
const inner = [
  ...number(0),
  ...store(3),
  ...loop(
    [6],
    [...slot(3), 0x50, ...store(3)],
    [...push(4, 3, 4, 2), 0x48, 0x12],
  ),
];
it("keeps a nested counter initialization inside the outer loop", () => {
  const result = infer([...init, ...loop(inner)]);
  expect(result).toMatchObject({ status: "inferred" });
  if (result.status === "inferred") {
    expect(result.source.match(/for \(;/gu)).toHaveLength(2);
    expect(result.source).toContain(
      "    var register3 = 0;\n    for (; (register3 < register2)",
    );
  }
});
it.each([true, false])(
  "declares a reused counter inside each loop body with outer reset %s",
  (reset) => {
    const result = infer([
      ...init,
      ...loop(inner),
      ...(reset ? init : []),
      ...loop(inner),
    ]);
    expect(result).toMatchObject({ status: "inferred" });
    if (result.status === "inferred") {
      expect(result.source.match(/var register3 = 0;/gu)).toHaveLength(2);
      expect(result.source.match(/var register2 = 0;/gu)).toHaveLength(1);
      expect(result.source.match(/for \(;/gu)).toHaveLength(4);
    }
  },
);

it("reads a fresh store after a loop that may not have run", () => {
  expect(
    infer([
      ...init,
      ...loop(inner),
      ...number(4),
      ...store(3),
      ...slot(3),
      0x26,
    ]),
  ).toMatchObject({
    source: expect.stringContaining(
      "  var register3 = 4;\n  trace(register3);",
    ),
  });
});

it("keeps the generated counter name unavailable for ordinary lookups", () => {
  const lookup = [...push(0, ...Buffer.from("register3"), 0), 0x1c, 0x26];
  for (const code of [
    [...init, ...loop(inner), ...lookup],
    [...lookup, ...init, ...loop(inner)],
    [...init, ...loop(inner), ...loop([...slot(3), 0x26, ...inner])],
  ])
    expect(infer(code)).toMatchObject({ status: "unsupported" });
});

it("leaves a counter unbound if the outer loop can skip it", () => {
  expect(infer([...init, ...loop(inner), ...slot(3), 0x26])).toMatchObject({
    status: "unsupported",
  });
});

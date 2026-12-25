import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...data: number[]) => [0x96, data.length, 0, ...data];
const slot = (n: number) => push(4, n);
const jump = (delta: number, code = 0x99) => [
  code,
  2,
  0,
  delta & 255,
  (delta >> 8) & 255,
];

const test = [0x87, 1, 0, 0, ...push(2), 0x49];
const declare = (key: string) => [
  ...push(0, ...Buffer.from(key), 0, 4, 0),
  0x3c,
];
const key = declare("k");
const trace = (name: string) => [
  ...push(0, ...Buffer.from(name), 0),
  0x1c,
  0x26,
];

const enumerate = (
  body: number[],
  assign = key,
  shift = 0,
  cleanup: number[] = [],
) => {
  const size = assign.length + body.length + 5;
  return [
    ...slot(1),
    0x55,
    ...test,
    ...jump(size + cleanup.length, 0x9d),
    ...assign,
    ...body,
    ...jump(-(test.length + 5 + size) + shift),
    ...cleanup,
  ];
};

const infer = (body: number[], version = 7, budget = 8192) => {
  const header = [
    102,
    0,
    1,
    0,
    5,
    0,
    0,
    1,
    118,
    0,
    body.length & 255,
    body.length >> 8,
  ];
  return inferAvm1(
    Buffer.from([0x8e, header.length, 0, ...header, ...body, 0]),
    version,
    new Budget(budget),
  );
};

it.each([6, 7, 8])(
  "recovers a local key and the statement after enumeration in SWF %i",
  (version) => {
    expect(infer([...enumerate(trace("k")), 7], version)).toEqual({
      status: "inferred",
      source: [
        "var f = function(v) {",
        "  for (var k in v) {",
        "    trace(k);",
        "  }",
        "  stop();",
        "};",
      ].join("\n"),
    });
  },
);

it("takes the name from the active constant pool", () => {
  const pool = [0x88, 4, 0, 1, 0, 107, 0];
  expect(
    infer([...pool, ...enumerate([], [...push(8, 0, 4, 0), 0x3c])]),
  ).toMatchObject({
    source: expect.stringContaining("for (var k in v) {}"),
  });
});

it("keeps an inner enumeration and its key inside the outer loop", () => {
  expect(infer(enumerate(enumerate(trace("j"), declare("j"))))).toMatchObject({
    source: expect.stringContaining(
      "for (var k in v) {\n    for (var j in v) {\n      trace(j);\n    }\n  }",
    ),
  });
});

it("recognizes a continue only at the next key test", () => {
  const check = [...push(5, 1), 0x12, ...jump(5, 0x9d)];
  const next = -(test.length + 5 + key.length + check.length + 5);
  const body = (shift: number) => [
    ...check,
    ...jump(next + shift),
    ...trace("k"),
  ];
  expect(infer(enumerate(body(0)))).toMatchObject({
    source: expect.stringContaining(
      "if (true) {\n      continue;\n    }\n    trace(k);",
    ),
  });
  expect(infer(enumerate(body(1))).status).toBe("unsupported");
});

const drain = [...push(2), 0x49, 0x12, ...jump(-11, 0x9d)];
it("breaks to a null-terminated key cleanup without consuming the following statement", () => {
  const after = trace("k");
  const check = [...push(5, 1), 0x12, ...jump(5, 0x9d)];
  const body = [...check, ...jump(after.length + 5), ...after];
  expect(infer([...enumerate(body, key, 0, drain), 7])).toMatchObject({
    source: expect.stringContaining(
      "for (var k in v) {\n    if (true) {\n      break;\n    }\n    trace(k);\n  }\n  stop();",
    ),
  });
});

it("allows a direct break at the end of an inner enumeration", () => {
  const inner = enumerate([...trace("j"), ...jump(5)], declare("j"), 0, drain);
  expect(infer(enumerate([...inner, ...trace("k")]))).toMatchObject({
    source: expect.stringContaining(
      "for (var j in v) {\n      trace(j);\n      break;\n    }\n    trace(k);",
    ),
  });
});

it("declines a break that misses the cleanup or leaves keys behind", () => {
  const wrong = [...drain];
  wrong[wrong.length - 2] = 0xf6;
  for (const bytes of [
    enumerate(jump(5)),
    enumerate(jump(5), key, 0, wrong),
    enumerate(jump(6), key, 0, drain),
    enumerate(jump(5 + drain.length), key, 0, drain),
    enumerate(jump(5), key, 1, drain),
  ])
    expect(infer(bytes).status).toBe("unsupported");
});

it("declines shifted targets, mismatched bindings and a live temporary", () => {
  const changed = enumerate([]);
  changed[slot(1).length + 4] = 2;
  for (const bytes of [
    changed,
    enumerate([], key, 1),
    enumerate([], [...push(0, 107, 0, 4, 1), 0x3c]),
    enumerate([], [...push(0, 107, 0, 4, 0), 0x1d]),
    enumerate([], declare("v")),
    enumerate([], declare("this")),
    [...slot(1), ...enumerate([])],
    [...slot(1), 0x87, 1, 0, 0, 0x17, ...enumerate([])],
    [...enumerate([]), ...slot(0), 0x26],
    enumerate([...slot(0), 0x26]),
  ])
    expect(infer(bytes).status).toBe("unsupported");
  expect(infer(enumerate([]), 5).status).toBe("unsupported");
});

it("checks the pool index and keeps a partial key test unsupported", () => {
  expect(infer(enumerate([], [...push(8, 0, 4, 0), 0x3c])).status).toBe(
    "malformed",
  );
  expect(infer([...slot(1), 0x55, ...test]).status).toBe("unsupported");
  expect(infer(enumerate([], [...push(0, 107, 0, 2, 4, 0), 0x3c])).status).toBe(
    "unsupported",
  );
});

it("keeps the source and nesting limits on enumerations", () => {
  expect(infer(enumerate(trace("k")), 7, 90).status).toBe("limited");
  let nested: number[] = [];
  for (let i = 0; i < 33; i++) nested = enumerate(nested);
  expect(infer(nested).status).toBe("limited");
});

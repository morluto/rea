import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";

const branch = (op: number, delta: number) => [
  op,
  delta & 255,
  (delta >> 8) & 255,
  (delta >> 16) & 255,
];
const trace = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
const loop = (
  body: readonly number[],
  test: readonly number[],
  op: number,
  extra = 0,
) => [
  ...branch(0x10, body.length + 1),
  0x09,
  ...body,
  ...test,
  ...branch(op, -(body.length + test.length + 5) + extra),
];
const infer = (code: number[], maxStack = 2, budget = new Budget(4096)) => {
  const abc = inspectAbc(
    traceAbc([...code, 0x47], {
      locals: 2,
      maxStack,
      signature: [1, 0, 0, 0, 0],
    }),
    budget,
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

it.each([
  [[0xd1], 0x11, "arg1"],
  [[0xd1], 0x12, "!(arg1)"],
  [[0xd1, 0x24, 5], 0x15, "(arg1 < 5)"],
  [[0xd1, 0x24, 5], 0x18, "(arg1 >= 5)"],
  [[0xd1, 0x28], 0x0f, "!((arg1 >= NaN))"],
  [[0xd1, 0x26], 0x1a, "(arg1 !== true)"],
  [[0xd1, 0x46, 1, 0], 0x11, "(arg1).trace()"],
] as const)(
  "inverts the jump layout without reversing the condition in case %#",
  (test, op, condition) => {
    expect(infer(loop(trace, test, op))).toEqual({
      status: "inferred",
      source: `while (${condition}) {\n  trace("hello");\n}`,
    });
  },
);
it.each([
  [[0xc2, 1, 0xd1, 0x24, 5], 0x15, "((arg1 = int(int(arg1) + 1)) < 5)"],
  [[0xc3, 1, 0x62, 1, 0x28], 0x0f, "!(((arg1 = int(int(arg1) - 1)) >= NaN))"],
] as const)(
  "evaluates a leading update on each visit to the loop test %#",
  (test, op, condition) => {
    expect(infer(loop(trace, test, op))).toEqual({
      status: "inferred",
      source: `while (${condition}) {\n  trace("hello");\n}`,
    });
  },
);

it.each([
  [0xf0, 23],
  [0xf1, 1, 0xef, 1, 2, 0, 23, 0xf0, 0x80, 1],
])("keeps the update after leading loop test positions %#", (...positions) => {
  const test = [0xc2, 1, 0xd1, 0x24, 5];
  const body = guarded(branch(0x10, 0));
  const plain = infer(loop(body, test, 0x15));
  expect(plain).toMatchObject({ status: "inferred" });
  expect(infer(loop(body, [...positions, ...test], 0x15))).toEqual(plain);
});

it("keeps debug records from hiding a real instruction or invalid file", () => {
  const test = [0xc2, 1, 0xd1];
  expect(infer(loop(trace, [0x02, 0xf0, 1, ...test], 0x11))).toMatchObject({
    status: "unsupported",
  });
  expect(infer(loop(trace, [0xf1, 99, ...test], 0x11))).toMatchObject({
    status: "malformed",
  });
});

it.each([
  [0xc2, 1, 0xd0],
  [0xc2, 1, 0x62, 0],
  [0xc3, 1, 0x24, 7],
  [0xc2, 1, 0x02, 0xd1],
])(
  "requires the updated register to be reloaded immediately in test %#",
  (...test) => {
    expect(infer(loop(trace, test, 0x11))).toMatchObject({
      status: "unsupported",
    });
  },
);

it("does not move statements across either loop boundary", () => {
  const first = loop(trace, [0xd1], 0x11);
  const second = loop([], [0xd1], 0x12);
  expect(infer([...trace, ...first, ...second, ...trace])).toEqual({
    status: "inferred",
    source: [
      'trace("hello");',
      "while (arg1) {",
      '  trace("hello");',
      "}",
      "while (!(arg1)) {}",
      'trace("hello");',
    ].join("\n"),
  });
});
it.each([
  [loop(trace, [0xd1], 0x11, 1), "unsupported"],
  [loop(trace, [0xd1], 0x11, -1), "unsupported"],
  [loop(trace, [0xd1], 0x11, -5), "malformed"],
  [loop(trace, [0xd1], 0x10), "unsupported"],
  [loop([0x47], [0xd1], 0x11), "unsupported"],
  [loop([0xd0, 0x30], [0xd1], 0x11), "unsupported"],
  [loop([0x09], [0xd1], 0x11), "unsupported"],
  [loop([0xd1], [0xd1], 0x11), "unsupported"],
  [loop(trace, [...trace, 0xd1], 0x11), "unsupported"],
  [loop(trace, [0xd1, 0xd1], 0x11), "unsupported"],
  [loop(trace, [], 0x11), "malformed"],
  [loop(trace, [0xd1], 0x15), "malformed"],
  [[0xd1, ...loop(trace, [0xd1], 0x11)], "unsupported"],
  [[...branch(0x10, 2), 0x09, 0x24, 3, 0x48], "malformed"],
  [[...branch(0x10, 1), 0x09, 0x47], "unsupported"],
  [[...branch(0x10, 2), 0x02, 0x02, 0x26, ...branch(0x11, -7)], "unsupported"],
  [loop(loop(trace, [0xd1], 0x11, -5), [0xd1], 0x11), "unsupported"],
] as const)("rejects an unbalanced or unstructured loop %#", (code, status) => {
  expect(infer([...code])).toMatchObject({ status });
});

it("keeps a Haxe counter initialized before the jump and returned after the test", () => {
  const abc = inspectAbc(
    traceAbc(
      [
        0x24, 0, 0x73, 0xd6, 0x10, 3, 0, 0, 0x09, 0xc2, 2, 0xd2, 0xd1, 0x15,
        0xf7, 0xff, 0xff, 0xd2, 0x48,
      ],
      { signature: [1, 0, 0, 0, 0], locals: 3 },
    ),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods[0]!.reconstruction).toEqual({
    status: "inferred",
    source: [
      "var local2 = int(0);",
      "while ((local2 < arg1)) {",
      "  local2 = int(int(local2) + 1);",
      "}",
      "return local2;",
    ].join("\n"),
  });
});

const guarded = (body: number[]) => [
  0xd1,
  ...branch(0x12, body.length),
  ...body,
];
const twoArms = (first: number[], second: number[]) => [
  0xd1,
  ...branch(0x12, first.length + 4),
  ...first,
  ...branch(0x10, second.length),
  ...second,
];
it("closes both nested conditions on the loop test boundary", () => {
  expect(infer(loop(guarded(guarded(trace)), [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    if (arg1) {",
      '      trace("hello");',
      "    }",
      "  }",
      "}",
    ].join("\n"),
  });
});
it.each([
  [[0x47], "return;"],
  [[0xd1, 0x48], "return arg1;"],
  [[0x2c, 2, 3], 'throw "hello";'],
] as const)(
  "keeps a guarded exit inside the loop body %#",
  (exit, statement) => {
    const body = [...guarded([...exit]), ...trace];
    expect(infer(loop(body, [0xd1], 0x11))).toEqual({
      status: "inferred",
      source: [
        "while (arg1) {",
        "  if (arg1) {",
        "    " + statement,
        "  }",
        '  trace("hello");',
        "}",
      ].join("\n"),
    });
  },
);

it.each([
  [[0x47], "return;"],
  [[0x26, 0x48], "return true;"],
  [[0x2c, 2, 3], 'throw "hello";'],
] as const)(
  "keeps the remaining loop body after an unreachable jump from exit %#",
  (exit, statement) => {
    const body = twoArms([...exit], trace);
    expect(infer(loop(body, [0xd1], 0x11))).toEqual({
      status: "inferred",
      source: [
        "while (arg1) {",
        "  if (arg1) {",
        "    " + statement,
        "  }",
        '  trace("hello");',
        "}",
      ].join("\n"),
    });
  },
);
it("returns early or chooses the next branch before testing again", () => {
  const update = twoArms([0xc2, 1], [0xc3, 1]);
  const body = twoArms([0x26, 0x48], update);
  const tree = [...loop(body, [0xd1], 0x11), 0x27, 0x48];
  expect(infer(tree)).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    return true;",
      "  }",
      "  if (arg1) {",
      "    arg1 = int(int(arg1) + 1);",
      "    continue;",
      "  }",
      "  arg1 = int(int(arg1) - 1);",
      "}",
      "return false;",
    ].join("\n"),
  });
});
it.each([
  [-1, "unsupported"],
  [1, "unsupported"],
  [5, "unsupported"],
  [-100, "malformed"],
  [100, "malformed"],
] as const)(
  "checks an unreachable jump displaced from the loop test by %i",
  (delta, status) => {
    const body = [
      ...guarded([0x26, 0x48, ...branch(0x10, trace.length + delta)]),
      ...trace,
    ];
    expect(infer(loop(body, [0xd1], 0x11))).toMatchObject({ status });
  },
);
it("declines an unreachable operation other than an unconditional jump", () => {
  const body = [...guarded([0x47, ...branch(0x11, trace.length)]), ...trace];
  expect(infer(loop(body, [0xd1], 0x11))).toMatchObject({
    status: "unsupported",
  });
});

it("finishes a guarded return at the loop test and resumes after the loop", () => {
  const code = loop(guarded([0x27, 0x48]), [0xd1], 0x11);
  expect(infer([...code, 0x26, 0x48])).toEqual({
    status: "inferred",
    source:
      "while (arg1) {\n  if (arg1) {\n    return false;\n  }\n}\nreturn true;",
  });
});

it("rejects a return in the test or without an inner guard", () => {
  expect(infer(loop(trace, [...guarded([0x47]), 0xd1], 0x11))).toMatchObject({
    status: "unsupported",
  });
  expect(infer(guarded(loop([0x47], [0xd1], 0x11)))).toMatchObject({
    status: "unsupported",
  });
});

it("keeps both sides of an if and the update inside the loop", () => {
  const body = [...twoArms(trace, [0xc2, 1]), 0xc3, 1];
  expect(infer(loop(body, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      '    trace("hello");',
      "  } else {",
      "    arg1 = int(int(arg1) + 1);",
      "  }",
      "  arg1 = int(int(arg1) - 1);",
      "}",
    ].join("\n"),
  });
});
it("consumes a conditional value before testing the loop", () => {
  const body = [...twoArms([0x24, 3], [0x24, 7]), 0xd5];
  expect(infer(loop(body, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: "while (arg1) {\n  arg1 = (arg1 ? 3 : 7);\n}",
  });
});
it.each([
  [[0xd1, ...branch(0x12, 3), 0xc3, 1], "unsupported"],
  [[0xd1, ...branch(0x12, 1), 0xc3, 1], "malformed"],
  [[0xd1, ...branch(0x12, -6)], "unsupported"],
  [
    [0xd1, ...branch(0x12, 6), 0xc2, 1, ...branch(0x10, 3), 0xc3, 1],
    "unsupported",
  ],
  [guarded([0x47, 0x02]), "unsupported"],
  [guarded([0xd1]), "unsupported"],
  [twoArms([0x24, 3], [0x24, 7]), "unsupported"],
  [guarded(loop(trace, [0xd1], 0x11, 1)), "unsupported"],
] as const)(
  "declines an unbalanced arm or a jump across a loop boundary %#",
  (body, status) => {
    expect(infer(loop(body, [0xd1], 0x11))).toMatchObject({ status });
  },
);
const inferNested = (body: number[]) =>
  inferAvm2(
    Buffer.from([...loop(body, [0xd1], 0x11), 0x47]),
    {
      integers: [0],
      unsigned: [0],
      doubles: [NaN],
      strings: [""],
      names: [null],
      qualifiedNames: new Set<number>(),
    },
    new Budget(100000),
    { locals: 2, maxStack: 1, scopeLimit: 0, parameterNames: ["n"] },
  );
it("enforces the same arm limit inside a rotated loop", () => {
  let body = [0xc2, 1];
  for (let i = 0; i < 32; i++) body = guarded(body);
  expect(inferNested(body)).toMatchObject({ status: "inferred" });
  expect(inferNested(guarded(body))).toMatchObject({ status: "limited" });
});

it("closes an inner loop exactly at the outer test", () => {
  const inner = loop(trace, [0xd1, 0x24, 3], 0x15);
  expect(infer(loop(inner, [0xd1], 0x12))).toEqual({
    status: "inferred",
    source: [
      "while (!(arg1)) {",
      "  while ((arg1 < 3)) {",
      '    trace("hello");',
      "  }",
      "}",
    ].join("\n"),
  });
});
it("keeps a nested loop inside its guard and continues the enclosing body", () => {
  const nested = guarded(loop([0xc2, 1], [0xd1], 0x11));
  expect(infer(loop([...nested, ...trace], [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    while (arg1) {",
      "      arg1 = int(int(arg1) + 1);",
      "    }",
      "  }",
      '  trace("hello");',
      "}",
    ].join("\n"),
  });
});

it("rejects an inner loop whose test consumes the enclosing test", () => {
  const broken = loop(trace, [0xd1], 0x11).slice(0, -4);
  expect(infer(loop(broken, [0xd1], 0x11))).toMatchObject({
    status: "unsupported",
  });
});

it("bounds nested loop depth independently of conditional arms", () => {
  let code: number[] = [];
  for (let depth = 1; depth < 32; depth++) code = loop(code, [0xd1], 0x11);
  expect(inferNested(code)).toMatchObject({ status: "inferred" });
  expect(inferNested(loop(code, [0xd1], 0x11))).toMatchObject({
    status: "limited",
  });
});

const countDown = loop([0xc3, 1], [0xd1, 0x24, 0], 0x17);

it("keeps a loop and its neighbors in the right conditional arm", () => {
  expect(
    infer([...guarded([...trace, ...countDown, ...trace]), ...trace]),
  ).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      '  trace("hello");',
      "  while ((arg1 > 0)) {",
      "    arg1 = int(int(arg1) - 1);",
      "  }",
      '  trace("hello");',
      "}",
      'trace("hello");',
    ].join("\n"),
  });
});

it("finishes separate loops before the join and at the end of the else arm", () => {
  const countUp = loop([0xc2, 1], [0xd1, 0x24, 0], 0x15);
  expect(infer(twoArms(countDown, countUp))).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  while ((arg1 > 0)) {",
      "    arg1 = int(int(arg1) - 1);",
      "  }",
      "} else {",
      "  while ((arg1 < 0)) {",
      "    arg1 = int(int(arg1) + 1);",
      "  }",
      "}",
    ].join("\n"),
  });
});

it("distinguishes arms inside a loop from the ones that contain it", () => {
  expect(infer(guarded(guarded(loop(guarded(trace), [0xd1], 0x11))))).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  if (arg1) {",
      "    while (arg1) {",
      "      if (arg1) {",
      '        trace("hello");',
      "      }",
      "    }",
      "  }",
      "}",
    ].join("\n"),
  });
});

it.each([
  [6, "unsupported"],
  [7, "unsupported"],
  [8, "unsupported"],
  [10, "unsupported"],
  [11, "malformed"],
] as const)("rejects an arm ending %i bytes into a loop", (length, status) => {
  expect(infer([0xd1, ...branch(0x12, length), ...countDown])).toMatchObject({
    status,
  });
});

const lazy = (
  initial: number,
  condition: number[],
  op: number,
  right: number[],
) => [initial, ...condition, ...branch(op, right.length + 1), 0x29, ...right];
const check = [0xd1, 0x46, 1, 0, 0x76];
const and = lazy(0x27, [0xd1, 0x24, 0], 0x0e, check);

it("checks both sides in order on each pass through a short-circuit loop", () => {
  const code = loop([0xc3, 1], and, 0x11);
  const budget = new Budget(4096);
  expect(infer(code, 3, budget)).toEqual({
    status: "inferred",
    source:
      "while (((arg1 > 0) ? Boolean((arg1).trace()) : false)) {\n  arg1 = int(int(arg1) - 1);\n}",
  });
  expect(infer(code)).toMatchObject({ status: "malformed" });
  expect(infer(code, 3, new Budget(budget.used - 1))).toMatchObject({
    status: "limited",
  });
});

it("retains nested defaults under a containing guard", () => {
  const test = lazy(0x26, and, 0x11, [0xd1]);
  expect(infer(guarded(loop([], test, 0x11)), 4)).toEqual({
    status: "inferred",
    source:
      "if (arg1) {\n  while ((!(((arg1 > 0) ? Boolean((arg1).trace()) : false)) ? arg1 : true)) {}\n}",
  });
});

it("finishes the choice before the back edge in either enclosing arm", () => {
  const test = lazy(0x26, [0xd1], 0x11, [0x27]);
  const inner = loop([], test, 0x11);
  expect(infer(twoArms(inner, inner))).toEqual({
    status: "inferred",
    source:
      "if (arg1) {\n  while ((!(arg1) ? false : true)) {}\n} else {\n  while ((!(arg1) ? false : true)) {}\n}",
  });
});

it("keeps a two-way choice in the test and another in the body", () => {
  const test = twoArms([0x26], [0x27]);
  const body = [...twoArms([0x24, 1], [0x24, 2]), 0xd5];
  expect(infer(loop(body, test, 0x12))).toEqual({
    status: "inferred",
    source: "while (!((arg1 ? true : false))) {\n  arg1 = (arg1 ? 1 : 2);\n}",
  });
});

it.each([
  [0x27, 0xd1, ...branch(0x12, 3), 0x29, 0xd1],
  [0x27, 0xd1, ...branch(0x12, 6), 0x29, 0xd1],
  [0xd1, ...branch(0x12, 2), 0xc3, 1, 0xd1, 0x26],
  [0xd1, ...branch(0x12, 1), 0x26],
  [0xd1, ...branch(0x10, 1), 0x26],
  [...twoArms([0x26], [0x27]), 0xd1],
  [...twoArms([0x26], [0xc3, 1]), 0xd1],
  [0xd1, ...branch(0x12, -5), 0xd1],
])(
  "does not close a loop with an unfinished or effectful test %#",
  (...test) => {
    expect(infer(loop([], test, 0x11))).toMatchObject({
      status: "unsupported",
    });
  },
);
it("rejects a condition arm that ends inside an operand", () => {
  const test = [0x27, 0xd1, ...branch(0x12, 2), 0x29, 0x24, 1];
  expect(infer(loop([], test, 0x11))).toEqual({
    status: "malformed",
    offset: 13,
  });
});

it.each([
  [0, "continue"],
  [5, "break"],
] as const)("follows an exact %s target for a guarded %s", (delta, keyword) => {
  const body = [...guarded(branch(0x10, trace.length + delta)), ...trace];
  expect(infer(loop(body, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    " + keyword + ";",
      "  }",
      '  trace("hello");',
      "}",
    ].join("\n"),
  });
});

const sparseExit = (delta: number, skip = branch(0x10, trace.length)) => {
  const exit = branch(0x10, 4 + 2 * trace.length + delta);
  const second = [
    0xd1,
    ...branch(0x12, exit.length + skip.length),
    ...exit,
    ...skip,
    ...trace,
  ];
  return loop([...twoArms(trace, second), ...trace], [0xd1], 0x11);
};

it.each([
  [0, "continue"],
  [5, "break"],
] as const)(
  "keeps a loop exit at test offset %i before a shared jump as %s",
  (delta, keyword) => {
    expect(infer(sparseExit(delta))).toEqual({
      status: "inferred",
      source: [
        "while (arg1) {",
        "  if (arg1) {",
        '    trace("hello");',
        "  } else {",
        "    if (arg1) {",
        "      " + keyword + ";",
        "    } else {",
        '      trace("hello");',
        "    }",
        "  }",
        '  trace("hello");',
        "}",
      ].join("\n"),
    });
  },
);

it("keeps the last sparse comparison when it ends in a jump to the next instruction", () => {
  const last = guarded([...trace, ...branch(0x10, 0)]);
  const body = [...twoArms(trace, last), ...trace];
  expect(infer(loop(body, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      '    trace("hello");',
      "  } else {",
      "    if (arg1) {",
      '      trace("hello");',
      "    }",
      "  }",
      '  trace("hello");',
      "}",
    ].join("\n"),
  });
});

it("requires the second jump to reach the same join as the preceding arm", () => {
  for (const skip of [
    branch(0x10, trace.length - 1),
    branch(0x10, trace.length + 1),
    branch(0x12, trace.length),
  ]) {
    expect(infer(sparseExit(0, skip))).toMatchObject({ status: "unsupported" });
  }
  expect(infer(sparseExit(2))).toMatchObject({ status: "unsupported" });
});

it.each([
  [[0xd1], 0x11, "arg1"],
  [[0xd1], 0x12, "!(arg1)"],
  [[0xd1, 0x24, 20], 0x17, "(arg1 > 20)"],
  [[0xd1, 0x28], 0x0e, "!((arg1 > NaN))"],
] as const)(
  "follows a conditional jump directly to the loop exit %#",
  (values, op, condition) => {
    const body = [...values, ...branch(op, trace.length + 5), ...trace];
    expect(infer(loop(body, [0xd1], 0x11))).toEqual({
      status: "inferred",
      source: [
        "while (arg1) {",
        `  if (${condition}) {`,
        "    break;",
        "  }",
        '  trace("hello");',
        "}",
      ].join("\n"),
    });
  },
);

it.each([
  [0xf0, 0x80, 1],
  [0xf1, 1, 0xef, 1, 2, 0, 3],
])("allows complete position records after an exit jump %#", (...debug) => {
  for (const extra of [0, 5]) {
    const end = trace.length + extra;
    const body = guarded([...branch(0x10, end + debug.length), ...debug]);
    const plain = guarded(branch(0x10, end));
    const expected = infer(loop([...plain, ...trace], [0xd1], 0x11));
    expect(expected.status).toBe("inferred");
    expect(infer(loop([...body, ...trace], [0xd1], 0x11))).toEqual(expected);
  }
});

it.each([
  [[0xf0], "malformed"],
  [[0xf1, 3], "malformed"],
  [[0xf0, 2, 0x26], "unsupported"],
] as const)(
  "checks positions up to the end of the exit arm %#",
  (gap, status) => {
    const body = guarded([
      ...branch(0x10, trace.length + gap.length + 5),
      ...gap,
    ]);
    expect(infer(loop([...body, ...trace], [0xd1], 0x11)).status).toBe(status);
  },
);

it.each([1, 4, 6])(
  "declines a direct condition that misses the exit by targeting test + %i",
  (distance) => {
    const body = [0xd1, ...branch(0x11, trace.length + distance), ...trace];
    expect(infer([...loop(body, [0xd1], 0x11), ...trace]).status).toBe(
      "unsupported",
    );
  },
);

it("requires an empty stack for a conditional break", () => {
  const body = [0x26, 0xd1, ...branch(0x11, 6), 0x29];
  expect(infer(loop(body, [0xd1], 0x11)).status).toBe("unsupported");
});

it("keeps two breaks with a shared destination inside the loop", () => {
  const exit = guarded(branch(0x10, 5));
  const body = [...guarded(branch(0x10, exit.length + 5)), ...exit];
  expect(infer(loop(body, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source:
      "while (arg1) {\n  if (arg1) {\n    break;\n  }\n  if (arg1) {\n    break;\n  }\n}",
  });
});

it.each([1, 4, 6])(
  "rejects an exit %i bytes past the start of the test",
  (delta) => {
    const code = loop(guarded(branch(0x10, delta)), [0xd1], 0x11);
    expect(infer([...code, ...trace])).toMatchObject({ status: "unsupported" });
  },
);

it("rejects competing destinations and transfers with pending operands", () => {
  const exit = guarded(branch(0x10, 5));
  const body = [...guarded(branch(0x10, exit.length + 6)), ...exit];
  expect(infer([...loop(body, [0xd1], 0x11), ...trace])).toMatchObject({
    status: "unsupported",
  });
  expect(
    infer(loop(guarded([0xd1, ...branch(0x10, 5)]), [0xd1], 0x11)),
  ).toMatchObject({ status: "unsupported" });
});

it("runs the first statement before testing a do-while loop", () => {
  const test = [...trace, 0xc3, 1, 0xd1, 0x24, 0];
  expect(infer([...loop([], test, 0x17), 0xd1, 0x48])).toEqual({
    status: "inferred",
    source: [
      "do {",
      '  trace("hello");',
      "  arg1 = int(int(arg1) - 1);",
      "} while ((arg1 > 0));",
      "return arg1;",
    ].join("\n"),
  });
});

it("keeps a guarded statement before the bottom test", () => {
  expect(infer(loop([], [...guarded([0xc3, 1]), 0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "do {",
      "  if (arg1) {",
      "    arg1 = int(int(arg1) - 1);",
      "  }",
      "} while (arg1);",
    ].join("\n"),
  });
});

it("keeps a nested bottom test inside its enclosing loop", () => {
  const middle = loop([], [...trace, 0xd1], 0x12);
  expect(infer(loop(middle, [0xd1], 0x11))).toEqual({
    status: "inferred",
    source:
      'while (arg1) {\n  do {\n    trace("hello");\n  } while (!(arg1));\n}',
  });
});

it("does not move a test effect behind an instruction skipped on first entry", () => {
  expect(infer(loop([0x02], [...trace, 0xd1], 0x11))).toMatchObject({
    status: "unsupported",
  });
  expect(infer(loop([], [...trace, 0xd1], 0x11, 1))).toMatchObject({
    status: "unsupported",
  });
});

it("charges the final do-while block to the same allowance", () => {
  const code = loop([], [...trace, 0xd1], 0x11);
  const budget = new Budget(4096);
  const result = infer(code, 2, budget);
  expect(result.status).toBe("inferred");
  expect(infer(code, 2, new Budget(budget.used))).toEqual(result);
  expect(infer(code, 2, new Budget(budget.used - 1))).toMatchObject({
    status: "limited",
  });
});

it("breaks past a bottom test without running it first", () => {
  const body = [...guarded(branch(0x10, 7)), 0xc3, 1, 0xd1];
  expect(infer([...loop([], body, 0x11), 0xd1, 0x48])).toEqual({
    status: "inferred",
    source: [
      "do {",
      "  if (arg1) {",
      "    break;",
      "  }",
      "  arg1 = int(int(arg1) - 1);",
      "} while (arg1);",
      "return arg1;",
    ].join("\n"),
  });
});

it("keeps a break in each arm before the same bottom test", () => {
  const alternate = guarded(branch(0x10, 5));
  const arms = twoArms(branch(0x10, 4 + alternate.length + 5), alternate);
  expect(infer(loop([], [...arms, 0xd1], 0x11))).toEqual({
    status: "inferred",
    source: [
      "do {",
      "  if (arg1) {",
      "    break;",
      "  } else {",
      "    if (arg1) {",
      "      break;",
      "    }",
      "  }",
      "} while (arg1);",
    ].join("\n"),
  });
});

it("keeps a normal alternative inside a post-test loop", () => {
  const arms = twoArms([0xc2, 1], [0xc3, 1]);
  expect(infer(loop([], [...arms, 0xd1], 0x11))).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "arg1 = int(int(arg1) + 1);\n  } else {\n    arg1 = int(int(arg1) - 1);",
    ),
  });
});

it.each([4, 6])("rejects an unproven bottom-test exit at delta %i", (delta) => {
  const body = [...guarded(branch(0x10, delta)), 0xd1];
  expect(infer([...loop([], body, 0x11), ...trace])).toMatchObject({
    status: "unsupported",
  });
});

it("refuses a pending operand or a branch between a break and the arm end", () => {
  for (const candidate of [
    [0xd1, ...branch(0x10, 5)],
    [...branch(0x10, 6), 0x02],
  ]) {
    expect(infer(loop([], [...guarded(candidate), 0xd1], 0x11))).toMatchObject({
      status: "unsupported",
    });
  }
});

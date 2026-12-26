import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";

const signed = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const table = (fallback: number, ...cases: number[]) => [
  0x1b,
  ...signed(fallback),
  cases.length - 1,
  ...cases.flatMap(signed),
];
const infer = (code: readonly number[]) => {
  const abc = inspectAbc(
    traceAbc(code, { signature: [1, 0, 0, 0, 0], locals: 2 }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

const switchPositions = (first: number[], second: number[]) => [
  0xd1,
  ...table(10 + first.length + second.length, 8 + first.length),
  ...first,
  0x26,
  0x48,
  ...second,
  0x27,
  0x48,
];

it.each([
  [0xf0, 0x80, 1],
  [0xf1, 2, 0xf0, 3],
  [0xef, 1, 1, 0, 2],
])("reads debug records outside switch targets %#", (...positions) => {
  const expected = infer(switchPositions([], []));
  expect(expected.status).toBe("inferred");
  expect(infer(switchPositions(positions, []))).toEqual(expected);
  expect(infer(switchPositions([], positions))).toEqual(expected);
  expect(infer(switchPositions(positions, positions))).toEqual(expected);
});

it.each([
  [[0xf0], "malformed"],
  [[0xf0, 0x80], "malformed"],
  [[0xf1, 0], "malformed"],
  [[0xf1, 3], "malformed"],
  [[0xef, 1, 1, 0], "malformed"],
  [[0xf0, 1, 0x26], "unsupported"],
  [[0x02, 0xf0, 1], "unsupported"],
] as const)("checks each gap up to its case boundary %#", (gap, status) => {
  expect(infer(switchPositions([...gap], [])).status).toBe(status);
  expect(infer(switchPositions([], [...gap])).status).toBe(status);
});

it("reports the case target inside a position record", () => {
  const cut = [0xf0, 0x81];
  expect(infer(switchPositions(cut, []))).toEqual({
    status: "malformed",
    offset: 11,
  });
  expect(infer(switchPositions([], cut))).toEqual({
    status: "malformed",
    offset: 13,
  });
});

it("resolves lookupswitch offsets from the opcode and skips only dead jumps to the epilogue", () => {
  const code = [
    0xd1,
    ...table(11, 18, 25),
    0x2c,
    2,
    0x48,
    0x10,
    ...signed(10),
    0x24,
    0,
    0x48,
    0x10,
    ...signed(3),
    0x24,
    1,
    0x48,
    0x47,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      '    return "hello";',
      "  case 0:",
      "    return 0;",
      "  case 1:",
      "    return 1;",
      "}",
    ].join("\n"),
  });
});
it("groups shared targets and keeps the physical order of case bodies", () => {
  expect(
    infer([0xd1, ...table(16, 14, 16, 14), 0x26, 0x48, 0x27, 0x48]),
  ).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  case 0:",
      "  case 2:",
      "    return true;",
      "  case 1:",
      "  default:",
      "    return false;",
      "}",
    ].join("\n"),
  });
});
it("preserves statements on both sides of the table and evaluates a selector once", () => {
  const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  expect(
    infer([...call, 0xd1, 0x46, 1, 0, ...table(16, 8), ...call, 0x47, 0x47]),
  ).toEqual({
    status: "inferred",
    source: [
      'trace("hello");',
      "switch ((arg1).trace()) {",
      "  case 0:",
      '    trace("hello");',
      "    return;",
      "  default:",
      "    return;",
      "}",
    ].join("\n"),
  });
});
it.each([
  [[...table(8, 8), 0x47], "malformed"],
  [[0xd1, ...table(-2, 8), 0x47], "malformed"],
  [[0xd1, ...table(9, 8), 0x47], "malformed"],
  [[0xd1, ...table(7, 8), 0x47], "malformed"],
  [[0xd1, ...table(8, 9), 0x24, 4, 0x48], "malformed"],
  [[0xd1, ...table(8, 9), 0x26, 0x48], "unsupported"],
  [[0xd1, ...table(9, 9), 0x02, 0x47], "unsupported"],
  [
    [0xd1, ...table(8, 14), 0x26, 0x48, 0x10, ...signed(0), 0x27, 0x48],
    "unsupported",
  ],
  [
    [0xd1, ...table(8, 14), 0x26, 0x48, 0x10, ...signed(-100), 0x27, 0x48],
    "malformed",
  ],
  [[0xd1, ...table(8, 8), 0x26, 0x48, 0x02, 0x47], "unsupported"],
  [[0xd1, ...table(8, 8), 0x27, 0x12, ...signed(1), 0x02, 0x47], "unsupported"],
  [[0xd1, ...table(8, 8), 0xd0, 0x30, 0x47], "unsupported"],
  [[0xd0, 0xd1, ...table(8, 8), 0x47], "unsupported"],
  [[0x5d, 1, ...table(8, 8), 0x47], "unsupported"],
  [[0xd1, 0x1b, 8, 0, 0, 0, 8], "malformed"],
  [[0xd1, 0x1b, 8, 0, 0, 255, 255, 255, 255, 3, 8, 0, 0, 0x47], "malformed"],
] as const)(
  "rejects an incomplete or ambiguous table in case %#",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);
const direct = (code: number[], bytes: number) =>
  inferAvm2(
    Buffer.from(code),
    {
      integers: [0],
      unsigned: [0],
      doubles: [NaN],
      strings: [""],
      names: [null],
      qualifiedNames: new Set<number>(),
    },
    new Budget(bytes),
    { maxStack: 1, locals: 1, scopeLimit: 0 },
  );
it("checks the number of targets before expanding a large table", () => {
  const size = 4097;
  const target = 6 + size * 3;
  expect(
    direct(
      [
        0xd0,
        0x1b,
        ...signed(target),
        0x80,
        0x20,
        ...Array.from({ length: size }, () => signed(target)).flat(),
        0x47,
      ],
      1000000,
    ),
  ).toEqual({ status: "limited", offset: 1 });
});
it("charges the text of case labels even with a shared return", () => {
  expect(direct([0xd0, ...table(8, 8), 0x47], 24)).toMatchObject({
    status: "limited",
  });
});

it.each([
  [0x10, ...signed(0), 0x47],
  [0x10, ...signed(1), 0x47],
  [0x10, ...signed(0)],
])("allows a final dead jump to the epilogue in case %#", (...tail) => {
  expect(
    infer([0xd1, ...table(8, 10), 0x27, 0x48, 0x26, 0x48, ...tail]),
  ).toEqual({
    status: "inferred",
    source:
      "switch (arg1) {\n  default:\n    return false;\n  case 0:\n    return true;\n}",
  });
});
it.each([
  [[0x10, ...signed(-8), 0x47], "unsupported"],
  [[0x10, ...signed(0), 0x02, 0x47], "unsupported"],
  [[0x10, ...signed(2), 0x47], "malformed"],
  [[0x10, 0, 0], "malformed"],
] as const)("validates the last dead jump in case %#", (tail, status) => {
  expect(infer([0xd1, ...table(8, 8), 0x26, 0x48, ...tail])).toMatchObject({
    status,
  });
});

const jump = (delta: number) => [0x10, ...signed(delta)];

it("keeps shared labels and empty arms that break to the final return", () => {
  const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  const code = [
    0xd1,
    ...table(14, 18, 18, 29),
    ...jump(13),
    ...call,
    ...jump(2),
    0x27,
    0x48,
    0x47,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "  case 1:",
      '    trace("hello");',
      "    break;",
      "  case 2:",
      "    return false;",
      "}",
    ].join("\n"),
  });
});

it("allows the last arm to jump directly to the epilogue", () => {
  expect(infer([0xd1, ...table(8, 12), ...jump(4), ...jump(0), 0x47])).toEqual({
    status: "inferred",
    source: "switch (arg1) {\n  default:\n    break;\n  case 0:\n    break;\n}",
  });
});

it.each([
  [[0xd1, ...table(8, 12), ...jump(0), 0x26, 0x48, 0x47], "unsupported"],
  [[0xd1, ...table(8, 12), ...jump(3), 0x26, 0x48, 0x47], "malformed"],
  [[0xd1, ...table(8, 12), ...jump(2), 0x26, 0x48, 0x48], "unsupported"],
  [[0xd1, ...table(8, 13), ...jump(3), 0x02, 0x26, 0x48, 0x47], "unsupported"],
  [[0xd1, ...table(8, 13), 0x26, ...jump(2), 0x26, 0x48, 0x47], "unsupported"],
  [[0xd1, ...table(8, 11), ...jump(2), 0x26, 0x48, 0x47], "malformed"],
  [[0xd1, ...table(8, 8), 0x10, 0], "malformed"],
] as const)("rejects an unproven switch exit %#", (code, status) => {
  expect(infer(code)).toMatchObject({ status });
});

const condition = (yes: number[], skip = yes.length) => [
  0xd1,
  0x12,
  ...signed(skip),
  ...yes,
];
const twoArms = (first: number[], second: readonly number[]) => [
  0xd1,
  ...table(8, 8 + first.length),
  ...first,
  ...second,
];
const cases = (first: number[], second = [0x26, 0x48]) => [
  ...twoArms(first, second),
  0x47,
];

const traceCall = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];

it("keeps consecutive fallthroughs in bytecode order without adding a break", () => {
  const code = [
    0xd1,
    ...table(21, 14, 28, 28),
    ...traceCall,
    ...traceCall,
    0x27,
    0x48,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  case 0:",
      '    trace("hello");',
      "  default:",
      '    trace("hello");',
      "  case 1:",
      "  case 2:",
      "    return false;",
      "}",
    ].join("\n"),
  });
});

it("keeps the shared continuation outside a switch with a fallthrough", () => {
  expect(infer(cases(traceCall, [...jump(0), 0x26, 0x48]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      '    trace("hello");',
      "  case 0:",
      "    break;",
      "}",
      "return true;",
    ].join("\n"),
  });
});

it("keeps fallthroughs inside the inner switch", () => {
  const first = [0xd1, ...table(8, 15), ...traceCall, 0x27, 0x48];
  expect(infer(cases(first))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    switch (arg1) {",
      "      default:",
      '        trace("hello");',
      "      case 0:",
      "        return false;",
      "    }",
      "  case 0:",
      "    return true;",
      "}",
    ].join("\n"),
  });
});

it.each([
  [...traceCall, 0x26],
  [...traceCall, ...condition(traceCall)],
  [...traceCall, ...jump(0)],
  [0x02],
])("refuses ambiguous fallthrough %#", (...first) => {
  expect(infer(cases(first))).toMatchObject({ status: "unsupported" });
});

it("finishes the outer arm when every path in the inner switch exits", () => {
  const inner = [0xd1, ...table(8, 10), 0x26, 0x48, 0xd1, 0x03];
  expect(infer(cases(inner, [0x27, 0x48]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    switch (arg1) {",
      "      default:",
      "        return true;",
      "      case 0:",
      "        throw arg1;",
      "    }",
      "  case 0:",
      "    return false;",
      "}",
    ].join("\n"),
  });
});

const terminalTable = (delta: number) => [
  0xd1,
  ...table(8, 14),
  0x26,
  0x48,
  ...jump(delta),
  0x27,
  0x48,
];

it("follows skipped inner jumps to the enclosing arm's own skipped jump", () => {
  expect(infer(cases([...terminalTable(2), ...jump(2)]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    switch (arg1) {",
      "      default:",
      "        return true;",
      "      case 0:",
      "        return false;",
      "    }",
      "  case 0:",
      "    return true;",
      "}",
    ].join("\n"),
  });
});

it.each([
  [...terminalTable(1), ...jump(2)],
  [...terminalTable(2), ...jump(1)],
  [...terminalTable(2)],
  [...terminalTable(2), 0x02, 0x02, 0x02, 0x02],
])("requires both levels to confirm skipped jumps %#", (...first) => {
  expect(infer(cases(first))).toMatchObject({ status: "unsupported" });
});

it("retains two sets of shared labels at the end of the method", () => {
  expect(infer([0xd1, ...table(8, 8), 0xd1, ...table(8, 8), 0x47])).toEqual({
    status: "inferred",
    source:
      "switch (arg1) {\n  case 0:\n  default:\n    switch (arg1) {\n      case 0:\n      default:\n        return;\n    }\n}",
  });
});

const innerBreak = (last: number[], delta = last.length) => [
  0xd1,
  ...table(8, 12),
  ...jump(delta),
  ...last,
];

it.each([
  [[0x5d, 1, 0x2c, 2, 0x4f, 1, 1], 'trace("hello");'],
  [jump(0), "break;"],
  [[0x26, 0x48], "return true;"],
] as const)(
  "resumes the enclosing arm after an inner break %#",
  (last, line) => {
    expect(infer(cases([...innerBreak([...last]), 0x27, 0x48]))).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    switch (arg1) {",
        "      default:",
        "        break;",
        "      case 0:",
        "        " + line,
        "    }",
        "    return false;",
        "  case 0:",
        "    return true;",
        "}",
      ].join("\n"),
    });
  },
);

it("attributes consecutive breaks to the correct switches", () => {
  expect(infer(cases([...innerBreak(jump(0)), ...jump(2)]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    switch (arg1) {",
      "      default:",
      "        break;",
      "      case 0:",
      "        break;",
      "    }",
      "    break;",
      "  case 0:",
      "    return true;",
      "}",
    ].join("\n"),
  });
});

it.each([1, 3, 4, 5, 6])(
  "rejects an unconfirmed or cross-arm inner exit at %i",
  (delta) => {
    const first = [...innerBreak([0x26, 0x48], delta), 0x27, 0x48];
    expect(infer(cases(first))).toMatchObject({ status: "unsupported" });
  },
);

it("refuses an inner table that reaches another outer label", () => {
  expect(infer(cases([0xd1, ...table(8, 10), 0x26, 0x48]))).toEqual({
    status: "unsupported",
    offset: 10,
  });
});

it("limits switch nesting independently of the number of cases", () => {
  const layer = [0xd0, ...table(8, 8)];
  const nested = (n: number) =>
    direct([...Array<number[]>(n).fill(layer).flat(), 0x47], 1_000_000);
  expect(nested(32).status).toBe("inferred");
  expect(nested(33)).toEqual({
    status: "limited",
    offset: 32 * layer.length + 1,
  });
});

it("closes a condition before a switch break", () => {
  const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  const body = [...condition(call), ...jump(2)];
  expect(infer(cases(body))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    if (arg1) {",
      '      trace("hello");',
      "    }",
      "    break;",
      "  case 0:",
      "    return true;",
      "}",
    ].join("\n"),
  });
});

it("keeps a conditional expression inside a case with a pending receiver", () => {
  const choice = [...condition([0x26, ...jump(1)]), 0x27];
  const body = [0x5d, 1, ...choice, 0x4f, 1, 1, 0x47];
  expect(infer(cases([0x27, 0x48], body))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    return false;",
      "  case 0:",
      "    trace((arg1 ? true : false));",
      "    return;",
      "}",
    ].join("\n"),
  });
});

it.each([
  [...condition([0x02, 0x47])],
  [...condition([0x02, 0x47], 3)],
  [...condition([0x26, ...jump(2)]), 0x27, 0x48],
  [...condition([0x26, ...jump(1)]), 0x27, 0x47],
  [...condition([...jump(-9)]), 0x47],
  [...condition([...jump(1), 0x09]), 0x47],
])("declines a case with an escaping or ambiguous branch %#", (...body) => {
  expect(infer(cases(body))).toMatchObject({ status: "unsupported" });
});

it.each([
  [[0x27, 0x48], "return false;"],
  [[0x47], "return;"],
  [[0x2c, 2, 3], 'throw "hello";'],
] as const)(
  "keeps the guarded case exit inside its condition %#",
  (exit, statement) => {
    const first = [...condition([...exit]), 0x26, 0x48];
    expect(infer(cases(first))).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    if (arg1) {",
        "      " + statement,
        "    }",
        "    return true;",
        "  case 0:",
        "    return true;",
        "}",
      ].join("\n"),
    });
  },
);

const exits = (delta: number, last = jump(2)) =>
  cases([...condition([0x27, 0x48, ...jump(delta)]), 0x26, 0x48, ...last]);

it("checks the jump after the last case return before closing the guard", () => {
  expect(infer(exits(2))).toEqual(
    infer(cases([...condition([0x27, 0x48]), 0x26, 0x48])),
  );
  expect(infer(exits(2))?.status).toBe("inferred");
});

it.each([exits(1), exits(3), exits(6), exits(2, jump(0)), exits(2, [])])(
  "rejects a case exit with an unproven join %#",
  (...code) => {
    expect(infer([...code])).toMatchObject({ status: "unsupported" });
  },
);

const continued = (
  last: number[],
  delta = last.length,
  tail = [0xd1, 0x48],
) => [0xd1, ...table(8, 12), ...jump(delta), ...last, ...tail];

it.each([
  [[0x26, 0x48], "return true;"],
  [[0xd1, 0x03], "throw arg1;"],
  [[0x26, 0x48, ...jump(0)], "return true;"],
  [jump(0), "break;"],
] as const)("resumes after the final switch arm %#", (last, statement) => {
  expect(infer(continued([...last]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "    " + statement,
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

const earlierExit = (first: number[], last = jump(0)) => [
  0xd1,
  ...table(8, 8 + first.length),
  ...first,
  ...last,
  0xd1,
  0x48,
];

it.each([
  [0x26, 0x48],
  [0xd1, 0x03],
])(
  "matches a dead jump after an earlier exit to a later break %#",
  (...exit) => {
    const direct = infer(earlierExit(exit));
    expect(direct?.status).toBe("inferred");
    expect(infer(earlierExit([...exit, ...jump(4)]))).toEqual(direct);
  },
);

const guardedExit = (delta: number) => [
  ...condition([0x27, 0x48, ...jump(delta)]),
  0x26,
  0x48,
];

it("checks dead jumps after guarded returns against earlier and later breaks", () => {
  const direct = [...condition([0x27, 0x48]), 0x26, 0x48];
  for (const [expected, code] of [
    [continued(direct), continued(guardedExit(2))],
    [earlierExit(direct), earlierExit(guardedExit(6))],
  ] as const) {
    const base = infer(expected);
    expect(base?.status).toBe("inferred");
    expect(infer(code)).toEqual(base);
  }
});

it.each([
  earlierExit([0x26, 0x48, ...jump(3)]),
  earlierExit([0xd1, 0x03, ...jump(1)]),
  earlierExit([0x26, 0x48, ...jump(3)], [0x26, 0x48]),
  earlierExit(guardedExit(5)),
  continued(guardedExit(3)),
])("requires a live break to confirm each dead switch exit %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});

it("runs a shared successor once after both switch exits", () => {
  const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  const middle = [...condition([0x27, 0x48]), ...jump(2)];
  const code = [
    0xd1,
    ...table(11, 15, 15 + middle.length),
    ...jump(middle.length + 2),
    ...middle,
    0x26,
    0x48,
    ...call,
    0x47,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "    if (arg1) {",
      "      return false;",
      "    }",
      "    break;",
      "  case 1:",
      "    return true;",
      "}",
      'trace("hello");',
    ].join("\n"),
  });
});

it.each([
  continued(jump(1)),
  continued([0x26, 0x48, 0x02]),
  continued([0x26, 0x48, ...jump(1)]),
  continued([0x02]),
  continued([0x27, 0x48], 2, [0xff]),
  continued([...condition([0x27, 0x48], 4), 0x26, 0x48]),
])(
  "refuses competing exits, skipped bytes and unproven continuations %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);

it("rejects a switch successor inside the final arm's operand", () => {
  expect(infer(continued([0x24, 2, 0x48], 1))).toMatchObject({
    status: "malformed",
  });
});

it("preserves the last arm through a shared final void return", () => {
  expect(infer(continued([0xd1, 0x29], 2, [0x47]))).toEqual({
    status: "inferred",
    source:
      "switch (arg1) {\n  default:\n    break;\n  case 0:\n    void (arg1);\n    return;\n}",
  });
  expect(infer(continued([], 0, [0x47]))).toMatchObject({ status: "inferred" });
});

it("ends a final assignment at the shared switch successor", () => {
  const code = continued([0xc2, 1]);
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "    arg1 = int(int(arg1) + 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it("leaves one shared call outside the final arm", () => {
  const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  expect(infer(continued(call, call.length, [...call, 0x47]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      '    trace("hello");',
      "}",
      'trace("hello");',
    ].join("\n"),
  });
});

it.each([
  continued([0xc2, 1, 0x26]),
  continued([0xd1]),
  [
    0xd1,
    ...table(11, 15, 17),
    ...jump(8),
    0xc2,
    1,
    ...jump(2),
    0x26,
    0x48,
    0xd1,
    0x48,
  ],
])("requires the last arm to finish with an empty stack %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});

const whileBody = (body: number[], shift = 0) => [
  ...jump(1 + body.length + shift),
  0x09,
  ...body,
  0xd1,
  0x11,
  ...signed(-body.length - 6),
  0xd1,
  0x48,
];
const atTest = (last: number[], distance = last.length) =>
  continued(last, distance, []);

it("keeps a switch break inside the loop and resumes at the loop test", () => {
  expect(infer(whileBody(atTest([0xc2, 1])))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      arg1 = int(int(arg1) + 1);",
      "  }",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it("keeps a guard inside a case and a continue outside the switch", () => {
  const last = [...condition([0x27, 0x48]), ...jump(0)];
  const body = atTest(last);
  const skip = condition(jump(body.length));
  expect(infer(whileBody([...skip, ...body]))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    continue;",
      "  }",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      if (arg1) {",
      "        return false;",
      "      }",
      "      break;",
      "  }",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it.each([
  whileBody(atTest([0xc2, 1], 3)),
  whileBody(atTest([0xd1])),
  whileBody(atTest([0xc2, 1]), -2),
  whileBody([0xd1, ...table(8, 13), ...jump(1), 0x02]),
  whileBody([0xd1, ...table(8, 10), 0x26, 0x48, 0x27, 0x48]),
  whileBody([0xd1, ...table(8, 14), 0x26, 0x48, ...jump(11), ...jump(0)]),
])("rejects a switch that cannot rejoin its enclosing loop %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});

it.each([
  [[0x26, 0x48], "return true;"],
  [[0xd1, 0x03], "throw arg1;"],
  [[0xc2, 1], "arg1 = int(int(arg1) + 1);"],
] as const)(
  "lets the last condition rejoin a proven switch exit %#",
  (body, statement) => {
    expect(infer(continued(condition([...body])))).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    break;",
        "  case 0:",
        "    if (arg1) {",
        "      " + statement,
        "    }",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);
it("resumes the enclosing loop test after a conditional case return", () => {
  const last = [0xd1, 0x24, 0, 0x13, ...signed(2), 0x26, 0x48];
  expect(infer(whileBody(atTest(last)))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      if (!((arg1 == 0))) {",
      "        return true;",
      "      }",
      "  }",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});
it.each([
  continued(condition([0x26])),
  continued(condition([0x26, 0x48], 3)),
  continued(condition([0x26, 0x48]), 2),
  cases(condition([0xc2, 1])),
])(
  "rejects a guard without a balanced and verified final join %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);

it("keeps a final guard inside a case that shares a void epilogue", () => {
  const last = condition([0xc2, 1]);
  expect(infer(continued(last, last.length, [0x47]))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "    if (arg1) {",
      "      arg1 = int(int(arg1) + 1);",
      "    }",
      "    return;",
      "}",
    ].join("\n"),
  });
});

it.each([
  [0x26, 0x48],
  [0xd1, 0x03],
] as const)("skips a redundant dead jump to the shared exit %#", (...op) => {
  for (const tail of [[0xd1, 0x48], [0x47]]) {
    const plain = condition(op);
    const padded = condition([...op, ...jump(0)]);
    const expected = infer(continued(plain, plain.length, tail));
    expect(expected).toMatchObject({ status: "inferred" });
    expect(infer(continued(padded, padded.length, tail))).toEqual(expected);
  }
});

it.each([
  continued(condition([0x26, 0x48, ...jump(-1)])),
  continued([...condition([0x26, 0x48, ...jump(0)]), 0xc2, 1]),
  cases(condition([0x26, 0x48, ...jump(0)])),
  continued(condition([0x26]), 6, [0x47]),
])(
  "rejects an unverified guard join or a live value at the void epilogue %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);

const caseLoop = (body: number[]) => whileBody(body).slice(0, -2);

it("keeps an iterator loop and its successor inside one switch arm", () => {
  const code = cases([...caseLoop([0xc2, 1]), ...traceCall, 0x27, 0x48]);
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    while (arg1) {",
      "      arg1 = int(int(arg1) + 1);",
      "    }",
      '    trace("hello");',
      "    return false;",
      "  case 0:",
      "    return true;",
      "}",
    ].join("\n"),
  });
});

it("returns control to the last arm before its shared switch exit", () => {
  const last = condition(caseLoop([0xc3, 1]));
  expect(infer(continued(last))).toEqual({
    status: "inferred",
    source: [
      "switch (arg1) {",
      "  default:",
      "    break;",
      "  case 0:",
      "    if (arg1) {",
      "      while (arg1) {",
      "        arg1 = int(int(arg1) - 1);",
      "      }",
      "    }",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it("keeps each break in the correct switch when a case has its own loop", () => {
  const inner = caseLoop(atTest([0xc2, 1]));
  const code = whileBody(atTest(inner));
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      while (arg1) {",
      "        switch (arg1) {",
      "          default:",
      "            break;",
      "          case 0:",
      "            arg1 = int(int(arg1) + 1);",
      "        }",
      "      }",
      "  }",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it.each([
  cases([...jump(3), 0x09, 0xc2, 1]),
  cases([...jump(2), 0x09, 0x26, 0xd1, 0x11, ...signed(-7)]),
  cases([...jump(1), 0x09, 0xd1, 0x11, ...signed(-5)]),
  cases([0x26, ...caseLoop([0xc2, 1])]),
])(
  "declines case loops with unmatched boundaries or unbalanced operands %#",
  (...code) => {
    expect(infer(code).status).not.toBe("inferred");
  },
);

it("counts an enclosing case toward switch depth across an inner loop", () => {
  const body = [
    ...Array<number[]>(32)
      .fill([0xd0, ...table(8, 8)])
      .flat(),
    0x27,
    0x48,
  ];
  const loop = [
    ...jump(body.length + 1),
    0x09,
    ...body,
    0xd0,
    0x11,
    ...signed(-body.length - 6),
  ];
  const code = [
    0xd0,
    ...table(8, 12),
    ...jump(loop.length),
    ...loop,
    0xd0,
    0x48,
  ];
  expect(direct(code, 1_000_000)).toMatchObject({
    status: "limited",
    offset: 13 + 5 + 31 * 9 + 1,
  });
});

it("keeps a loop between guarded returns outside a switch", () => {
  const second = condition([...caseLoop([0xc2, 1]), 0x27, 0x48]);
  const first = condition([0x26, 0x48, ...jump(second.length)]);
  expect(infer([...first, ...second, 0xd1, 0x48])).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  return true;",
      "}",
      "if (arg1) {",
      "  while (arg1) {",
      "    arg1 = int(int(arg1) + 1);",
      "  }",
      "  return false;",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

const guardContinue = (shift = 0) => {
  const tail = [0xc2, 1];
  const last = [...condition(jump(4 + tail.length + shift)), ...jump(0)];
  return whileBody(continued(last, last.length, tail));
};
it("continues from a guard in a case without executing the switch successor", () => {
  expect(infer(guardContinue())).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      if (arg1) {",
      "        continue;",
      "      }",
      "      break;",
      "  }",
      "  arg1 = int(int(arg1) + 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

const pairedExits = (
  first: number,
  second: number,
  skip = 4,
  prefix: number[] = [],
) => {
  const tail = [0xc2, 1];
  const last = [
    ...condition([
      ...jump(14 + prefix.length + first),
      ...jump(skip + prefix.length),
    ]),
    ...prefix,
    ...jump(6 + second),
    ...jump(0),
  ];
  return whileBody(continued(last, last.length, tail));
};

it.each([
  [0, 5, "continue;", "break loop4;"],
  [5, 0, "break loop4;", "continue;"],
] as const)(
  "distinguishes the two loop destinations in a switch guard %i / %i",
  (first, second, yes, no) => {
    expect(infer(pairedExits(first, second))).toEqual({
      status: "inferred",
      source: [
        "loop4: while (arg1) {",
        "  switch (arg1) {",
        "    default:",
        "      break;",
        "    case 0:",
        "      if (arg1) {",
        "        " + yes,
        "      } else {",
        "        " + no,
        "      }",
        "      break;",
        "  }",
        "  arg1 = int(int(arg1) + 1);",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it("checks debug records before the alternate loop transfer", () => {
  const plain = infer(pairedExits(5, 0));
  expect(plain.status).toBe("inferred");
  expect(infer(pairedExits(5, 0, 4, [0xf0, 0x81, 1, 0xf1, 1]))).toEqual(plain);
  expect(infer(pairedExits(5, 0, 4, [0xc2, 1]))).toMatchObject({
    status: "unsupported",
  });
  expect(infer(pairedExits(5, 0, 4, [0xf1, 0x7f]))).toMatchObject({
    status: "malformed",
  });
});

it("requires both loop destinations and a jump over exactly the alternate arm", () => {
  for (const code of [
    pairedExits(0, 5, 3),
    pairedExits(5, 0, 5),
    pairedExits(1, 5),
    pairedExits(5, 2),
  ])
    expect(infer(code)).toMatchObject({ status: "unsupported" });
});

const nestedContinue = (dead: number[], shift = 0) => {
  const tail = [0xc2, 1];
  const rest = [...jump(0), 0xc3, 1, ...jump(0)];
  const inner = [
    0xd1,
    ...table(8, 12 + dead.length),
    ...jump(dead.length + rest.length + tail.length + shift),
    ...dead,
    ...rest,
  ];
  return whileBody(continued(inner, inner.length, tail));
};
it.each([[], jump(0), jump(4)])(
  "continues directly from an inner case and validates its unreachable jump %#",
  (...dead) => {
    expect(infer(nestedContinue(dead))).toEqual({
      status: "inferred",
      source: [
        "while (arg1) {",
        "  switch (arg1) {",
        "    default:",
        "      break;",
        "    case 0:",
        "      switch (arg1) {",
        "        default:",
        "          continue;",
        "        case 0:",
        "          break;",
        "      }",
        "      arg1 = int(int(arg1) - 1);",
        "      break;",
        "  }",
        "  arg1 = int(int(arg1) + 1);",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it.each([
  guardContinue(1),
  guardContinue(-1),
  nestedContinue([], 1),
  nestedContinue([], -1),
  nestedContinue(jump(1)),
  nestedContinue(jump(5)),
  nestedContinue([0x02]),
])("rejects unproven loop targets and dead instructions %#", (...code) => {
  expect(infer(code).status).not.toBe("inferred");
});

it("uses the inner break target before the last outer case reaches the loop test", () => {
  const inner = [
    0xd1,
    ...table(11, 15, 19),
    ...jump(8),
    ...jump(6),
    ...jump(0),
    0xc3,
    1,
  ];
  const result = infer(whileBody(atTest(inner)));
  if (result.status !== "inferred") throw new Error(result.status);
  expect(result.source).toContain(
    "        case 0:\n          continue;\n        case 1:\n          break;\n      }\n      arg1 = int(int(arg1) - 1);\n  }",
  );
});

const lastInnerContinue = (shift = 0, join = 0) => {
  const inner = continued(jump(8 + shift), 4 + join, [0xc3, 1, ...jump(0)]);
  return whileBody(continued(inner, inner.length, [0xc2, 1]));
};

it("resumes the parent at the proven exit after a final inner continue", () => {
  expect(infer(lastInnerContinue())).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      switch (arg1) {",
      "        default:",
      "          break;",
      "        case 0:",
      "          continue;",
      "      }",
      "      arg1 = int(int(arg1) - 1);",
      "      break;",
      "  }",
      "  arg1 = int(int(arg1) + 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it.each([
  lastInnerContinue(-1),
  lastInnerContinue(1),
  lastInnerContinue(0, -1),
  lastInnerContinue(0, 1),
])("requires exact destinations for a final inner continue %#", (...code) => {
  expect(infer(code).status).not.toBe("inferred");
});

const sharesOuterBreak = (inner: number[], delta = 4, tail = [0xd1, 0x48]) => [
  0xd1,
  ...table(11, 15, 19 + inner.length),
  ...jump(inner.length + 8),
  ...inner,
  ...jump(delta),
  ...jump(0),
  ...tail,
];
const fallsToOuterBreak = (last: number[], delta = last.length) => [
  0xd1,
  ...table(8, 14),
  0x26,
  0x48,
  ...jump(delta),
  ...last,
];

it.each([
  [[0xd1, 0x48], ["return arg1;"]],
  [[0x47], []],
])(
  "closes the inner assignment at a verified enclosing break %#",
  (tail, continuation) => {
    expect(
      infer(sharesOuterBreak(fallsToOuterBreak([0xc2, 1]), 4, tail)),
    ).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    break;",
        "  case 0:",
        "    switch (arg1) {",
        "      default:",
        "        return true;",
        "      case 0:",
        "        arg1 = int(int(arg1) + 1);",
        "    }",
        "    break;",
        "  case 1:",
        "    break;",
        "}",
        ...continuation,
      ].join("\n"),
    });
  },
);

it("keeps a label on the enclosing jump after another case continues", () => {
  const inner = [0xd1, ...table(8, 16), ...jump(14), ...jump(0)];
  const body = sharesOuterBreak(inner, 4, [0xc2, 1]);
  expect(infer(whileBody(body))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      switch (arg1) {",
      "        default:",
      "          continue;",
      "        case 0:",
      "      }",
      "      break;",
      "    case 1:",
      "      break;",
      "  }",
      "  arg1 = int(int(arg1) + 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});
it.each([
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1], 1)),
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1], 3)),
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1]), 3),
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1]), 3, [0x47]),
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1], 1), 4, [0x47]),
  sharesOuterBreak(fallsToOuterBreak([0xd1]), 4, [0x47]),
  sharesOuterBreak(fallsToOuterBreak([0xc2, 1]), 4, [0x48]),
  sharesOuterBreak(fallsToOuterBreak([0xd1])),
  sharesOuterBreak([...fallsToOuterBreak([0xc2, 1]), ...jump(8)]),
  cases([...fallsToOuterBreak([0xc2, 1]), ...jump(2)]),
])(
  "requires an established parent target, exact boundary and balanced stack %#",
  (...code) => {
    expect(infer(code).status).not.toBe("inferred");
  },
);

it("distinguishes a guarded loop exit from the switch break just after it", () => {
  expect(infer(guardContinue(5))).toEqual({
    status: "inferred",
    source: [
      "loop4: while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      if (arg1) {",
      "        break loop4;",
      "      }",
      "      break;",
      "  }",
      "  arg1 = int(int(arg1) + 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it.each([[], jump(0), jump(4)])(
  "breaks out of both switches and the loop from a nested case %#",
  (...dead) => {
    const result = infer(nestedContinue(dead, 5));
    if (result.status !== "inferred") throw new Error(result.status);
    expect(result.source).toContain("loop4: while (arg1) {");
    expect(result.source).toContain(
      "      switch (arg1) {\n        default:\n          break loop4;\n        case 0:\n          break;",
    );
    expect(result.source).not.toContain("continue;");
  },
);

const caseExit = (delta = 0, dead = 2) =>
  whileBody([
    0xd1,
    ...table(11, 15, 23),
    ...jump(10),
    ...jump(13 + delta),
    ...jump(dead),
    0xc2,
    1,
    0xc3,
    1,
  ]);
it("skips only the verified dead jump between a loop exit and the next case", () => {
  expect(infer(caseExit())).toEqual({
    status: "inferred",
    source: [
      "loop4: while (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      break loop4;",
      "    case 1:",
      "      arg1 = int(int(arg1) + 1);",
      "  }",
      "  arg1 = int(int(arg1) - 1);",
      "}",
      "return arg1;",
    ].join("\n"),
  });
});
it.each([
  caseExit(-1),
  caseExit(1),
  caseExit(0, 1),
  caseExit(0, 4),
  guardContinue(4),
  guardContinue(6),
  nestedContinue(jump(2), 5),
])(
  "requires an exact conditional back edge and switch join for a labeled break %#",
  (...code) => {
    expect(infer(code).status).not.toBe("inferred");
  },
);

const finalCaseJump = (shift: number, join = 0) =>
  whileBody(continued(jump(2 + shift), 4 + join, [0xc2, 1]));

it.each([
  [0, "", "continue;"],
  [5, "loop4: ", "break loop4;"],
] as const)(
  "recognizes a loop transfer at the end of the last case %i",
  (shift, prefix, statement) => {
    expect(infer(finalCaseJump(shift))).toEqual({
      status: "inferred",
      source: [
        prefix + "while (arg1) {",
        "  switch (arg1) {",
        "    default:",
        "      break;",
        "    case 0:",
        "      " + statement,
        "  }",
        "  arg1 = int(int(arg1) + 1);",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it("can follow a guarded continue with a labeled break in the last case", () => {
  const arm = [...condition(jump(6)), ...jump(7)];
  const result = infer(whileBody(continued(arm, arm.length, [0xc2, 1])));
  if (result.status !== "inferred") throw new Error(result.status);
  expect(result.source).toContain(
    "      if (arg1) {\n        continue;\n      }\n      break loop4;\n  }\n  arg1 = int(int(arg1) + 1);",
  );
});

it.each([
  finalCaseJump(0, 1),
  finalCaseJump(5, -1),
  finalCaseJump(1),
  finalCaseJump(6),
])(
  "requires a proven last-case boundary and an exact loop destination %#",
  (...code) => {
    expect(infer(code).status).not.toBe("inferred");
  },
);

it.each([
  [[0xc2, 1], "arg1 = int(int(arg1) + 1);"],
  [jump(0), "break;"],
  [[0xd1, 0x48], "return arg1;"],
] as const)(
  "closes both final cases before their shared successor %#",
  (last, statement) => {
    expect(infer(continued(innerBreak([...last])))).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    break;",
        "  case 0:",
        "    switch (arg1) {",
        "      default:",
        "        break;",
        "      case 0:",
        "        " + statement,
        "    }",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it("closes three final switches at the same loop continuation", () => {
  const inner = innerBreak(innerBreak(jump(2)));
  const result = infer(whileBody(continued(inner, inner.length, [0xc2, 1])));
  if (result.status !== "inferred") throw new Error(result.status);
  expect(result.source).toContain(
    "              continue;\n          }\n      }\n  }\n  arg1 = int(int(arg1) + 1);",
  );
});

it.each([
  continued(innerBreak([0xd1])),
  continued(innerBreak([0xc2, 1], 3)),
  cases(innerBreak([0xc2, 1])),
])(
  "does not equate a shared successor with another case or an unbalanced join %#",
  (...code) => {
    expect(infer(code).status).not.toBe("inferred");
  },
);

const conditionalTable = (offset = 0) => continued([0xc2, 1], 2 + offset, []);

it.each([
  [[0xd1, 0x48], "return arg1;"],
  [[0xd1, 0x03], "throw arg1;"],
] as const)(
  "resumes outside an if after the last case exits %#",
  (last, exit) => {
    const body = twoArms([0x26, 0x48], last);
    expect(infer([...condition(body), 0x27, 0x48])).toEqual({
      status: "inferred",
      source: [
        "if (arg1) {",
        "  switch (arg1) {",
        "    default:",
        "      return true;",
        "    case 0:",
        "      " + exit,
        "  }",
        "}",
        "return false;",
      ].join("\n"),
    });
  },
);

it("checks jumps after terminal cases against the guard's continuation", () => {
  const terminal = (first: number[], last: number[]) => [
    ...condition(twoArms([0x26, 0x48, ...first], [0xd1, 0x03, ...last])),
    0x27,
    0x48,
  ];
  const direct = infer(terminal([], []));
  expect(direct.status).toBe("inferred");
  expect(infer(terminal(jump(2), []))).toEqual(direct);
  expect(infer(terminal([], jump(0)))).toEqual(direct);
  expect(infer(terminal(jump(6), jump(0)))).toEqual(direct);
  for (const code of [
    terminal(jump(1), []),
    terminal(jump(3), []),
    terminal(jump(2), jump(0)),
    terminal(jump(6), jump(-1)),
    terminal(jump(6), jump(1)),
  ]) {
    expect(infer(code).status).not.toBe("inferred");
  }
});

const returningSwitch = (first: number, skip: number, end = 0x48) => {
  const body = twoArms([0x26, 0x48, ...jump(first)], [0xd1, end]);
  return [...condition([...body, ...jump(skip)]), ...traceCall, 0x27, 0x48];
};

it.each([
  [0x48, "return arg1;"],
  [0x03, "throw arg1;"],
] as const)("keeps the else after a terminal switch %#", (end, last) => {
  expect(infer(returningSwitch(2, traceCall.length, end))).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      return true;",
      "    case 0:",
      "      " + last,
      "  }",
      "} else {",
      '  trace("hello");',
      "}",
      "return false;",
    ].join("\n"),
  });
});

it("requires the earlier exit to land exactly on the jump over the else", () => {
  for (const code of [
    returningSwitch(1, traceCall.length),
    returningSwitch(3, traceCall.length),
    returningSwitch(2, -1),
    returningSwitch(2, 0),
    returningSwitch(2, 1),
    returningSwitch(2, traceCall.length + 1),
    returningSwitch(2, traceCall.length + 3),
  ]) {
    expect(infer(code).status).not.toBe("inferred");
  }
});

it("closes the guard and switch before their shared void return", () => {
  expect(infer([...condition(conditionalTable()), 0x47])).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      arg1 = int(int(arg1) + 1);",
      "  }",
      "}",
    ].join("\n"),
  });
});

it("keeps an explicit return in a guarded case before a shared void return", () => {
  const body = continued([0x47], 1, []);
  expect(infer([...condition(body), 0x47])).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      return;",
      "  }",
      "}",
    ].join("\n"),
  });
});

it("requires a balanced stack and an exact guard boundary after the last return", () => {
  const body = twoArms([0x26, 0x48], [0xd1, 0x03]);
  for (const code of [
    condition([...body, 0x02]),
    condition(body, body.length - 1),
    condition(twoArms([0x26, 0x48], [0xd1, 0x26, 0x48])),
    condition(twoArms([0xd1, 0x26, 0x48], [0x48])),
  ]) {
    expect(infer([...code, 0x27, 0x48]).status).not.toBe("inferred");
  }
});

it("closes the switch before its guard when they share a continuation", () => {
  const code = [...condition(conditionalTable()), ...traceCall, 0x47];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      "  switch (arg1) {",
      "    default:",
      "      break;",
      "    case 0:",
      "      arg1 = int(int(arg1) + 1);",
      "  }",
      "}",
      'trace("hello");',
    ].join("\n"),
  });
});

it("keeps a table in the matching arm of a comparison chain inside a loop", () => {
  const yes = [...conditionalTable(), ...jump(2)];
  const body = [...condition(yes), 0xc3, 1, ...traceCall];
  expect(infer(whileBody(body))).toEqual({
    status: "inferred",
    source: [
      "while (arg1) {",
      "  if (arg1) {",
      "    switch (arg1) {",
      "      default:",
      "        break;",
      "      case 0:",
      "        arg1 = int(int(arg1) + 1);",
      "    }",
      "  } else {",
      "    arg1 = int(int(arg1) - 1);",
      "  }",
      '  trace("hello");',
      "}",
      "return arg1;",
    ].join("\n"),
  });
});

it("keeps the selector and both table boundaries inside the guard", () => {
  const body = conditionalTable();
  for (const code of [
    condition(conditionalTable(2)),
    condition(body, body.length - 2),
    [0xd1, ...condition(body)],
    condition([...conditionalTable(), 0xd1]),
  ]) {
    expect(infer([...code, 0xc3, 1, 0xd1, 0x48])).toMatchObject({
      status: "unsupported",
    });
  }
});

const guardedCaseTable = (inner: number[]) =>
  earlierExit([...condition(inner), ...traceCall, ...jump(2)], [0xc3, 1]);

it.each([
  [[0xc2, 1], "arg1 = int(int(arg1) + 1);"],
  [[0x26, 0x48], "return true;"],
] as const)(
  "keeps the enclosing case open after a guarded table %#",
  (last, statement) => {
    expect(
      infer(guardedCaseTable(continued([...last], last.length, []))),
    ).toEqual({
      status: "inferred",
      source: [
        "switch (arg1) {",
        "  default:",
        "    if (arg1) {",
        "      switch (arg1) {",
        "        default:",
        "          break;",
        "        case 0:",
        "          " + statement,
        "      }",
        "    }",
        '    trace("hello");',
        "    break;",
        "  case 0:",
        "    arg1 = int(int(arg1) - 1);",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it("does not let a guarded table leave its conditional or consume the next case", () => {
  const inner = conditionalTable();
  for (const code of [
    guardedCaseTable(conditionalTable(traceCall.length)),
    guardedCaseTable(conditionalTable(traceCall.length + 6)),
    guardedCaseTable([...inner, 0xd1]),
    earlierExit([...condition(inner, inner.length + 4), ...jump(2)], [0xc3, 1]),
  ])
    expect(infer(code).status).not.toBe("inferred");
});

const guardedTail = (last: number[], shift = 0) => {
  const tail = condition(last);
  return [
    0xd1,
    ...table(8, 14),
    0x27,
    0x48,
    ...jump(tail.length + shift),
    ...tail,
  ];
};

it.each([
  [[0x26, 0x48], "return true;"],
  [[0xc2, 1], "arg1 = int(int(arg1) + 1);"],
] as const)(
  "closes the last case at the enclosing guard after an earlier return %#",
  (last, statement) => {
    const body = guardedTail([...last]);
    expect(infer([...condition(body), 0xd1, 0x48])).toEqual({
      status: "inferred",
      source: [
        "if (arg1) {",
        "  switch (arg1) {",
        "    default:",
        "      return false;",
        "    case 0:",
        "      if (arg1) {",
        "        " + statement,
        "      }",
        "  }",
        "}",
        "return arg1;",
      ].join("\n"),
    });
  },
);

it("requires independent agreement on the end of a guarded final case", () => {
  const last = [0x26, 0x48];
  const body = guardedTail(last);
  for (const code of [
    condition(guardedTail(last, -1)),
    condition(guardedTail(last, 1)),
    condition([...body, 0xc2, 1]),
    body,
    condition(guardedTail([0xd1])),
  ])
    expect(infer([...code, 0xd1, 0x48]).status).not.toBe("inferred");
});

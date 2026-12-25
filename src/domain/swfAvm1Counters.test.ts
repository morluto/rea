import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...data: number[]) => [0x96, data.length, 0, ...data];
const variable = (name: string) => [0, ...Buffer.from(name), 0];
const integer = (n: number) => [7, n, 0, 0, 0];
const read = (name: string) => [...push(...variable(name)), 0x1c];
const assign = (name: string, local = false) => [
  ...push(...variable(name), ...integer(0)),
  local ? 0x3c : 0x1d,
];
const step = (name: string, code: number, source = name) => [
  ...push(...variable(name), ...variable(source)),
  0x1c,
  code,
  0x1d,
];
const loop = (body: number[], delta = 0) => {
  const test = [...read("i"), ...push(...integer(5)), 0x48, 0x12];
  const back = delta - (test.length + body.length + 10);
  return [
    ...test,
    0x9d,
    2,
    0,
    body.length + 5,
    0,
    ...body,
    0x99,
    2,
    0,
    back & 255,
    (back >> 8) & 255,
  ];
};
const infer = (code: number[], version = 7, budget = 4096) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(budget));

it.each([
  [0x50, "++"],
  [0x51, "--"],
] as const)(
  "recovers numeric step %i only when the write targets the input",
  (op, sign) => {
    expect(infer(step("i", op))).toEqual({
      status: "inferred",
      source: `i${sign};`,
    });
    expect(infer(step("other", op, "i"))).toEqual({
      status: "inferred",
      source: `other = (i - ${op === 0x50 ? "(-1)" : "1"});`,
    });
  },
);
it("coerces a string before an increment and leaves the original value alone", () => {
  expect(infer([...push(...variable("2")), 0x50, 0x26])).toEqual({
    status: "inferred",
    source: 'trace(("2" - (-1)));',
  });
});
it.each([6, 7, 8])(
  "keeps SWF %i steps independent of a replacement Number function",
  (version) => {
    const body = [...push(...integer(99)), 0x3e];
    const header = [0, 1, 0, 120, 0, body.length, 0];
    const replace = [
      ...read("_global"),
      ...push(...variable("Number")),
      0x9b,
      header.length,
      0,
      ...header,
      ...body,
      0x4f,
    ];
    const input = push(...variable("2"));
    expect(
      infer([...replace, ...input, 0x50, 0x26, ...input, 0x51, 0x26], version),
    ).toEqual({
      status: "inferred",
      source:
        '(_global)["Number"] = function(x) {\n  return 99;\n};\ntrace(("2" - (-1)));\ntrace(("2" - 1));',
    });
  },
);
it.each([6, 7, 8])(
  "evaluates only one call for a SWF %i decrement",
  (version) => {
    expect(
      infer(
        [...push(...integer(0), ...variable("next")), 0x3d, 0x51, 0x26],
        version,
      ),
    ).toEqual({
      status: "inferred",
      source: "trace((next() - 1));",
    });
  },
);

it("rejects a case-insensitive write that would shadow the global preload", () => {
  const code = [...assign("_GLOBAL", true), ...step("next", 0x50, "n")];
  expect(infer(code, 6)).toMatchObject({ status: "unsupported" });
  expect(infer(code, 7)).toMatchObject({ status: "inferred" });
});
it("checks the global preload against the function parameters", () => {
  const body = [...read("x"), 0x50, 0x3e];
  const header = [102, 0, 1, 0, ...Buffer.from("_glObal"), 0, body.length, 0];
  const code = [0x9b, header.length, 0, ...header, ...body];
  expect(infer(code, 6)).toMatchObject({ status: "unsupported" });
  expect(infer(code, 7)).toMatchObject({ status: "inferred" });
});

it("keeps SWF 5 steps numeric without a global object", () => {
  expect(
    infer([...step("other", 0x50, "n"), ...step("last", 0x51, "n")], 5),
  ).toEqual({
    status: "inferred",
    source: "other = (n - (-1));\nlast = (n - 1);",
  });
});

it("recognizes a counted loop from a Flasm action sequence", () => {
  expect(
    infer([
      ...assign("i"),
      ...loop([...read("i"), 0x26, ...step("i", 0x50)]),
      7,
    ]),
  ).toEqual({
    status: "inferred",
    source: "for (i = 0; (i < 5); i++) {\n  trace(i);\n}\nstop();",
  });
});
it("keeps the scope of a declared counter and an empty loop body", () => {
  expect(infer([...assign("i", true), ...loop(step("i", 0x51))])).toEqual({
    status: "inferred",
    source: "for (var i = 0; (i < 5); i--) {}",
  });
});
it.each([
  [
    assign("other"),
    step("i", 0x50),
    "other = 0;\nwhile ((i < 5)) {\n  i++;\n}",
  ],
  [
    [...assign("i"), 7],
    step("i", 0x50),
    "i = 0;\nstop();\nwhile ((i < 5)) {\n  i++;\n}",
  ],
  [
    assign("i"),
    [...step("i", 0x50), 7],
    "i = 0;\nwhile ((i < 5)) {\n  i++;\n  stop();\n}",
  ],
  [[], step("i", 0x50), "while ((i < 5)) {\n  i++;\n}"],
] as const)(
  "leaves unrelated statements in place for case %#",
  (before, body, source) => {
    expect(infer([...before, ...loop([...body])])).toEqual({
      status: "inferred",
      source,
    });
  },
);
it("consumes the initializer only once", () => {
  const body = loop(step("i", 0x50));
  expect(infer([...assign("i"), ...body, ...body])).toEqual({
    status: "inferred",
    source: "for (i = 0; (i < 5); i++) {}\nwhile ((i < 5)) {\n  i++;\n}",
  });
});
it("rejects a back edge into the condition", () => {
  expect(infer([...assign("i"), ...loop(step("i", 0x50), 1)])).toMatchObject({
    status: "unsupported",
  });
});
it.each([0x50, 0x51])("checks operand, version and budget for %i", (op) => {
  expect(infer([op])).toEqual({ status: "malformed", offset: 0 });
  expect(infer([...read("i"), op, 0x26], 4)).toMatchObject({
    status: "unsupported",
  });
  expect(infer([...read("i"), op, 0x26], 7, 15)).toMatchObject({
    status: "limited",
  });
  expect(infer([...read("j"), ...step("i", op), 0x26])).toMatchObject({
    status: "unsupported",
  });
});

const repeat = (body: number[], test: number[], delta = 0) => {
  const back = delta - (body.length + test.length + 5);
  return [...body, ...test, 0x9d, 2, 0, back & 255, (back >> 8) & 255];
};
const underFive = [...read("i"), ...push(...integer(5)), 0x48];
const tick = step("i", 0x50);

it("keeps a post-test loop between its initializer and the next action", () => {
  expect(
    infer([
      ...assign("i", true),
      ...repeat([...read("i"), 0x26, ...tick], underFive),
      7,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "var i = 0;\ndo {\n  trace(i);\n  i++;\n} while ((i < 5));\nstop();",
  });
});

it("uses the taken condition for a backward ActionIf", () => {
  expect(infer(repeat([4], [...read("done"), 0x12]), 5)).toEqual({
    status: "inferred",
    source: "do {\n  nextFrame();\n} while (!(done));",
  });
});

it("separates successive post-test loops", () => {
  expect(
    infer([...repeat([6], read("active")), ...repeat([5], read("back"))]),
  ).toEqual({
    status: "inferred",
    source:
      "do {\n  play();\n} while (active);\ndo {\n  prevFrame();\n} while (back);",
  });
});

it("keeps a loop inside its function body", () => {
  const body = repeat(tick, underFive);
  expect(infer([0x9b, 6, 0, 102, 0, 0, 0, body.length, 0, ...body, 7])).toEqual(
    {
      status: "inferred",
      source:
        "var f = function() {\n  do {\n    i++;\n  } while ((i < 5));\n};\nstop();",
    },
  );
});

it("starts a loop after a constant pool change", () => {
  expect(
    infer([0x88, 4, 0, 1, 0, 105, 0, ...repeat([6], [...push(8, 0), 0x1c])]),
  ).toEqual({
    status: "inferred",
    source: "do {\n  play();\n} while (i);",
  });
});

it.each([
  repeat(tick, underFive, 1),
  repeat(tick, underFive, tick.length - 1),
  repeat(tick, underFive, tick.length),
  repeat(tick, underFive, -1),
  repeat([6], [...push(5, 1, 5, 0)]),
  repeat([6, 0x88, 2, 0, 0, 0, 7], read("i")),
  repeat([...repeat([6], read("i")), 7], read("i")),
  repeat([...loop(tick), 7], read("i")),
])(
  "leaves a crossing or unbalanced backward branch opaque %#",
  (...instructions) => {
    expect(infer(instructions)).toMatchObject({ status: "unsupported" });
  },
);

it("charges the reconstructed loop before returning a listing", () => {
  const bytes = Buffer.from([...repeat(tick, underFive), 0]);
  const budget = new Budget(8192);
  const result = inferAvm1(bytes, 7, budget);
  expect(result.status).toBe("inferred");
  expect(inferAvm1(bytes, 7, new Budget(budget.used))).toEqual(result);
  expect(inferAvm1(bytes, 7, new Budget(budget.used - 1))).toEqual({
    status: "limited",
    offset: bytes.length - 6,
  });
});

it("counts a post-test loop toward the block depth limit", () => {
  let code = repeat([6], read("active"));
  const inside = (body: number[]) => [
    ...push(5, 1),
    0x9d,
    2,
    0,
    body.length & 255,
    body.length >> 8,
    ...body,
  ];
  for (let i = 0; i < 31; i++) code = inside(code);
  expect(infer(code, 7, 65536).status).toBe("inferred");
  expect(infer(inside(code), 7, 65536)).toEqual({
    status: "limited",
    offset: 320,
  });
});

it("will not move a register write into a post-test loop", () => {
  const body = repeat([6, ...push(5, 1), 0x87, 1, 0, 1, 0x17], push(4, 1));
  expect(
    infer([0x8e, 9, 0, 102, 0, 0, 0, 2, 0, 0, body.length, 0, ...body]),
  ).toMatchObject({
    status: "unsupported",
    offset: body.length + 12 - 5,
  });
});

it("does not reuse a statement consumed by a previous loop", () => {
  const body = repeat([4, 5], read("again"));
  expect(
    infer([...body, ...repeat([6], read("next"), 1 - body.length)]),
  ).toMatchObject({ status: "unsupported" });
});

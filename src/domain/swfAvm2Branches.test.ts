import { it, expect } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";
import { inspectAbc } from "./swfAbc.js";

const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
const branch = (op: number, delta: number) => [
  op,
  delta & 255,
  (delta >> 8) & 255,
  (delta >> 16) & 255,
];
const infer = (code: number[]) => {
  const block = inspectAbc(traceAbc([...code, 0x47]), new Budget(4096));
  if (block.status !== "decoded") throw new Error(block.status);
  return block.methods[0]?.reconstruction;
};
it("keeps false-branch fallthrough statements under the original condition", () => {
  expect(infer([0x26, ...branch(0x12, 7), ...call])).toEqual({
    status: "inferred",
    source: 'if (true) {\n  trace("hello");\n}',
  });
});
it("pairs a conditional and a forward jump without dropping the alternate arm", () => {
  expect(
    infer([
      0x26,
      ...branch(0x11, 11),
      ...call,
      ...branch(0x10, 4),
      0xd0,
      0x27,
      0x61,
      1,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      'if (!(true)) {\n  trace("hello");\n} else {\n  (this).trace = false;\n}',
  });
});
const alternative = (other: number[], span = other.length) =>
  infer([
    0x26,
    ...branch(0x12, call.length + 4),
    ...call,
    ...branch(0x10, span),
    ...other,
    ...call,
  ]);
it.each([
  [0xf0, 56],
  [0xf1, 2, 0xf0, 0x80, 1],
])("omits an alternate arm made up of debug positions %#", (...positions) => {
  expect(alternative(positions)).toEqual({
    status: "inferred",
    source: 'if (true) {\n  trace("hello");\n}\ntrace("hello");',
  });
});
it("keeps statements after the alternate arm's positions", () => {
  expect(alternative([0xf0, 56, ...call])).toEqual({
    status: "inferred",
    source:
      'if (true) {\n  trace("hello");\n} else {\n  trace("hello");\n}\ntrace("hello");',
  });
});
it("rejects a join inside a debug position", () => {
  expect(alternative([0xf0, 0x80, 1], 2)).toMatchObject({
    status: "malformed",
  });
});
it("sign-extends a 24-bit back edge to the start of a loop test", () => {
  expect(
    infer([0x26, ...branch(0x12, 11), ...call, ...branch(0x10, -16)]),
  ).toEqual({
    status: "inferred",
    source: 'while (true) {\n  trace("hello");\n}',
  });
});
it.each([-17, -16])(
  "accepts a back edge to a label or its test (%i)",
  (delta) => {
    expect(
      infer([0x09, 0x26, ...branch(0x12, 11), ...call, ...branch(0x10, delta)]),
    ).toEqual({
      status: "inferred",
      source: 'while (true) {\n  trace("hello");\n}',
    });
  },
);
it("recovers comparison tests and nested conditions", () => {
  expect(
    infer([
      0x24,
      1,
      0x24,
      3,
      ...branch(0x15, 12),
      0x26,
      ...branch(0x12, 7),
      ...call,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'if (!((1 < 3))) {\n  if (true) {\n    trace("hello");\n  }\n}',
  });
});
it.each([
  [[0x26, ...branch(0x11, 100)], "malformed"],
  [[0x26, ...branch(0x12, 1), 0x2c, 2], "malformed"],
  [[0x26, ...branch(0x12, 1), 0x26], "unsupported"],
  [[0x26, ...branch(0x12, 11), ...call, ...branch(0x10, -15)], "unsupported"],
  [[0x26, ...branch(0x11, 2), 0xd0, 0x30], "unsupported"],
  [[0x26, ...branch(0x12, 5), 0x26, ...branch(0x12, 1), 0x02], "unsupported"],
  [[0x26, ...branch(0x12, -5)], "unsupported"],
  [
    [0xf0, 9, 0x26, ...branch(0x12, 11), ...call, ...branch(0x10, -17)],
    "unsupported",
  ],
  [
    [0x09, ...call, 0x26, ...branch(0x12, 11), ...call, ...branch(0x10, -24)],
    "unsupported",
  ],
] as const)("does not invent an arm for %j", (bytes, status) => {
  expect(infer([...bytes])).toMatchObject({ status });
});

it("accounts for name lookups before rendering a call", () => {
  const bytes = Buffer.from([0x5d, 1, 0x4f, 1, 0, 0x47]);
  const pools = {
    integers: [0],
    unsigned: [0],
    doubles: [Number.NaN],
    strings: ["", "start"],
    qualifiedNames: new Set<number>(),
    names: [null, "start"],
  };
  const limits = { maxStack: 1, locals: 1, scopeLimit: 0 };
  expect(inferAvm2(bytes, pools, new Budget(bytes.length + 4), limits)).toEqual(
    { status: "limited", offset: 0 },
  );
  expect(inferAvm2(bytes, pools, new Budget(bytes.length + 5), limits)).toEqual(
    { status: "limited", offset: 2 },
  );
  expect(inferAvm2(bytes, pools, new Budget(128), limits)).toEqual({
    status: "inferred",
    source: "start();",
  });
});
it.each([
  [true, 0xff, "unsupported"],
  [false, 0xff, "unsupported"],
  [true, 0x03, "malformed"],
  [false, 0x03, "malformed"],
] as const)(
  "keeps both method ranges when the first body is supported = %s, opcode %i is %s",
  (supportedFirst, op, status) => {
    const good = [0x26, 0x48];
    const bad = [op];
    const bodies = supportedFirst ? [good, bad] : [bad, good];
    const abc = traceAbc(bodies[0]!, { secondBody: bodies[1]! });
    const block = inspectAbc(abc, new Budget(4096));
    if (block.status !== "decoded") throw new Error(block.status);
    expect(block.methods).toHaveLength(2);
    for (const [index, method] of block.methods.entries()) {
      const code = bodies[index]!;
      expect(method.method_index).toBe(index);
      expect(
        Array.from(
          abc.subarray(
            method.code_offset,
            method.code_offset + method.code_bytes,
          ),
        ),
      ).toEqual(code);
      expect(method.reconstruction).toEqual(
        code === good
          ? { status: "inferred", source: "return true;" }
          : { status, offset: 0 },
      );
    }
  },
);

const inferBody = (code: number[]) => {
  const abc = inspectAbc(traceAbc(code), new Budget(4096));
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]?.reconstruction;
};

it.each([[], branch(0x10, 3)])(
  "recovers a pair of value returns with an optional unreachable jump %#",
  (...skip) => {
    const body = [
      0x26,
      ...branch(0x12, 3 + skip.length),
      0x2c,
      2,
      0x48,
      ...skip,
      0x2c,
      1,
      0x48,
    ];
    expect(inferBody(body)).toEqual({
      status: "inferred",
      source: 'if (true) {\n  return "hello";\n}\nreturn "trace";',
    });
  },
);

it("accepts a final void epilogue after a returned value", () => {
  expect(inferBody([0x24, 7, 0x48, 0x47])).toEqual({
    status: "inferred",
    source: "return 7;",
  });
});

it("keeps both value exits when the first skips to the final void return", () => {
  const body = [
    0x26,
    ...branch(0x12, 7),
    0x2c,
    2,
    0x48,
    ...branch(0x10, 3),
    0x2c,
    1,
    0x48,
    0x47,
  ];
  expect(inferBody(body)).toEqual({
    status: "inferred",
    source: 'if (true) {\n  return "hello";\n}\nreturn "trace";',
  });
});

it.each([
  [[0x24, 1, 0x48, 0x02, 0x47], "unsupported"],
  [[0x24, 1, 0x48, 0x47, 0x47], "unsupported"],
  [[0x24, 1, 0x48, 0x48], "unsupported"],
  [[0x48, 0x47], "malformed"],
  [[0x26, 0x27, 0x48, 0x47], "unsupported"],
] as const)(
  "requires one result and an exact terminal epilogue %#",
  (code, status) => {
    expect(inferBody([...code])).toMatchObject({ status });
  },
);

it("emits a guard return before the next statement", () => {
  expect(infer([0x27, ...branch(0x11, 1), 0x47, ...call])).toEqual({
    status: "inferred",
    source: 'if (!(false)) {\n  return;\n}\ntrace("hello");',
  });
});

it("closes nested guards without discarding the outer continuation", () => {
  expect(
    infer([0x26, ...branch(0x12, 13), 0x27, ...branch(0x12, 1), 0x47, ...call]),
  ).toEqual({
    status: "inferred",
    source:
      'if (true) {\n  if (false) {\n    return;\n  }\n  trace("hello");\n}',
  });
});

it.each([
  [[0x26, ...branch(0x12, 1), 0x48, 0x47], "malformed"],
  [[0x26, ...branch(0x12, 2), 0x47, 0x02, 0x47], "unsupported"],
  [[0x26, ...branch(0x12, 5), 0x47, ...branch(0x10, 2), 0x47], "malformed"],
  [[0x26, ...branch(0x12, 5), 0x47, ...branch(0x10, -10), 0x47], "unsupported"],
  [[0x26, ...branch(0x12, 5), 0x47, ...branch(0x10, 0), 0x47], "unsupported"],
  [[0x26, ...branch(0x12, 2), 0x27, 0x47, 0x47], "unsupported"],
  [[0x26, ...branch(0x12, 1), 0x47, 0x02], "malformed"],
  [[0x47, 0x02, 0x47], "unsupported"],
] as const)(
  "rejects incomplete or ambiguous return paths %#",
  (body, status) => {
    expect(inferBody([...body])).toMatchObject({ status });
  },
);

it.each([
  [0x0c, "<"],
  [0x0d, "<="],
  [0x0e, ">"],
  [0x0f, ">="],
] as const)(
  "keeps the ordered comparison on the fallthrough path for opcode %i",
  (op, comparison) => {
    expect(infer([0x28, 0x24, 5, ...branch(op, call.length), ...call])).toEqual(
      {
        status: "inferred",
        source: `if ((NaN ${comparison} 5)) {\n  trace("hello");\n}`,
      },
    );
  },
);

it("retains the two return values of a negated range guard", () => {
  const code = [
    0xd0,
    0x24,
    5,
    ...branch(0x0f, 6),
    0xd0,
    0x48,
    ...branch(0x10, 3),
    0x24,
    0,
    0x48,
  ];
  const block = inspectAbc(traceAbc(code), new Budget(4096));
  if (block.status !== "decoded") throw new Error(block.status);
  expect(block.methods[0]?.reconstruction).toEqual({
    status: "inferred",
    source: "if ((this >= 5)) {\n  return this;\n}\nreturn 0;",
  });
});

it.each([
  [[0x27, ...branch(0x0d, 1), 0x02], 1],
  [[0x26, 0x27, ...branch(0x0c, 1), 0x2c, 2], 7],
  [[0x26, 0x27, ...branch(0x0f, -20)], 2],
] as const)("refuses a malformed negated test in case %#", (code, offset) => {
  expect(infer([...code])).toEqual({ status: "malformed", offset });
});

const choice = (n: number, delta?: number) => [
  0x26,
  ...branch(0x12, delta === undefined ? 3 : 7),
  0x24,
  n,
  0x48,
  ...(delta === undefined ? [] : branch(0x10, delta)),
];
const defaultExit = [0x24, 4, 0x48];
it.each([choice(2), choice(2, 0)])(
  "keeps a shared default after two guarded returns %#",
  (...last) => {
    expect(
      inferBody([...choice(1, last.length), ...last, ...defaultExit]),
    ).toEqual({
      status: "inferred",
      source:
        "if (true) {\n  return 1;\n}\nif (true) {\n  return 2;\n}\nreturn 4;",
    });
  },
);
it("keeps a chain of three guards with one default", () => {
  expect(
    inferBody([
      ...choice(1, 24),
      ...choice(2, 12),
      ...choice(3, 0),
      ...defaultExit,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "if (true) {\n  return 1;\n}\nif (true) {\n  return 2;\n}\nif (true) {\n  return 3;\n}\nreturn 4;",
  });
});
it.each([
  [...choice(1, 11), ...choice(2, 0), ...defaultExit],
  [...choice(1, 13), ...choice(2, 0), ...defaultExit],
  [...choice(1, 12), ...choice(2, 1), ...defaultExit],
  [...choice(1, 12), ...choice(2, 3), ...defaultExit],
  [...choice(1, 24), ...choice(2, 11), ...choice(3, 0), ...defaultExit],
  [...choice(1, 0), ...defaultExit],
  [...choice(1, 1), 0x02, ...defaultExit],
  [...choice(1, 8), 0x26, ...branch(0x12, 3), 0x24, 0x48, 0x29, ...defaultExit],
  [
    ...choice(1, 11),
    0x26,
    ...branch(0x12, 6),
    0x26,
    ...branch(0x12, 1),
    0x47,
    ...defaultExit,
  ],
  [...choice(1, 5), ...branch(0x10, 1), 0x09, ...defaultExit],
])(
  "rejects a supposed default without a matching outer return %#",
  (...body) => {
    expect(inferBody(body)).toMatchObject({ status: "unsupported" });
  },
);

it("keeps a guarded catch return inside a shared comparison arm", () => {
  const body = [0xd1, 0x64, 0x41, 0, 0x73, 0x48];
  const handler = [0xd0, 0x30, 0xd2, 0x30, 0x82, 0xd7];
  const end = body.length + 4 + handler.length;
  const head = [
    0xd0,
    0x30,
    0x57,
    0x2a,
    0xd6,
    0x30,
    0x20,
    0x82,
    0xd7,
    0xd1,
    0x2c,
    2,
    ...branch(0x13, 7),
    0xd1,
    0x2c,
    1,
    ...branch(0x14, end),
  ];
  const stop = head.length + body.length;
  const result = inspectAbc(
    traceAbc(
      [...head, ...body, 0x10, handler.length, 0, 0, ...handler, 0x24, 2, 0x48],
      {
        maxScope: 2,
        maxStack: 2,
        locals: 4,
        signature: [1, 0, 0, 0, 2],
        exceptions: [1, head.length, stop, stop + 4, 0, 0],
      },
    ),
    new Budget(8192),
  );
  if (result.status !== "decoded") throw new Error(result.status);
  expect(result.methods[0]?.reconstruction).toEqual({
    status: "inferred",
    source:
      "var local3 = null;\n" +
      'if (((arg1 == "hello") || (arg1 == "trace"))) {\n' +
      "  try {\n" +
      "    return int(AVM2.call(arg1, AVM2.global));\n" +
      "  } catch (caught3:*) {\n" +
      "    local3 = caught3;\n" +
      "  }\n" +
      "}\n" +
      "return 2;",
  });
});

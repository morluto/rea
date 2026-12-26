import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";

const start = [0xd0, 0x30, 0x57, 0x30];
const assign = [0x65, 1, 0xd1, 0x6d, 1];
const close = [0x40, 1, 0x48];
const one = [...start, ...assign, ...close];
const slot = [1, 0, 1, 0, 0];
const second = [2, 0, 2, 0, 0];
const namePool = (a = "x", b = "y", ns = 22, extra: string[] = []) => [
  1,
  1,
  1,
  3 + extra.length,
  ...[a, b, ...extra].flatMap((name) => [
    Buffer.byteLength(name),
    ...Buffer.from(name),
  ]),
  2,
  ns,
  0,
  1,
  3,
  7,
  1,
  1,
  7,
  1,
  2,
];
const read = ({
  body = one,
  signature = [1, 0, 0, 0, 2],
  bodyTraits = [1, ...slot],
  constantPool = namePool(),
  maxStack = 2,
  maxScope = 2,
  initialScope = 0,
  locals = 2,
  budget = new Budget(8192),
} = {}) => {
  const abc = inspectAbc(
    traceAbc(body, {
      signature,
      bodyTraits,
      locals,
      maxStack,
      maxScope,
      initialScope,
      constantPool,
      scriptTable: [0],
      secondBody: [0x60, 1, 0x48],
    }),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};
it("keeps a capture before returning its closure", () => {
  expect(read()).toEqual({
    status: "inferred",
    source: "var x = arg1;\nreturn AVM2.newfunction(1);",
  });
});
it("uses the slot ID and the original write order independently of trait order", () => {
  expect(
    read({
      signature: [2, 0, 0, 0, 0, 2],
      locals: 3,
      bodyTraits: [2, ...second, ...slot],
      body: [
        ...start,
        0x65,
        1,
        0x62,
        2,
        0x6d,
        1,
        0x65,
        1,
        0xd1,
        0x6d,
        2,
        ...close,
      ],
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = arg2;\nvar y = arg1;\nreturn AVM2.newfunction(1);",
  });
});
it("uses a named parameter when the slot and parameter types agree", () => {
  expect(
    read({ signature: [1, 0, 2, 0, 130, 2], bodyTraits: [1, 1, 0, 1, 2, 0] }),
  ).toEqual({
    status: "inferred",
    source: "var x = y;\nreturn AVM2.newfunction(1);",
  });
});
it.each([
  { initialScope: 1, maxScope: 3 },
  { initialScope: 3, maxScope: 5 },
])(
  "keeps the activation capture with initial scope $initialScope and max scope $maxScope",
  ({ initialScope, maxScope }) => {
    expect(read({ initialScope, maxScope })).toEqual({
      status: "inferred",
      source: "var x = arg1;\nreturn AVM2.newfunction(1);",
    });
  },
);
it("rejects an activation capture that leaves room for only one scope push", () => {
  expect(read({ initialScope: 1, maxScope: 2 })).toMatchObject({
    status: "malformed",
  });
});
it.each([
  { signature: [1, 0, 0, 0, 0] },
  { signature: [1, 0, 0, 0, 130, 1] },
  { bodyTraits: [0] },
  { bodyTraits: [1, 1, 6, 1, 0, 0] },
  { bodyTraits: [1, 1, 0, 0, 0, 0] },
  { bodyTraits: [1, 1, 0, 1, 2, 0] },
  { bodyTraits: [1, 1, 0, 1, 0, 1, 1] },
  { constantPool: namePool("x", "y", 5) },
  { constantPool: namePool("x", "x") },
  { constantPool: namePool("bad.name") },
  { constantPool: namePool("arg1") },
  { constantPool: namePool("AVM2") },
  { constantPool: namePool("this") },
  { body: one.with(5, 0) },
  { body: one.with(6, 0xd0) },
  { body: one.with(6, 0x21) },
  { body: one.with(7, 0x61) },
  { body: one.with(8, 2) },
  { body: one.with(8, 2), bodyTraits: [1, ...second] },
  { body: one.with(10, 0) },
  { body: [...one, 0x47] },
  { body: [...start, ...assign, ...assign, ...close] },
  {
    signature: [2, 0, 0, 0, 0, 2],
    locals: 3,
    bodyTraits: [2, ...slot, ...second],
  },
  {
    signature: [2, 0, 0, 0, 0, 2],
    locals: 3,
    bodyTraits: [2, ...slot, ...second],
    body: [...start, ...assign, ...assign, ...close],
  },
])("declines a mismatched or ambiguous activation %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it.each([
  { maxStack: 1 },
  { maxScope: 1 },
  { locals: 1 },
  { body: one.with(10, 2) },
  { body: one.with(6, 0xd2) },
  { body: [...start, ...assign, 0x40, 0x80] },
])("rejects broken activation operands and bounds %#", (options) => {
  expect(read(options)).toMatchObject({ status: "malformed" });
});
it("accounts for captured names and the closure in the text allowance", () => {
  const infer = (budget: Budget) =>
    inferAvm2(
      Buffer.from(one),
      {
        integers: [0],
        unsigned: [0],
        doubles: [NaN],
        strings: [""],
        names: [null],
        qualifiedNames: new Set(),
      },
      budget,
      {
        maxStack: 2,
        scopeLimit: 2,
        locals: 2,
        parameterNames: [null],
        methodCount: 2,
        captures: {
          owner: 0,
          start: 0,
          slots: new Map([[1, { name: "x", type: null }]]),
          parameters: [{ declared_type: null }],
        },
      },
    );
  const budget = new Budget(8192);
  const result = infer(budget);
  expect(result.status).toBe("inferred");
  expect(infer(new Budget(budget.used))).toEqual(result);
  expect(infer(new Budget(budget.used - 1))).toEqual({
    status: "limited",
    offset: 9,
  });
});

it.each([
  [[0x80, 0x80, 0x02], -32768],
  [[0x80, 0x80, 0xfe, 0xff, 0x0f], -32768],
  [[0xff, 0xfe, 0xff, 0xff, 0x0f], -129],
  [[0xff, 0xff, 0xff, 0xff, 0x0f], -1],
  [[0xff, 0xff, 0x01], 32767],
] as const)("keeps the return after a signed short %#", (bytes, value) => {
  expect(read({ body: [0x25, ...bytes, 0x48] })).toEqual({
    status: "inferred",
    source: `return ${value};`,
  });
});

it.each([
  [0x80, 0x80, 0x80, 0x80, 0x04],
  [0xff, 0xff, 0xfd, 0xff, 0x0f],
  [0x80, 0x80, 0xfe, 0xff, 0x10],
  [0xff, 0xff, 0xff, 0xff, 0xff],
])("rejects a wide short without valid sign extension %#", (...bytes) => {
  expect(read({ body: [0x25, ...bytes, 0x48] })).toEqual({
    status: "malformed",
    offset: 5,
  });
});

it("rejects an incomplete sign-extended short", () => {
  expect(read({ body: [0x25, 0x80, 0x80, 0xfe, 0xff] })).toEqual({
    status: "malformed",
    offset: 5,
  });
});

it("rejects a short operand whose upper bits are neither empty nor sign extended", () => {
  expect(read({ body: [0x25, 0x80, 0x80, 0x04, 0x48] })).toEqual({
    status: "malformed",
    offset: 3,
  });
});

it("does not mistake an operand for a new activation", () => {
  expect(read({ body: [0x25, 0x81, 0x57, 0x48] })).toEqual({
    status: "inferred",
    source: "return 11137;",
  });
});
it.each([
  [{ maxStack: 0 }, 0],
  [{ maxStack: 1 }, 6],
  [{ maxScope: 0 }, 1],
  [{ maxScope: 1 }, 3],
] as const)(
  "reports the first stack or scope violation %#",
  (options, offset) => {
    expect(read(options)).toEqual({ status: "malformed", offset });
  },
);

const positions = [0xf1, 2, 0xf0, 0xc1, 1, 0xef, 1, 1, 0, 0xc1, 1];

it("reads debug positions between activation setup and a captured parameter", () => {
  expect(read({ body: [...start, ...positions, ...assign, ...close] })).toEqual(
    read(),
  );
});

it("reads positions between capture instructions without consuming operands", () => {
  const body = [
    ...start,
    0x65,
    1,
    ...positions,
    0xd1,
    ...positions,
    0x6d,
    1,
    ...positions,
    0x40,
    1,
    ...positions,
    0x48,
  ];
  expect(read({ body })).toEqual(read());
  expect(
    read({
      body: [...start, 0x65, ...positions, 1, ...assign.slice(2), ...close],
    }),
  ).toMatchObject({ status: "unsupported" });
});

it.each([
  [0xf1, 3],
  [0xf1, 0],
  [0xf0, 0x80],
  [0xef, 1, 1, 0, 0x80],
])("validates debug records in the capture sequence %#", (...debug) => {
  expect(read({ body: [...start, ...debug] })).toMatchObject({
    status: "malformed",
  });
});

it("still requires the exact slot and a terminal closure return", () => {
  expect(
    read({ body: [...start, ...positions, ...assign.with(1, 0), ...close] }),
  ).toMatchObject({ status: "unsupported" });
  expect(read({ body: [...one, ...positions] })).toMatchObject({
    status: "unsupported",
  });
});

it.each([
  [{ maxStack: 0 }, 0],
  [{ maxScope: 0 }, 1],
  [{ maxScope: 1 }, 3],
  [{ maxStack: 1 }, 6],
] as const)(
  "reports the original byte of the activation limit after debug records %#",
  (options, offset) => {
    expect(read({ ...options, body: [...positions, ...one] })).toEqual({
      status: "malformed",
      offset: positions.length + offset,
    });
  },
);

it("counts debug bytes before the first captured parameter", () => {
  const body = [
    ...positions,
    ...start,
    0x65,
    1,
    ...positions,
    0xd1,
    0x6d,
    1,
    ...close,
  ];
  expect(read({ body, maxStack: 1 })).toEqual({
    status: "malformed",
    offset: 2 * positions.length + 6,
  });
});

it("keeps ordinary method instructions after leading source positions", () => {
  expect(read({ body: [...positions, 0x25, 0x81, 0x57, 0x48] })).toEqual({
    status: "inferred",
    source: "return 11137;",
  });
});

it("keeps a capture when debug positions precede the activation setup", () => {
  expect(read({ body: [...positions, ...one] })).toEqual(read());
});

it("validates debug records before the activation setup", () => {
  expect(read({ body: [0xf1, 0, ...one] })).toMatchObject({
    status: "malformed",
  });
});

it.each([
  [0xf0, 0x80],
  [0xf1, 0, ...one],
])("keeps a broken leading position local to its method %#", (...body) => {
  const abc = inspectAbc(
    traceAbc(body, {
      signature: [1, 0, 0, 0, 2],
      bodyTraits: [1, ...slot],
      locals: 2,
      maxStack: 2,
      maxScope: 2,
      constantPool: namePool(),
      scriptTable: [0],
      secondBody: [0x26, 0x48],
    }),
    new Budget(8192),
  );
  expect(abc).toMatchObject({
    status: "decoded",
    methods: [
      { reconstruction: { status: "malformed" } },
      { reconstruction: { status: "inferred", source: "return true;" } },
    ],
  });
});

const pair = {
  signature: [2, 0, 0, 0, 0, 2],
  locals: 3,
  maxStack: 3,
};
const compute = (...operands: number[]) => [
  ...start,
  0x65,
  1,
  0xd1,
  ...operands,
  0x6d,
  1,
  ...close,
];

it.each([
  [0xc5, "add_i"],
  [0xc6, "subtract_i"],
  [0xc7, "multiply_i"],
] as const)(
  "preserves the order of the operands captured by opcode %i",
  (op, name) => {
    expect(read({ ...pair, body: compute(0xd2, op) })).toEqual({
      status: "inferred",
      source: `var x = AVM2.${name}(arg1, arg2);\nreturn AVM2.newfunction(1);`,
    });
  },
);

it("accepts an integer result in a typed slot with intervening debug records", () => {
  expect(
    read({
      ...pair,
      constantPool: namePool("x", "int"),
      bodyTraits: [1, 1, 0, 1, 2, 0],
      body: compute(0xf0, 2, 0x62, 2, 0xf0, 3, 0xc5, 0xf1, 1),
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = AVM2.add_i(arg1, arg2);\nreturn AVM2.newfunction(1);",
  });
});

it.each([
  { body: compute(0xd2, 0xa0) },
  { body: compute(0xd0, 0xc5) },
  { body: compute(0xd2, 0xc5, 0xc5) },
  { body: compute(0xd2, 0xc5), bodyTraits: [1, 1, 0, 1, 2, 0] },
  { body: compute(0xd3, 0xc6), locals: 4 },
])("declines an unproven activation calculation %#", (options) => {
  expect(read({ ...pair, ...options })).toMatchObject({
    status: "unsupported",
  });
});

it("checks the third stack entry and the second parameter register", () => {
  expect(
    read({ ...pair, maxStack: 2, body: compute(0xf0, 1, 0xd2, 0xc5) }),
  ).toEqual({
    status: "malformed",
    offset: 9,
  });
  expect(read({ ...pair, body: compute(0xd3, 0xc6) })).toMatchObject({
    status: "malformed",
  });
});

const initializer = (...value: number[]) => [
  ...start,
  0x65,
  1,
  ...value,
  0x6d,
  1,
  ...close,
];
const noArgs = { signature: [0, 0, 0, 2], locals: 1 };
const numericPools = (type: string) => [
  2,
  0xac,
  2,
  2,
  0xff,
  0xff,
  0xff,
  0xff,
  15,
  ...namePool("x", type).slice(2),
];
const integerPools = numericPools("int");

it.each([
  [[0x24, 0xff], "-1"],
  [[0x25, 0xff, 0xff, 3], "-1"],
  [[0x25, 0xff, 0xfe, 0xff, 0xff, 0x0f], "-129"],
  [[0x2d, 1], "300"],
  [[0x2e, 1], "4294967295"],
] as const)(
  "keeps an integer initializer in a closure without parameters %#",
  (ops, value) => {
    expect(
      read({
        ...noArgs,
        body: initializer(...ops),
        constantPool: integerPools,
      }),
    ).toEqual({
      status: "inferred",
      source: `var x = ${value};\nreturn AVM2.newfunction(1);`,
    });
  },
);

it("keeps more captured locals than parameters in assignment order", () => {
  expect(
    read({
      body: [
        ...start,
        ...assign,
        ...positions,
        0x65,
        1,
        0x24,
        0,
        0x6d,
        2,
        ...close,
      ],
      bodyTraits: [2, ...second, ...slot],
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = arg1;\nvar y = 0;\nreturn AVM2.newfunction(1);",
  });
});

it.each([
  [[0xd1, 0x24, 1, 0xc5], "add_i(arg1, 1)"],
  [[0x24, 7, 0xd1, 0xc6], "subtract_i(7, arg1)"],
  [[0xd1, ...positions, 0x2d, 1, ...positions, 0xc7], "multiply_i(arg1, 300)"],
] as const)(
  "preserves integer operands in a captured expression %#",
  (ops, value) => {
    expect(
      read({
        body: initializer(...ops),
        constantPool: integerPools,
        maxStack: 3,
        bodyTraits: [1, 1, 0, 1, 2, 0],
      }),
    ).toEqual({
      status: "inferred",
      source: `var x = AVM2.${value};\nreturn AVM2.newfunction(1);`,
    });
  },
);

it("checks the declared type and stack limit of captured integers", () => {
  expect(
    read({
      constantPool: integerPools,
      body: initializer(0x2e, 1),
      bodyTraits: [1, 1, 0, 1, 2, 0],
    }),
  ).toMatchObject({ status: "unsupported" });
  expect(read({ body: initializer(0xd1, 0x24, 1, 0xc5) })).toEqual({
    status: "malformed",
    offset: 7,
  });
});

it.each([
  [0x2d, 0],
  [0x2d, 2],
  [0x2e, 2],
])("validates pool indices in a captured integer %#", (...ops) => {
  expect(
    read({ ...noArgs, constantPool: integerPools, body: initializer(...ops) }),
  ).toMatchObject({ status: "malformed" });
});

const typedSlot = [1, 1, 0, 1, 2, 0];

it.each([
  [0x26, "true"],
  [0x27, "false"],
] as const)("shows the captured Boolean %i", (op, value) => {
  expect(
    read({
      ...noArgs,
      body: initializer(op),
      constantPool: namePool("x", "Boolean"),
      bodyTraits: typedSlot,
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = " + value + ";\nreturn AVM2.newfunction(1);",
  });
});

it.each([1.5, -0, Infinity, -Infinity, NaN])(
  "preserves the captured Number %s",
  (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(value);
    const constantPool = [
      1,
      1,
      2,
      ...bytes,
      ...namePool("x", "Number").slice(3),
    ];
    expect(
      read({
        ...noArgs,
        body: initializer(0x2f, 1),
        constantPool,
        bodyTraits: typedSlot,
      }),
    ).toEqual({
      status: "inferred",
      source:
        "var x = " +
        (Object.is(value, -0) ? "-0" : String(value)) +
        ";\nreturn AVM2.newfunction(1);",
    });
  },
);

it("accepts pushnan before writing a Number slot", () => {
  expect(
    read({
      ...noArgs,
      body: initializer(0x28),
      constantPool: namePool("x", "Number"),
      bodyTraits: typedSlot,
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = NaN;\nreturn AVM2.newfunction(1);",
  });
});

it("quotes captured text between debug records", () => {
  expect(
    read({
      ...noArgs,
      body: initializer(...positions, 0x2c, 3, ...positions),
      constantPool: namePool("x", "String", 22, ['a"\n猫\u2028b']),
      bodyTraits: typedSlot,
    }),
  ).toEqual({
    status: "inferred",
    source: 'var x = "a\\"\\n猫\\u2028b";\nreturn AVM2.newfunction(1);',
  });
});

it("charges escaped initializer bytes before emitting a captured string", () => {
  const budget = new Budget(8192);
  const infer = (limit: Budget) =>
    inferAvm2(
      Buffer.from(initializer(0x2c, 1)),
      {
        integers: [0],
        unsigned: [0],
        doubles: [NaN],
        strings: ["", "\u2028".repeat(32)],
        names: [null],
        qualifiedNames: new Set(),
      },
      limit,
      {
        maxStack: 2,
        scopeLimit: 2,
        locals: 1,
        parameterNames: [],
        methodCount: 2,
        captures: {
          owner: 0,
          start: 0,
          slots: new Map([[1, { name: "x", type: "String" }]]),
          parameters: [],
        },
      },
    );
  const listing = infer(budget);
  expect(listing.status).toBe("inferred");
  expect(infer(new Budget(130))).toEqual({ status: "limited", offset: 4 });
  expect(infer(new Budget(budget.used))).toEqual(listing);
  expect(infer(new Budget(budget.used - 1))).toMatchObject({
    status: "limited",
  });
});

it.each([
  [0x2c, 0],
  [0x2c, 3],
  [0x2f, 0],
  [0x2f, 1],
])("rejects an invalid literal index %#", (...ops) => {
  expect(read({ ...noArgs, body: initializer(...ops) })).toEqual({
    status: "malformed",
    offset: 8,
  });
});

it.each([
  [[0x26], "Number"],
  [[0x28], "int"],
  [[0x2c, 1], "Boolean"],
  [[0x27, 0x24, 1, 0xc5], "int"],
  [[0x24, 1, 0x26, 0xc5], "int"],
] as const)(
  "declines an incompatible captured value or operation %#",
  (ops, type) => {
    expect(
      read({
        ...noArgs,
        body: initializer(...ops),
        maxStack: 3,
        constantPool: namePool("x", type),
        bodyTraits: typedSlot,
      }),
    ).toMatchObject({ status: "unsupported" });
  },
);

it.each([
  [[0x20], null, "null"],
  [[0x20, 0x82], null, "null"],
  [[0x20, ...positions, 0x80, 2], "String", "null"],
  [[0x20, 0x80, 2], "Object", "null"],
  [[0x20, 0x80, 2], "Array", "null"],
  [[0x20, 0x85], "String", "null"],
  [[0x20, 0x89], "Object", "null"],
  [[0x56, 0], "Array", "[]"],
  [[0x55, 0], "Object", "{}"],
  [[0x24, 0], "Number", "0"],
  [[0x25, 0xff, 0xff, 3], "Number", "-1"],
] as const)(
  "keeps closure defaults without parameters %#",
  (ops, type, value) => {
    expect(
      read({
        ...noArgs,
        body: initializer(...ops),
        constantPool: namePool("x", type ?? "y"),
        bodyTraits: type ? typedSlot : [1, ...slot],
      }),
    ).toEqual({
      status: "inferred",
      source: "var x = " + value + ";\nreturn AVM2.newfunction(1);",
    });
  },
);

it.each([
  [[0x20, 0x80, 2], "int"],
  [[0x20, 0x80, 2], "Number"],
  [[0x20, 0x80, 1], "String"],
  [[0x20, 0x85], "Boolean"],
  [[0x20, 0x82], "int"],
  [[0x55, 0], "Array"],
  [[0x56, 0], "Object"],
  [[0x56, 1], "Array"],
  [[0x55, 1], "Object"],
] as const)(
  "declines an unverified default or nonempty collection %#",
  (ops, type) => {
    expect(
      read({
        ...noArgs,
        body: initializer(...ops),
        constantPool: namePool("x", type),
        bodyTraits: typedSlot,
      }),
    ).toMatchObject({ status: "unsupported" });
  },
);

it.each([0, 3])("checks the coercion name at index %i", (id) => {
  expect(
    read({
      ...noArgs,
      body: initializer(0x20, 0x80, id),
      constantPool: namePool("x", "String"),
      bodyTraits: typedSlot,
    }),
  ).toEqual({ status: "malformed", offset: 9 });
});

it("requires the exact declared name for an explicit null coercion", () => {
  expect(
    read({
      ...noArgs,
      body: initializer(0x20, 0x80, 2),
      constantPool: namePool("x", "String"),
    }),
  ).toMatchObject({ status: "unsupported" });
});

it("widens the maximum unsigned constant to a Number without rounding", () => {
  expect(
    read({
      ...noArgs,
      body: initializer(0x2e, 1),
      bodyTraits: typedSlot,
      constantPool: numericPools("Number"),
    }),
  ).toEqual({
    status: "inferred",
    source: "var x = 4294967295;\nreturn AVM2.newfunction(1);",
  });
});

const fractional = (ops: readonly number[], type = "Number", maxStack = 3) => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(0.5);
  return read({
    body: initializer(...ops),
    bodyTraits: typedSlot,
    maxStack,
    signature: [1, 0, 2, 0, 2],
    constantPool: [1, 1, 2, ...bytes, ...namePool("x", type).slice(3)],
  });
};

it.each([
  [[0xd1, 0x2f, 1, 0xa0], "(arg1 + 0.5)"],
  [[0x2f, 1, 0xd1, 0xa1], "(0.5 - arg1)"],
  [[0xd1, ...positions, 0x2f, 1, ...positions, 0xa2], "(arg1 * 0.5)"],
  [[0xd1, 0x24, 2, 0xa3], "(arg1 / 2)"],
  [[0x24, 7, 0x2f, 1, 0xa4], "(7 % 0.5)"],
] as const)(
  "keeps numeric captured operands in bytecode order %#",
  (ops, value) => {
    expect(fractional(ops)).toEqual({
      status: "inferred",
      source: "var x = " + value + ";\nreturn AVM2.newfunction(1);",
    });
  },
);

it("preserves the integer opcode for an explicitly integer computation", () => {
  expect(fractional([0xd1, 0x24, 2, 0xc7])).toEqual({
    status: "inferred",
    source: "var x = AVM2.multiply_i(arg1, 2);\nreturn AVM2.newfunction(1);",
  });
});
it.each(["String", "Boolean", "Array"])(
  "declines a %s parameter in a numeric capture",
  (type) => {
    expect(fractional([0xd1, 0x2f, 1, 0xa0], type)).toMatchObject({
      status: "unsupported",
    });
  },
);
it("does not assume an untyped addition is numeric", () => {
  expect(
    read({ body: initializer(0xd1, 0x24, 1, 0xa0), maxStack: 3 }),
  ).toMatchObject({ status: "unsupported" });
});
it("checks the second operand before showing a floating-point operation", () => {
  expect(fractional([0xd1, 0x2f, 1, 0xa2], "Number", 2)).toEqual({
    status: "malformed",
    offset: 7,
  });
  expect(fractional([0xd1, 0x2f, 2, 0xa2])).toEqual({
    status: "malformed",
    offset: 9,
  });
  expect(fractional([0x2f, 1, ...positions, 0xd1, 0xa2], "Number", 2)).toEqual({
    status: "malformed",
    offset: 8 + positions.length,
  });
});
it("keeps the result distinct from a narrowed integer", () => {
  expect(fractional([0xd1, 0x2f, 1, 0xa2], "int")).toMatchObject({
    status: "unsupported",
  });
  expect(fractional([0xd1, 0x2f, 1, 0xa5])).toMatchObject({
    status: "unsupported",
  });
});
it("distinguishes integer multiplication of a double from ordinary multiplication", () => {
  expect(fractional([0xd1, 0x2f, 1, 0xc7])).toEqual({
    status: "inferred",
    source: "var x = AVM2.multiply_i(arg1, 0.5);\nreturn AVM2.newfunction(1);",
  });
});
it("preserves NaN in a subtraction", () => {
  expect(fractional([0x28, 0xd1, 0xa1])).toEqual({
    status: "inferred",
    source: "var x = (NaN - arg1);\nreturn AVM2.newfunction(1);",
  });
});
it("keeps a string concatenation captured from parameter text", () => {
  expect(
    read({
      signature: [1, 0, 2, 0, 2],
      body: initializer(0xd1, 0x2c, 3, 0xa0),
      maxStack: 3,
      constantPool: namePool("x", "String", 22, ["-x"]),
      bodyTraits: typedSlot,
    }),
  ).toEqual({
    status: "inferred",
    source: 'var x = (arg1 + "-x");\nreturn AVM2.newfunction(1);',
  });
});

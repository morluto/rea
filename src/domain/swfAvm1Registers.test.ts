import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const read = (index: number) => [0x96, 2, 0, 4, index];
const literal = (word: string) => [
  0x96,
  word.length + 2,
  0,
  0,
  ...Buffer.from(word),
  0,
];
const fn = (
  count: number,
  flags: number,
  args: readonly (readonly [number, string])[],
  body: number[],
  name = "f",
) => {
  const header = [
    ...Buffer.from(name),
    0,
    args.length,
    0,
    count,
    flags & 255,
    flags >> 8,
    ...args.flatMap(([slot, param]) => [slot, ...Buffer.from(param), 0]),
    body.length,
    0,
  ];
  return [0x8e, header.length, 0, ...header, ...body];
};
const infer = (code: number[]) =>
  inferAvm1(Buffer.from([...code, 0]), 7, new Budget(8192));

it("reads parameters from their assigned registers and from the activation object", () => {
  const body = [...read(3), ...literal("y"), 0x1c, 0x47, 0x3e];
  expect(
    infer(
      fn(
        3,
        0x41,
        [
          [3, "x"],
          [0, "y"],
        ],
        body,
      ),
    ),
  ).toEqual({
    status: "inferred",
    source: "var f = function(x, y) {\n  return (x + y);\n};",
  });
});

it("numbers preloads in player order and skips absent ones", () => {
  const body = [
    ...read(1),
    ...literal("label"),
    0x4e,
    0x26,
    ...read(2),
    0x26,
    ...read(3),
    0x26,
    ...read(4),
    0x26,
    ...read(5),
    0x26,
  ];
  expect(infer(fn(5, 0x1c5, [], body))).toEqual({
    status: "inferred",
    source:
      'var f = function() {\n  trace((this)["label"]);\n  trace(arguments);\n  trace(_root);\n  trace(_parent);\n  trace(_global);\n};',
  });
});

it("carries bindings into branches and isolates adjacent and nested function bodies", () => {
  const arm = [...read(1), 0x26];
  const branch = [...read(1), 0x9d, 2, 0, arm.length, 0, ...arm];
  const inner = fn(1, 0, [[1, "b"]], [...read(1), 0x3e], "g");
  const outer = fn(
    1,
    0x2a,
    [[1, "a"]],
    [...branch, ...inner, ...read(1), 0x3e],
  );
  expect(infer(outer)).toEqual({
    status: "inferred",
    source:
      "var f = function(a) {\n  if (!(a)) {\n    trace(a);\n  }\n  var g = function(b) {\n    return b;\n  };\n  return a;\n};",
  });
  expect(infer([...outer, ...read(1), 0x26])).toMatchObject({
    status: "unsupported",
  });
  expect(infer(fn(1, 0, [[1, "x"]], fn(1, 0, [], arm, "g")))).toMatchObject({
    status: "unsupported",
  });
});

it("labels a register argument with a stripped name by position", () => {
  expect(infer(fn(3, 0, [[3, ""]], [...read(3), 0x3e]))).toMatchObject({
    source: "var f = function(arg1) {\n  return arg1;\n};",
  });
});

it.each([
  [fn(1, 0, [[2, "x"]], []), "malformed"],
  [fn(1, 1, [[1, "x"]], []), "malformed"],
  [
    fn(
      1,
      0,
      [
        [1, "x"],
        [1, "y"],
      ],
      [],
    ),
    "malformed",
  ],
  [fn(1, 3, [], []), "malformed"],
  [fn(1, 0x41, [], []), "malformed"],
  [fn(1, 0, [[1, "x"]], [0x96, 1, 0, 4]), "malformed"],
  [fn(1, 0x200, [], []), "unsupported"],
  [fn(1, 0, [], [...read(1), 0x3e]), "unsupported"],
  [fn(1, 0, [[1, "x"]], [...literal("x"), 0x1c, 0x3e]), "unsupported"],
  [fn(1, 0, [[1, "x"]], [...literal("x"), ...read(1), 0x1d]), "unsupported"],
  [fn(1, 2, [], [...literal("this"), 0x1c, 0x3e]), "unsupported"],
  [fn(1, 4, [[0, "arguments"]], []), "unsupported"],
  [fn(1, 16, [], [...read(1), 0x3e]), "unsupported"],
] as const)(
  "does not infer inconsistent or untracked register state %#",
  (code, status) => {
    expect(infer([...code])).toMatchObject({ status });
  },
);

it("does not manufacture a closure over a parameter stored only in a register", () => {
  const getX = [...literal("x"), 0x1c, 0x3e];
  const outer = (nested: number[]) => infer(fn(1, 0, [[1, "x"]], nested));
  expect(outer(fn(0, 0, [], getX, "g"))).toMatchObject({
    status: "unsupported",
  });
  expect(outer(fn(0, 0, [[0, "x"]], getX, "g"))).toMatchObject({
    status: "inferred",
  });
});

it.each(["undefined", "NaN", "Infinity", "trace", "play", "stop"])(
  "declines a register parameter that shadows printed %s",
  (name) => {
    expect(infer(fn(1, 0, [[1, name]], [...read(1), 0x26]))).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each([
  [0x40, "_root"],
  [0x80, "_parent"],
  [0x100, "_global"],
] as const)(
  "keeps preloaded register %i distinct from enclosing names",
  (flag, name) => {
    const inner = fn(1, flag, [], [...read(1), 0x3e], "");
    for (const slot of [0, 1])
      expect(infer(fn(1, 0, [[slot, name]], [...inner, 0x3e]))).toMatchObject({
        status: "unsupported",
      });
    expect(
      infer(
        fn(
          1,
          0,
          [],
          [...literal(name), ...literal("value"), 0x3c, ...inner, 0x3e],
        ),
      ),
    ).toMatchObject({ status: "unsupported" });
    expect(infer(fn(1, 0, [], [...inner, 0x3e]))).toMatchObject({
      source: `var f = function() {\n  return function() {\n    return ${name};\n  };\n};`,
    });
  },
);

it("refuses a named function shadowing a nested global preload", () => {
  expect(infer(fn(1, 0x100, [], [...read(1), 0x3e], "_global"))).toMatchObject({
    status: "unsupported",
  });
});

it("still reads ordinary global paths by name", () => {
  expect(
    infer([...literal("_root"), 0x1c, ...literal("score"), 0x4e, 0x26]),
  ).toMatchObject({ source: 'trace((_root)["score"]);' });
});

const store = (slot: number) => [0x87, 1, 0, slot];
const counting = (test: number[]) => {
  const back = -(test.length + 11);
  return [
    ...test,
    0x9d,
    2,
    0,
    6,
    0,
    0x07,
    0x99,
    2,
    0,
    back & 255,
    (back >> 8) & 255,
  ];
};
const lessThanFive = [0x96, 5, 0, 7, 5, 0, 0, 0, 0x48, 0x12];
it("repeats a register write on every evaluation of a loop test", () => {
  const test = [...read(1), 0x50, ...store(1), ...lessThanFive];
  expect(
    infer(fn(1, 0, [[1, "x"]], [6, ...counting(test), ...read(1), 0x3e])),
  ).toEqual({
    status: "inferred",
    source:
      "var f = function(x) {\n  play();\n  while (true) {\n    x++;\n    if (!((x < 5))) { break; }\n    stop();\n  }\n  return x;\n};",
  });
});
it("keeps chained stores in order inside an empty loop", () => {
  const test = [...read(1), 0x50, ...store(1), ...store(2)];
  const back = -(test.length + 10);
  const body = [
    ...test,
    0x9d,
    2,
    0,
    5,
    0,
    0x99,
    2,
    0,
    back & 255,
    (back >> 8) & 255,
    ...read(2),
    0x3e,
  ];
  expect(infer(fn(2, 0, [[1, "x"]], body))).toMatchObject({
    source:
      "var f = function(x) {\n  while (true) {\n    x++;\n    var register2 = x;\n    if (register2) { break; }\n  }\n  return register2;\n};",
  });
});
it("leaves a discarded store before the loop outside its test", () => {
  const test = [...read(1), ...lessThanFive];
  expect(
    infer(
      fn(
        1,
        0,
        [[1, "x"]],
        [...read(1), 0x50, ...store(1), 0x17, ...counting(test)],
      ),
    ),
  ).toMatchObject({
    source:
      "var f = function(x) {\n  x++;\n  while ((x < 5)) {\n    stop();\n  }\n};",
  });
});

it("keeps the saved value available after a register write", () => {
  expect(
    infer(
      fn(
        2,
        0,
        [[1, "x"]],
        [
          ...read(1),
          0x50,
          ...store(2),
          0x17,
          ...read(2),
          0x26,
          ...read(2),
          ...store(1),
          0x3e,
        ],
      ),
    ),
  ).toEqual({
    status: "inferred",
    source:
      "var f = function(x) {\n  var register2 = (x - (-1));\n  trace(register2);\n  x = register2;\n  return x;\n};",
  });
});
it("keeps a parameter named Number out of numeric coercion", () => {
  expect(
    infer(
      fn(
        2,
        0,
        [
          [1, "x"],
          [2, "Number"],
        ],
        [...read(1), 0x50, 0x3e],
      ),
    ),
  ).toEqual({
    status: "inferred",
    source: "var f = function(x, Number) {\n  return (x - (-1));\n};",
  });
});

it("evaluates the expression just once and updates the existing register", () => {
  expect(
    infer(
      fn(
        2,
        0,
        [],
        [
          ...literal("first"),
          ...store(2),
          0x26,
          ...literal("next"),
          ...store(2),
          0x17,
          ...read(2),
          0x3e,
        ],
      ),
    ),
  ).toMatchObject({
    source:
      'var f = function() {\n  var register2 = "first";\n  trace(register2);\n  register2 = "next";\n  return register2;\n};',
  });
});
it("records an explicit parameter self-assignment", () => {
  expect(
    infer(fn(1, 0, [[1, "x"]], [...read(1), ...store(1), 0x3e])),
  ).toMatchObject({
    source: "var f = function(x) {\n  x = x;\n  return x;\n};",
  });
});
it.each([
  [...literal("register2"), 0x1c, 0x26, ...literal("x"), ...store(2), 0x17],
  [...literal("x"), ...store(2), 0x17, ...literal("register2"), 0x1c, 0x26],
  [
    ...fn(0, 0, [], [...literal("register2"), 0x1c, 0x3e], "nested"),
    ...literal("x"),
    ...store(2),
    0x17,
  ],
  [
    ...literal("x"),
    ...store(2),
    0x17,
    ...fn(0, 0, [], [...literal("register2"), 0x1c, 0x3e], "nested"),
  ],
])("does not turn a name lookup into a register read %#", (...body) => {
  expect(infer(fn(2, 0, [], body))).toMatchObject({ status: "unsupported" });
});
it("protects parameters, captured names and timeline registers when a pool already names the slot", () => {
  const pool = [0x88, 12, 0, 1, 0, ...Buffer.from("register2"), 0];
  const save = [...literal("x"), ...store(2), 0x17];
  const capture = fn(1, 0, [], [...literal("register2_"), 0x1c, 0x3e], "inner");
  expect(
    infer([...pool, ...fn(2, 0, [], [...save, ...read(2), 0x3e])]),
  ).toMatchObject({
    source: expect.stringContaining(
      'var register2_ = "x";\n  return register2_;',
    ),
  });
  for (const actions of [
    fn(2, 0, [[1, "register2_"]], save),
    fn(2, 0, [], [...save, ...capture]),
    fn(2, 0, [], [...capture, ...save]),
    [...save, ...literal("register2"), 0x1c, 0x26],
  ])
    expect(infer([...pool, ...actions]).status).toBe("unsupported");
});

it("protects parameter bindings and preloads from synthetic names", () => {
  const write = [...literal("x"), ...store(1), 0x17];
  expect(infer(fn(2, 0, [[0, "register1"]], write))).toMatchObject({
    status: "unsupported",
  });
  expect(infer(fn(2, 0, [[2, "register1"]], write))).toMatchObject({
    status: "unsupported",
  });
  for (const flags of [1, 4, 16, 64, 128, 256])
    expect(infer(fn(2, flags, [], write))).toMatchObject({
      status: "unsupported",
    });
});
it.each([
  [0x87, 0, 0],
  [0x87, 2, 0, 1, 1],
  [...store(1)],
  [...literal("x"), ...store(3), 0x17],
])("rejects a malformed register write %#", (...body) => {
  expect(infer(fn(2, 0, [], body))).toMatchObject({ status: "malformed" });
});
it("declines conditional initialization but keeps updates of an existing slot", () => {
  const write = [...literal("x"), ...store(2), 0x17];
  const branch = [0x96, 2, 0, 5, 1, 0x9d, 2, 0, write.length, 0, ...write];
  expect(infer(fn(2, 0, [], branch))).toMatchObject({ status: "unsupported" });
  expect(
    infer(fn(2, 0, [], [...write, ...branch, ...read(2), 0x3e])),
  ).toMatchObject({ status: "inferred" });
});
it.each([5, 6, 7])(
  "tracks all four action-list registers in SWF %i",
  (version) => {
    const actions = [0, 1, 2, 3].flatMap((i) => [
      ...literal("x"),
      ...store(i),
      0x17,
      ...read(i),
      0x26,
    ]);
    expect(
      inferAvm1(Buffer.from([...actions, 0]), version, new Budget(8192)),
    ).toEqual({
      status: "inferred",
      source: [0, 1, 2, 3]
        .map((i) => `var register${i} = "x";\ntrace(register${i});`)
        .join("\n"),
    });
  },
);
it("reuses the stored expression on the stack and updates an existing slot", () => {
  expect(
    infer([
      ...literal("x"),
      0x1c,
      ...store(0),
      0x26,
      ...literal("next"),
      ...store(0),
      0x17,
      ...read(0),
      0x26,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      'var register0 = x;\ntrace(register0);\nregister0 = "next";\ntrace(register0);',
  });
});
it("does not borrow action-list values in a function or a later script", () => {
  const write = [...literal("x"), ...store(1), 0x17];
  expect(infer(write)).toMatchObject({ status: "inferred" });
  expect(infer([...read(1), 0x26])).toMatchObject({ status: "unsupported" });
  expect(infer([...write, ...fn(1, 0, [], [...read(1), 0x3e])])).toMatchObject({
    status: "unsupported",
  });
  expect(
    infer([
      ...write,
      ...fn(1, 0, [[1, "label"]], [...read(1), 0x3e]),
      ...read(1),
      0x26,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      'var register1 = "x";\nvar f = function(label) {\n  return label;\n};\ntrace(register1);',
  });
});
it("declines name collisions on either side of the first script store", () => {
  const write = [...literal("x"), ...store(0), 0x17];
  const name = [...literal("register0"), 0x1c, 0x26];
  for (const use of [name, fn(1, 0, [], name)]) {
    expect(infer([...write, ...use])).toMatchObject({ status: "unsupported" });
    expect(infer([...use, ...write])).toMatchObject({ status: "unsupported" });
  }
});
it("does not let a timeline property replace a saved register or vice versa", () => {
  const save = [...literal("saved"), ...store(0), 0x17];
  const key = [...literal("this"), 0x1c, ...literal("register0")];
  const none = [0x96, 5, 0, 7, 0, 0, 0, 0];
  for (const use of [
    [...key, ...literal("field"), 0x4f],
    [...key, 0x4e, 0x26],
    [...key, 0x3a, 0x17],
    [...none, ...key, 0x52, 0x17],
    [...none, ...key, 0x53, 0x17],
    [...literal("_root"), 0x1c, ...literal("field"), 0x1c, 0x4e, 0x26],
    fn(1, 0, [], [...key, 0x4e, 0x3e]),
  ]) {
    for (const code of [
      [...save, ...use],
      [...use, ...save],
    ]) {
      expect(infer([...code, ...read(0), 0x26])).toMatchObject({
        status: "unsupported",
      });
    }
  }
});
it("reserves only matching timeline names and follows the movie's case rules", () => {
  const save = [...literal("saved"), ...store(0), 0x17];
  const field = (name: string) => [
    ...literal("_root"),
    0x1c,
    ...literal(name),
    0x4e,
    0x26,
  ];
  const use = field("REGISTER0");
  expect(infer([...save, ...use])).toMatchObject({ status: "inferred" });
  expect(infer([...save, ...field("register1")])).toMatchObject({
    status: "inferred",
  });
  expect(
    inferAvm1(Buffer.from([...save, ...use, 0]), 6, new Budget(8192)),
  ).toMatchObject({ status: "unsupported" });
  expect(
    infer(
      fn(
        2,
        0,
        [],
        [...literal("local"), ...store(1), 0x17, ...field("register1")],
      ),
    ),
  ).toMatchObject({ status: "inferred" });
});
it("checks the spelling of register names using the movie version", () => {
  const write = [...literal("x"), ...store(0), 0x17];
  const use = [...literal("Register0"), 0x1c, 0x26];
  for (const code of [
    [...write, ...use],
    [...use, ...write],
  ]) {
    expect(
      inferAvm1(Buffer.from([...code, 0]), 6, new Budget(8192)),
    ).toMatchObject({ status: "unsupported" });
    expect(infer(code)).toMatchObject({ status: "inferred" });
  }
});
it("respects script version, register count and return boundaries", () => {
  const write = [...literal("x"), ...store(0), 0x17];
  expect(
    inferAvm1(Buffer.from([...write, 0]), 4, new Budget(8192)),
  ).toMatchObject({ status: "unsupported" });
  expect(infer([...literal("x"), ...store(4), 0x17])).toMatchObject({
    status: "malformed",
  });
  expect(infer([...write, ...read(0), 0x3e])).toMatchObject({
    status: "unsupported",
  });
});
it.each([
  [6, 0],
  [6, 2],
  [7, 0],
  [8, 0],
])("keeps a SWF %i function store in local register %i", (version, slot) => {
  const code = [
    ...literal("outside"),
    ...store(0),
    0x17,
    ...fn(
      4,
      0,
      [],
      [...literal("inside"), ...store(slot), 0x17, ...read(slot), 0x3e],
    ),
    ...read(0),
    0x26,
    0,
  ];
  expect(inferAvm1(Buffer.from(code), version, new Budget(8192))).toEqual({
    status: "inferred",
    source: [
      'var register0 = "outside";',
      "var f = function() {",
      `  var register${slot} = "inside";`,
      `  return register${slot};`,
      "};",
      "trace(register0);",
    ].join("\n"),
  });
});
it("keeps zero distinct from parameter declarations without an assigned slot", () => {
  expect(
    infer(
      fn(2, 0, [[0, "label"]], [...literal("label"), 0x1c, ...store(0), 0x3e]),
    ),
  ).toEqual({
    status: "inferred",
    source:
      "var f = function(label) {\n  var register0 = label;\n  return register0;\n};",
  });
});
it("requires a local register bank and a preceding assignment", () => {
  const write = [...literal("x"), ...store(0), 0x17];
  expect(infer(fn(0, 0, [], write))).toMatchObject({ status: "unsupported" });
  expect(infer([...write, ...fn(2, 0, [], [...read(0), 0x3e])])).toMatchObject({
    status: "unsupported",
  });
  expect(
    inferAvm1(Buffer.from([...fn(2, 0, [], write), 0]), 5, new Budget(8192)),
  ).toMatchObject({ status: "unsupported" });
});
it("distinguishes overlapping tests from a jump outside the function", () => {
  const code = (distance: number) =>
    fn(
      2,
      0,
      [],
      [
        ...literal("ready"),
        ...store(0),
        0x17,
        ...read(0),
        0x9d,
        2,
        0,
        11,
        0,
        ...read(0),
        0x9d,
        2,
        0,
        distance,
        0,
        6,
        7,
      ],
    );
  expect(infer(code(2))).toMatchObject({ status: "unsupported" });
  expect(infer(code(3))).toMatchObject({ status: "malformed" });
});
it.each([0, 1])(
  "does not hide a SWF 6 parameter in slot %i behind a generated local",
  (slot) => {
    const value = slot ? read(slot) : [...literal("Register2"), 0x1c];
    const code = fn(
      2,
      0,
      [[slot, "Register2"]],
      [...literal("saved"), ...store(2), 0x17, ...value, 0x3e],
    );
    expect(
      inferAvm1(Buffer.from([...code, 0]), 6, new Budget(8192)),
    ).toMatchObject({ status: "unsupported" });
    expect(infer(code)).toEqual({
      status: "inferred",
      source:
        'var f = function(Register2) {\n  var register2 = "saved";\n  return Register2;\n};',
    });
  },
);

it("distinguishes an inner jump crossing the outer arm from a jump outside the function", () => {
  const code = (distance: number) =>
    fn(
      1,
      0,
      [[1, "ready"]],
      [
        ...read(1),
        0x9d,
        2,
        0,
        16,
        0,
        ...read(1),
        0x9d,
        2,
        0,
        5,
        0,
        0x99,
        2,
        0,
        distance,
        0,
        6,
        7,
      ],
    );
  expect(infer(code(2))).toMatchObject({ status: "unsupported" });
  expect(infer(code(3))).toMatchObject({ status: "malformed" });
});

it("leaves pending operands opaque", () => {
  const write = [...literal("x"), ...store(1), 0x17];
  expect(infer(fn(2, 0, [], [...literal("y"), ...write, 0x26]))).toMatchObject({
    status: "unsupported",
  });
});

it("declines deletion through the name of a register-only argument", () => {
  expect(
    infer(fn(1, 0, [[1, "key"]], [...literal("key"), 0x3b, 0x3e])),
  ).toMatchObject({ status: "unsupported" });
});

it("preserves function locals declared without a value", () => {
  const body = [...literal("item"), 0x41, ...literal("item"), 0x1c, 0x3e];
  expect(infer(fn(1, 0, [], body))).toEqual({
    status: "inferred",
    source: "var f = function() {\n  var item;\n  return item;\n};",
  });
  expect(infer(fn(1, 0, [[1, "item"]], body))).toMatchObject({
    status: "unsupported",
  });
});

const protect = (
  index = 2,
  caught = [...read(index), 0x26],
  cleanup = [7],
  guarded = [...read(1), 0x2a],
) => [
  0x8f,
  8,
  0,
  7,
  guarded.length,
  0,
  caught.length,
  0,
  cleanup.length,
  0,
  index,
  ...guarded,
  ...caught,
  ...cleanup,
];
const catchBody = (body: number[], param = "msg") =>
  fn(3, 0, [[1, param]], body, "show");
const returning = [...read(1), 0x3e];

it("binds an unused register for the catch and restores the enclosing scope", () => {
  expect(infer(catchBody([...protect(), ...returning]))).toEqual({
    status: "inferred",
    source:
      "var show = function(msg) {\n  try {\n    throw msg;\n  } catch (caught2) {\n    trace(caught2);\n  } finally {\n    stop();\n  }\n  return msg;\n};",
  });
});
it("binds a catch to the final allocated register", () => {
  expect(infer(catchBody(protect(3)))).toEqual({
    status: "inferred",
    source:
      "var show = function(msg) {\n  try {\n    throw msg;\n  } catch (caught3) {\n    trace(caught3);\n  } finally {\n    stop();\n  }\n};",
  });
});
it.each([1, 255])(
  "accepts the last free register in a frame of size %i",
  (count) => {
    const body = protect(
      count,
      [...read(count), 0x26],
      [7],
      [...literal("error"), 0x2a],
    );
    expect(infer(fn(count, 0, [], body))).toMatchObject({
      status: "inferred",
      source: expect.stringContaining(
        `catch (caught${count}) {\n    trace(caught${count});`,
      ),
    });
  },
);
it("keeps the exception available inside a conditional rethrow", () => {
  const body = [...read(1), 0x9d, 2, 0, 6, 0, ...read(2), 0x2a];
  expect(infer(catchBody(protect(2, body)))).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "if (!(msg)) {\n      throw caught2;\n    }",
    ),
  });
});
it("allows another handler to reuse the register after the catch", () => {
  const abc = infer(catchBody([...protect(), ...protect()]));
  if (abc.status !== "inferred") throw new Error(abc.status);
  expect(abc.source.split("catch (caught2)")).toHaveLength(3);
});
it("keeps an assignment and its read within the handler", () => {
  const body = [...read(1), ...store(2), 0x17, ...read(2), 0x26];
  expect(infer(catchBody(protect(2, body)))).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("caught2 = msg;\n    trace(caught2);"),
  });
});
it("permits an independent declaration after the handler", () => {
  expect(
    infer(
      catchBody([
        ...protect(),
        ...read(1),
        ...store(2),
        0x17,
        ...read(2),
        0x3e,
      ]),
    ),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "var register2 = msg;\n  return register2;",
    ),
  });
});
it.each([
  protect(),
  catchBody(protect(0)),
  catchBody(protect(1)),
  catchBody(protect(4)),
  fn(
    3,
    0,
    [
      [1, "msg"],
      [3, "item"],
    ],
    protect(3),
  ),
  catchBody([...read(1), ...store(3), 0x17, ...protect(3)]),
  catchBody([...protect(3), ...read(3), 0x3e]),
  fn(3, 1, [], protect(1)),
  catchBody([...read(1), ...store(2), 0x17, ...protect()]),
  catchBody(protect(), "caught2"),
  catchBody(protect(2, [...literal("caught2"), 0x1c, 0x26])),
  catchBody(protect(2, [...read(2), 0x26], [...read(2), 0x26])),
  catchBody([...protect(), ...read(2), 0x3e]),
  catchBody(protect(2, protect())),
  catchBody(protect(2, fn(3, 0, [], [...read(2), 0x3e], "inner"))),
])("declines an ambiguous or escaping catch register %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});
it("rejects a register catch with an oversized header", () => {
  const action = protect();
  action[1] = 9;
  action.splice(11, 0, 0);
  expect(infer(catchBody(action))).toEqual({ status: "malformed", offset: 20 });
});
it("charges register catches to the enclosing output budget", () => {
  const code = Buffer.from([...catchBody(protect()), 0]);
  const budget = new Budget(8192);
  const result = inferAvm1(code, 7, budget);
  expect(result.status).toBe("inferred");
  expect(inferAvm1(code, 7, new Budget(budget.used))).toEqual(result);
  expect(inferAvm1(code, 7, new Budget(budget.used - 1))).toMatchObject({
    status: "limited",
  });
});

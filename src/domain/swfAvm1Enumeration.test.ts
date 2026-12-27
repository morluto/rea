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

const dispatch = [
  ...slot(1),
  0x87,
  1,
  0,
  0,
  ...push(7, 1, 0, 0, 0),
  0x66,
  ...jump(5, 0x9d),
  ...jump(6),
  6,
  ...jump(0),
];

it.each([6, 7, 8])(
  "releases a switch selector before the next key loop in SWF %i",
  (version) => {
    expect(infer([...dispatch, ...enumerate(trace("k")), 7], version)).toEqual({
      status: "inferred",
      source: [
        "var f = function(v) {",
        "  var register0 = v;",
        "  switch (register0) {",
        "    case 1:",
        "      play();",
        "      break;",
        "  }",
        "  for (var k in v) {",
        "    trace(k);",
        "  }",
        "  stop();",
        "};",
      ].join("\n"),
    });
  },
);

it("requires a fresh store before reading the selector slot again", () => {
  const read = [...slot(0), 0x26];
  for (const body of [
    enumerate(read),
    [...enumerate([]), ...read],
    [...enumerate([]), ...enumerate([]), ...read],
    [...enumerate([...slot(1), 0x87, 1, 0, 0, 0x17]), ...read],
  ])
    expect(infer([...dispatch, ...body]).status).toBe("unsupported");
  const code = [...dispatch, ...enumerate([]), ...dispatch, ...read];
  const result = infer(code);
  expect(result.status).toBe("inferred");
  if (result.status === "inferred") {
    expect(result.source.match(/var register0/gu)).toHaveLength(1);
    expect(result.source).toContain("for (var k in v) {}\n  register0 = v;");
    expect(result.source).toContain("trace(register0);");
  }
});

it("keeps the selector live until a key loop takes the slot", () => {
  const read = [...slot(0), 0x26];
  expect(infer([...dispatch, ...read])).toMatchObject({
    source: expect.stringContaining("trace(register0);"),
  });
  for (const code of [
    [...dispatch, 6, ...enumerate([])],
    [...dispatch, ...slot(1), 0x87, 1, 0, 0, 0x17, ...enumerate([])],
    [...dispatch, ...enumerate([], declare("register0"))],
    [...dispatch, ...enumerate(trace("register0"))],
    [...dispatch, ...enumerate([]), ...trace("register0")],
  ])
    expect(infer(code).status).toBe("unsupported");
});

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

const keyRegister = (index: number) => [...slot(0), 0x87, 1, 0, index, 0x17];
const showSlot = (index: number) => [...slot(index), 0x26];

it.each([6, 7, 8])(
  "reads a key stored in the last local register in SWF %i",
  (version) => {
    expect(
      infer([...enumerate(showSlot(5), keyRegister(5)), 7], version),
    ).toEqual({
      status: "inferred",
      source: [
        "var f = function(v) {",
        "  for (var register5 in v) {",
        "    trace(register5);",
        "  }",
        "  stop();",
        "};",
      ].join("\n"),
    });
  },
);

const poolName = (name: string) => {
  const text = [...Buffer.from(name), 0];
  return [0x88, text.length + 2, 0, 1, 0, ...text];
};
const storeTwo = [...push(7, 1, 0, 0, 0), 0x87, 1, 0, 2, 0x17];
const pooledKey = [...push(8, 0, 4, 0), 0x3c];
const showKey = [...push(8, 0), 0x1c, 0x26];

it.each([
  [6, "Register2", "register2_"],
  [7, "Register2", "register2"],
  [8, "register2", "register2_"],
] as const)(
  "keeps pooled names separate from function registers in SWF %i",
  (version, name, temporary) => {
    const loop = enumerate([...showKey, ...showSlot(2)], pooledKey);
    const body = [...poolName(name), ...storeTwo, ...loop, ...showSlot(2)];
    expect(infer(body, version)).toEqual({
      status: "inferred",
      source: [
        "var f = function(v) {",
        "  var " + temporary + " = 1;",
        "  for (var " + name + " in v) {",
        "    trace(" + name + ");",
        "    trace(" + temporary + ");",
        "  }",
        "  trace(" + temporary + ");",
        "};",
      ].join("\n"),
    });
  },
);

it("keeps a register name when the constant pool changes", () => {
  const body = [
    ...poolName("register2"),
    ...storeTwo,
    ...poolName("k"),
    ...storeTwo,
    ...showSlot(2),
  ];
  expect(infer(body)).toMatchObject({
    source: expect.stringContaining(
      "var register2_ = 1;\n  register2_ = 1;\n  trace(register2_);",
    ),
  });
});

it("protects the alternate name on either side of a register write", () => {
  const names = poolName("register2");
  for (const body of [
    [...trace("register2_"), ...storeTwo],
    [...storeTwo, ...trace("register2_")],
    enumerate(trace("register2_"), keyRegister(2)),
  ])
    expect(infer([...names, ...body]).status).toBe("unsupported");
  expect(infer([...names, ...storeTwo, ...trace("REGISTER2_")], 6).status).toBe(
    "unsupported",
  );
});

it("preserves a key slot initialized before an empty loop", () => {
  const init = [...push(0, 120, 0), 0x87, 1, 0, 2, 0x17];
  expect(
    infer([...init, ...enumerate([], keyRegister(2)), ...showSlot(2)]),
  ).toMatchObject({
    source: expect.stringContaining(
      'var register2 = "x";\n  for (register2 in v) {}\n  trace(register2);',
    ),
  });
});

it("assigns the key to a parameter without redeclaring it", () => {
  expect(infer(enumerate(showSlot(1), keyRegister(1)))).toMatchObject({
    source: expect.stringContaining("for (v in v) {\n    trace(v);"),
  });
});

it("reuses a key slot and keeps a distinct inner key through a break", () => {
  const inner = enumerate(
    [...showSlot(3), ...jump(5)],
    keyRegister(3),
    0,
    drain,
  );
  const outer = enumerate([...inner, ...showSlot(2)], keyRegister(2));
  expect(infer([...outer, ...enumerate([], keyRegister(2))])).toMatchObject({
    source: expect.stringContaining(
      [
        "for (var register2 in v) {",
        "    for (var register3 in v) {",
        "      trace(register3);",
        "      break;",
        "    }",
        "    trace(register2);",
        "  }",
        "  for (var register2 in v) {}",
      ].join("\n"),
    ),
  });
});

it("rejects aliases and reads of keys that a zero-trip loop need not assign", () => {
  const loop = enumerate([], keyRegister(2));
  for (const code of [
    [...loop, ...showSlot(2)],
    [...trace("register2"), ...loop],
    [...loop, ...trace("register2")],
    enumerate(trace("register2"), keyRegister(2)),
  ])
    expect(infer(code).status).toBe("unsupported");
  expect(infer([...loop, ...trace("Register2")], 6).status).toBe("unsupported");
  expect(infer([...loop, ...trace("Register2")], 7).status).toBe("inferred");
});

it("requires an exact key copy, discard and valid destination", () => {
  for (const assignment of [
    keyRegister(0),
    [...slot(1), 0x87, 1, 0, 2, 0x17],
    [...slot(0), 0x87, 2, 0, 2, 0x17],
    [...slot(0), 0x87, 1, 0, 2, 0x26],
    [...slot(0), 0x87, 1, 0, 2],
    [...slot(0), 0x87],
  ])
    expect(infer(enumerate([], assignment)).status).toBe("unsupported");
  expect(infer(enumerate([], keyRegister(6))).status).toBe("malformed");
});

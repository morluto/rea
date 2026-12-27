import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";

const read = (
  code: number[],
  {
    kind = 9,
    ns = 22,
    uri = "",
    name = "draw",
    members = [1],
    index = 1,
    nameIndex = 2,
    parameter = "",
    second = false,
    firstName = "",
    locals = 2,
    budget = new Budget(4096),
  } = {},
) => {
  const strings = parameter ? [uri, name, parameter] : [uri, name];
  const firstNameIndex = firstName ? strings.push(firstName) : 2;
  const pool = [
    1,
    1,
    1,
    strings.length + 1,
    ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
    3,
    ns,
    1,
    22,
    0,
    2,
    members.length,
    ...members,
    second ? 3 : 2,
    ...(second ? [7, 2, firstNameIndex] : []),
    kind,
    nameIndex,
    index,
  ];
  return inspectAbc(
    traceAbc(code, {
      constantPool: pool,
      maxStack: 3,
      signature: parameter ? [1, 1, 1, 0, 0x80, 3] : [1, 1, 1, 0, 0],
      locals,
    }),
    budget,
  );
};
const method = (...args: Parameters<typeof read>) => {
  const abc = read(...args);
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!;
};
it("keeps the name of an unambiguous public multiname in declarations and code", () => {
  expect(method([0xd1, 0x46, 1, 0, 0x48])).toMatchObject({
    parameters: [{ name: null, declared_type: "draw" }],
    return_type: "draw",
    reconstruction: { status: "inferred", source: "return (arg1).draw();" },
  });
});
it("resolves a matching scope lookup using the same public set", () => {
  expect(method([0x5d, 1, 0x66, 1, 0x48]).reconstruction).toEqual({
    status: "inferred",
    source: "return draw;",
  });
});
it("keeps a package reference qualified in a declaration and lexical lookup", () => {
  expect(
    method([0x60, 1, 0x48], { uri: "game.ui", name: "Widget" }),
  ).toMatchObject({
    return_type: "game.ui.Widget",
    reconstruction: { status: "inferred", source: "return game.ui.Widget;" },
  });
});
it.each([
  { kind: 14 },
  { ns: 5 },
  { ns: 8 },
  { ns: 23 },
  { members: [1, 2] },
  { members: [0] },
  { members: [] },
  { index: 0 },
  { nameIndex: 0 },
])("leaves ambiguous multinames unresolved in %j", (options) => {
  expect(method([0x60, 1, 0x48], options)).toMatchObject({
    return_type: null,
    reconstruction: { status: "unsupported", offset: 0 },
  });
});
it.each([{ index: 2 }, { members: [1, 3] }, { nameIndex: 3 }])(
  "checks indices even when a multiname is not used in code %j",
  (options) => {
    expect(read([0x47], options)).toMatchObject({ status: "malformed" });
  },
);
it.each([
  { name: "a.b" },
  { name: "a.b", uri: "pkg" },
  { name: "class" },
  { uri: "bad-name" },
])("does not turn an invalid component into a path %j", (options) => {
  expect(method([0x60, 1, 0x48], options).reconstruction).toMatchObject({
    status: "unsupported",
  });
});
it("does not treat an explicit namespace as an object path", () => {
  expect(
    method([0xd1, 0x66, 1, 0x48], { uri: "game.ui" }).reconstruction,
  ).toEqual({ status: "unsupported", offset: 1 });
});

const lookup = { members: [1, 2], ns: 5 };
const get = [0xd1, 0x66, 1, 0x48];

it("keeps the multiname index without resolving the declaration or choosing a namespace", () => {
  expect(method(get, lookup)).toMatchObject({
    parameters: [{ name: null, declared_type: null }],
    return_type: null,
    reconstruction: {
      status: "inferred",
      source: 'return AVM2.getproperty(arg1, 1, "draw");',
    },
  });
});

it.each([{}, lookup])(
  "keeps a descendant search distinct from a child read for %j",
  (options) => {
    expect(method([0xd1, 0x59, 1, 0x48], options).reconstruction).toEqual({
      status: "inferred",
      source: 'return AVM2.getdescendants(arg1, 1, "draw");',
    });
    expect(
      method([0xd1, 0x59, 1, 0x59, 2, 0x48], {
        ...options,
        second: true,
        parameter: "data",
        firstName: "section",
        name: "item",
      }).reconstruction,
    ).toEqual({
      status: "inferred",
      source:
        'return AVM2.getdescendants(AVM2.getdescendants(data, 1, "section"), 2, "item");',
    });
    expect(method([0x59, 1, 0x48], options).reconstruction).toEqual({
      status: "malformed",
      offset: 0,
    });
  },
);

it("keeps a descendant lookup on the stack for the filter test", () => {
  expect(
    method([0xd1, 0x59, 2, 0x78, 0x48], {
      ...lookup,
      second: true,
      name: 'a."b',
    }).reconstruction,
  ).toEqual({
    status: "inferred",
    source: 'return AVM2.checkfilter(AVM2.getdescendants(arg1, 2, "a.\\"b"));',
  });
});

it.each([
  { nameIndex: 0 },
  { members: [0, 1] },
  { members: [] },
  { uri: "game.ui" },
  { name: "game.item" },
  { parameter: "AVM2" },
])("declines an ambiguous descendant name or notation for %j", (options) => {
  expect(method([0xd1, 0x59, 1, 0x48], options).reconstruction).toEqual({
    status: "unsupported",
    offset: 1,
  });
});

it("does not turn a scope search into a descendant receiver", () => {
  expect(method([0x5d, 1, 0x59, 1, 0x48], lookup).reconstruction).toEqual({
    status: "unsupported",
    offset: 2,
  });
});

it("distinguishes the name and set indices and quotes the local name", () => {
  expect(
    method([0xd1, 0x66, 2, 0x48], {
      ...lookup,
      name: 'a."b',
      second: true,
    }).reconstruction,
  ).toEqual({
    status: "inferred",
    source: 'return AVM2.getproperty(arg1, 2, "a.\\"b");',
  });
});

it.each([
  { kind: 14, members: [0, 1] },
  { members: [0, 1] },
  { members: [1, 0] },
  { nameIndex: 0 },
  { parameter: "AVM2" },
])("keeps an unprintable set lookup opaque %j", (options) => {
  expect(method(get, { ...lookup, ...options }).reconstruction).toEqual({
    status: "unsupported",
    offset: 1,
  });
});

it.each([
  { op: 0x66, methodName: "getproperty" },
  { op: 0x59, methodName: "getdescendants" },
  { op: 0x6a, methodName: "deleteproperty" },
])(
  "retains the attribute name and pool index for $methodName",
  ({ op, methodName }) => {
    const code = [0xd1, op, 1, 0x48];
    for (const options of [{}, lookup]) {
      expect(method(code, { ...options, kind: 14 })).toMatchObject({
        return_type: null,
        parameters: [{ declared_type: null }],
        reconstruction: {
          status: "inferred",
          source: `return AVM2.${methodName}(arg1, AVM2.attribute(1, "draw"));`,
        },
      });
    }
    expect(
      method(code, { ...lookup, kind: 14, name: 'a."b' }).reconstruction,
    ).toEqual({
      status: "inferred",
      source: `return AVM2.${methodName}(arg1, AVM2.attribute(1, "a.\\"b"));`,
    });
    expect(method([op, 1, 0x48], { kind: 14 }).reconstruction).toEqual({
      status: "malformed",
      offset: 0,
    });
    expect(
      method(code, { kind: 14, parameter: "AVM2" }).reconstruction,
    ).toEqual({ status: "unsupported", offset: 1 });
  },
);

it.each([
  [0xd1, 0x59, 0],
  [0xd1, 0x59, 2],
  [0xd1, 0x66, 0],
  [0xd1, 0x66, 2],
])("validates attribute name operands %#", (...code) => {
  expect(method([...code, 0x48], { kind: 14 }).reconstruction).toEqual({
    status: "malformed",
    offset: 1,
  });
});

it.each([
  [0xd1, 0x59, 1, 0x48],
  [0xd1, 0x66, 1, 0x48],
  [0xd1, 0x6a, 1, 0x48],
  [0xd1, 0x26, 0x61, 1, 0x47],
])(
  "keeps wildcard attributes and null namespace sets unresolved %#",
  (...code) => {
    for (const options of [
      { nameIndex: 0 },
      { members: [] },
      { members: [0, 1] },
      { index: 0 },
    ]) {
      expect(method(code, { ...options, kind: 14 }).reconstruction).toEqual({
        status: "unsupported",
        offset: code.length - 3,
      });
    }
  },
);

it("writes the selected attribute without losing its namespace set", () => {
  const options = { ...lookup, kind: 14 };
  expect(method([0xd1, 0x26, 0x61, 1, 0x47], options).reconstruction).toEqual({
    status: "inferred",
    source: 'AVM2.setproperty(arg1, AVM2.attribute(1, "draw"), true);',
  });
  expect(method([0xd1, 0x61, 1, 0x47], options).reconstruction).toEqual({
    status: "malformed",
    offset: 1,
  });
});

it("leaves attribute values on the stack for the next operation", () => {
  expect(
    method([0xd1, 0x59, 1, 0x78, 0x48], { kind: 14 }).reconstruction,
  ).toEqual({
    status: "inferred",
    source:
      'return AVM2.checkfilter(AVM2.getdescendants(arg1, AVM2.attribute(1, "draw")));',
  });
});

it("distinguishes an attribute from a field with the same spelling", () => {
  const options = { ...lookup, kind: 14, second: true };
  expect(method([0xd1, 0x66, 2, 0x48], options).reconstruction).toEqual({
    status: "inferred",
    source: 'return AVM2.getproperty(arg1, AVM2.attribute(2, "draw"));',
  });
  expect(method([0xd1, 0x66, 1, 0x48], options).reconstruction).toEqual({
    status: "inferred",
    source: "return (arg1).draw;",
  });
});

it("requires a receiver on a namespace-set read", () => {
  expect(method([0x66, 1, 0x48], lookup).reconstruction).toEqual({
    status: "malformed",
    offset: 0,
  });
});

it.each([
  [
    [0x5d, 1, 0x66, 1, 0x48],
    'return AVM2.getproperty(AVM2.findpropstrict(1), 1, "draw");',
  ],
  [
    [0x5e, 1, 0xd1, 0x61, 1, 0x47],
    'AVM2.setproperty(AVM2.findproperty(1), 1, "draw", arg1);',
  ],
  [
    [0x5e, 1, 0x20, 0x68, 1, 0x47],
    'AVM2.initproperty(AVM2.findproperty(1), 1, "draw", null);',
  ],
  [
    [0x5d, 1, 0xd1, 0x46, 1, 1, 0x48],
    'return AVM2.callproperty(AVM2.findpropstrict(1), 1, "draw", arg1);',
  ],
  [
    [0x5d, 1, 0x4f, 1, 0, 0x47],
    'AVM2.callpropvoid(AVM2.findpropstrict(1), 1, "draw");',
  ],
  [
    [0x5d, 1, 0x4a, 1, 0, 0x48],
    'return AVM2.constructprop(AVM2.findpropstrict(1), 1, "draw");',
  ],
] as const)(
  "preserves the scope search as the property receiver %#",
  (code, source) => {
    expect(method([...code], lookup)).toMatchObject({
      return_type: null,
      reconstruction: { status: "inferred", source },
    });
    expect(
      method([...code], { ...lookup, parameter: "AVM2" }).reconstruction,
    ).toMatchObject({ status: "unsupported" });
  },
);

it("keeps nested lookups distinct from a built-in conversion", () => {
  const code = [0x5d, 2, 0x5d, 2, 0xd1, 0x46, 2, 1, 0x46, 2, 1, 0x48];
  expect(
    method(code, { ...lookup, second: true, name: "Number" }).reconstruction,
  ).toEqual({
    status: "inferred",
    source:
      'return AVM2.callproperty(AVM2.findpropstrict(2), 2, "Number", AVM2.callproperty(AVM2.findpropstrict(2), 2, "Number", arg1));',
  });
});

it.each([
  [0x5d, 2, 0x66, 1, 0x48],
  [0x5d, 1, 0x46, 2, 0, 0x48],
  [0x5e, 2, 0x20, 0x61, 1, 0x47],
  [0x5d, 2, 0x48],
  [0x5d, 2, 0x6a, 2, 0x48],
  [0xd1, 0x5d, 2, 0x66, 2, 0xb3, 0x48],
  [0x60, 2, 0x48],
])("declines a mismatched or unresolved use of a scope %#", (...code) => {
  expect(
    method(code, { ...lookup, second: true }).reconstruction,
  ).toMatchObject({ status: "unsupported" });
});

it("charges non-ASCII public name lookups by their UTF-8 bytes", () => {
  const options = { kind: 7, nameIndex: 2, index: 2 };
  const ascii = new Budget(4096);
  expect(
    method([0x47], { ...options, name: "abc", budget: ascii }).reconstruction,
  ).toEqual({ status: "inferred", source: "" });
  const unicode = new Budget(4096);
  expect(
    method([0x47], { ...options, name: "名", budget: unicode }).reconstruction,
  ).toEqual({ status: "inferred", source: "" });
  expect(unicode.used).toBe(ascii.used);
  expect(
    method([0x47], {
      ...options,
      name: "名",
      budget: new Budget(ascii.used - 1),
    }).reconstruction,
  ).toMatchObject({ status: "limited" });
});

it("charges the lookup and escaped label against the reconstruction budget", () => {
  const budget = new Budget(4096);
  const options = { ...lookup, name: "one\ntwo\u2028" };
  expect(method(get, { ...options, budget }).reconstruction).toEqual({
    status: "inferred",
    source: 'return AVM2.getproperty(arg1, 1, "one\\ntwo\\u2028");',
  });
  expect(
    method(get, { ...options, budget: new Budget(budget.used - 1) })
      .reconstruction,
  ).toMatchObject({
    status: "limited",
  });
});

it.each([
  [[0xd1, 0x46, 1, 0, 0x48], 'return AVM2.callproperty(arg1, 1, "draw");'],
  [
    [0xd1, 0x24, 1, 0x24, 2, 0x46, 1, 2, 0x48],
    'return AVM2.callproperty(arg1, 1, "draw", 1, 2);',
  ],
  [[0xd1, 0x24, 1, 0x4f, 1, 1, 0x47], 'AVM2.callpropvoid(arg1, 1, "draw", 1);'],
  [[0xd1, 0x46, 1, 0, 0x29, 0x47], 'AVM2.callproperty(arg1, 1, "draw");'],
  [
    [0xd1, 0x24, 7, 0x4a, 1, 1, 0x48],
    'return AVM2.constructprop(arg1, 1, "draw", 7);',
  ],
  [[0xd1, 0x26, 0x61, 1, 0x47], 'AVM2.setproperty(arg1, 1, "draw", true);'],
  [[0xd1, 0x20, 0x68, 1, 0x47], 'AVM2.initproperty(arg1, 1, "draw", null);'],
  [[0xd1, 0x6a, 1, 0x48], 'return AVM2.deleteproperty(arg1, 1, "draw");'],
  [[0xd1, 0x6a, 1, 0x29, 0x47], 'AVM2.deleteproperty(arg1, 1, "draw");'],
] as const)(
  "preserves the namespace search and operand order in %j",
  (code, source) => {
    expect(method([...code], lookup).reconstruction).toEqual({
      status: "inferred",
      source,
    });
    expect(
      method([...code], { ...lookup, parameter: "AVM2" }).reconstruction,
    ).toMatchObject({ status: "unsupported" });
  },
);

it.each([
  [[0xd1, 0x46, 1, 1, 0x48], 1],
  [[0x4f, 1, 0, 0x47], 0],
  [[0xd1, 0x4a, 1, 1, 0x48], 1],
  [[0x20, 0x61, 1, 0x47], 1],
  [[0x68, 1, 0x47], 0],
  [[0x6a, 1, 0x48], 0],
] as const)("requires each operand in %j", (code, offset) => {
  expect(method([...code], lookup).reconstruction).toEqual({
    status: "malformed",
    offset,
  });
});

it("keeps the receiver call before the argument read and uses it only once", () => {
  const code = [0xd1, 0x46, 1, 0, 0xd1, 0x66, 1, 0x46, 1, 1, 0x48];
  expect(method(code, lookup).reconstruction).toEqual({
    status: "inferred",
    source:
      'return AVM2.callproperty(AVM2.callproperty(arg1, 1, "draw"), 1, "draw", AVM2.getproperty(arg1, 1, "draw"));',
  });
});

it("saves the found receiver exactly once before copying an assignment", () => {
  const code = [0x5e, 1, 0xd1, 0x2a, 0xd6, 0x61, 1, 0xd2, 0x48];
  expect(
    method([...code.slice(0, -2), 0x48], { ...lookup, locals: 3 })
      .reconstruction,
  ).toEqual({ status: "malformed", offset: 7 });
  expect(method(code, { ...lookup, locals: 3 }).reconstruction).toEqual({
    status: "inferred",
    source:
      'var target3 = AVM2.findproperty(1);\nvar local2 = arg1;\nAVM2.setproperty(target3, 1, "draw", local2);\nreturn local2;',
  });
});

it("charges the rendered scope search and the quoted name", () => {
  const budget = new Budget(4096);
  const code = [0x5d, 1, 0x66, 1, 0x48];
  const options = { ...lookup, name: 'a."b' };
  expect(method(code, { ...options, budget }).reconstruction).toEqual({
    status: "inferred",
    source: 'return AVM2.getproperty(AVM2.findpropstrict(1), 1, "a.\\"b");',
  });
  expect(
    method(code, { ...options, budget: new Budget(budget.used - 1) })
      .reconstruction,
  ).toMatchObject({ status: "limited" });
});

const privateField = (code: number[], budget = new Budget(4096)) => {
  const abc = inspectAbc(
    traceAbc(code, {
      constantPool: [
        1,
        1,
        1,
        3,
        3,
        ...Buffer.from("Box"),
        3,
        ...Buffer.from('a"b'),
        3,
        5,
        1,
        5,
        1,
        1,
        4,
        7,
        1,
        2,
        7,
        2,
        2,
        7,
        1,
        2,
      ],
    }),
    budget,
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

it("distinguishes private namespace entries even when their URIs match", () => {
  expect(privateField([0x60, 1, 0x60, 2, 0xac, 0x48])).toEqual({
    status: "inferred",
    source:
      'return (AVM2.getlex(AVM2.privateName(1, 1, "a\\"b")) === AVM2.getlex(AVM2.privateName(2, 2, "a\\"b")));',
  });
});

it("identifies two private names that share the same namespace entry", () => {
  expect(privateField([0x60, 1, 0x60, 3, 0xac, 0x48])).toEqual({
    status: "inferred",
    source:
      'return (AVM2.getlex(AVM2.privateName(1, 1, "a\\"b")) === AVM2.getlex(AVM2.privateName(3, 1, "a\\"b")));',
  });
});

it("keeps a matching private receiver and assignment together", () => {
  expect(privateField([0x5e, 2, 0x26, 0x61, 2, 0x47])).toEqual({
    status: "inferred",
    source:
      'AVM2.setproperty(AVM2.findproperty(2), AVM2.privateName(2, 2, "a\\"b"), true);',
  });
});

it.each([
  [0x5d, 1, 0x66, 2, 0x48],
  [0x5d, 1, 0x66, 3, 0x48],
  [0xd0, 0x80, 1, 0x48],
])("declines mismatched private accesses and private types %#", (...code) => {
  expect(privateField(code).status).toBe("unsupported");
});

it("reserves the AVM2 name and charges quoted private labels", () => {
  const code = [0x60, 1, 0x48];
  const budget = new Budget(4096);
  expect(privateField(code, budget).status).toBe("inferred");
  expect(privateField(code, new Budget(budget.used - 1)).status).toBe(
    "limited",
  );
  expect(
    method(code, { kind: 7, nameIndex: 1, index: 2, ns: 5, parameter: "AVM2" })
      .reconstruction.status,
  ).toBe("unsupported");
});

it.each([
  [0x5e, 0x61, "findproperty", "setproperty"],
  [0x5d, 0x68, "findpropstrict", "initproperty"],
] as const)(
  "keeps the value before receiver lookup %#",
  (lookup, write, find, store) => {
    const code = [0xd0, 0x46, 1, 0, lookup, 2, 0x2b, write, 2, 0x47];
    const budget = new Budget(4096);
    expect(privateField(code, budget)).toEqual({
      status: "inferred",
      source: [
        'var operand6_0 = AVM2.callproperty(this, AVM2.privateName(1, 1, "a\\"b"));',
        `AVM2.${store}(AVM2.${find}(2), AVM2.privateName(2, 2, "a\\"b"), operand6_0);`,
      ].join("\n"),
    });
    expect(privateField(code, new Budget(budget.used - 1)).status).toBe(
      "limited",
    );
  },
);

it("saves the local before a namespace search and checks the temporary name", () => {
  const code = [0xd1, 0x5e, 1, 0x2b, 0x61, 1, 0x47];
  expect(method(code, lookup).reconstruction).toEqual({
    status: "inferred",
    source:
      'var operand3_0 = arg1;\nAVM2.setproperty(AVM2.findproperty(1), 1, "draw", operand3_0);',
  });
  expect(
    method(code, { ...lookup, parameter: "operand3_0" }).reconstruction.status,
  ).toBe("unsupported");
});

it.each([
  [0xd0, 0x5e, 2, 0x2b, 0x61, 1, 0x47],
  [0xd0, 0x5e, 2, 0x2b, 0x02, 0x61, 2, 0x47],
  [0xd0, 0x5e, 2, 0x2b, 0x4f, 2, 1, 0x47],
  [0x5e, 1, 0x5e, 2, 0x2b, 0x61, 2, 0x47],
  [0x26, 0x12, 6, 0, 0, 0xd0, 0x5e, 2, 0x2b, 0x61, 2, 0x47],
])("declines an ambiguous or nonadjacent receiver swap %#", (...code) => {
  expect(privateField(code).status).toBe("unsupported");
});

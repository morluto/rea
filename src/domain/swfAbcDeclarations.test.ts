import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const prefix = [0xd0, 0x30, 0x64];
const create = [
  ...prefix,
  0x60,
  2,
  0x30,
  0x60,
  2,
  0x58,
  0,
  0x1d,
  0x68,
  1,
  0x47,
];
const extend = [...prefix, 0x20, 0x58, 0, 0x68, 1, 0x47];
const exported = [1, 2, 1, 1, 4, 1, 0];
const read = (
  code = create,
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
  names = ["model", "Catalog", "Base", "Labels", "Keyed"],
  budget = new Budget(8192),
) => {
  const abc = inspectAbc(
    traceAbc(code, {
      withClass: true,
      scriptTable: exported,
      bodyIndex: 2,
      maxScope: 2,
      instanceHeader: [1, 2, 3, 2, 3, 4],
      constantPool: [
        1,
        1,
        1,
        names.length + 1,
        ...names.flatMap((name) => [name.length, ...Buffer.from(name)]),
        2,
        22,
        1,
        1,
        5,
        ...[2, 3, 4, 5].flatMap((name) => [7, 1, name]),
      ],
      ...options,
    }),
    budget,
  );
  if (abc.status === "limited") return abc;
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
it.each([
  [
    create,
    [1, 2, 3, 2, 3, 4],
    "final class model.Catalog extends model.Base implements model.Labels, model.Keyed",
  ],
  [create, [1, 2, 0, 0], "dynamic class model.Catalog extends model.Base"],
  [create, [1, 2, 1, 0], "class model.Catalog extends model.Base"],
  [extend, [1, 0, 5, 0], "interface model.Catalog"],
  [
    extend,
    [1, 0, 5, 2, 3, 4],
    "interface model.Catalog extends model.Labels, model.Keyed",
  ],
] as const)(
  "reconstructs a complete export for %s %s",
  (code, instanceHeader, source) => {
    expect(
      read([...code], { instanceHeader, maxScope: code === extend ? 1 : 2 }),
    ).toEqual({ status: "inferred", source });
  },
);
it.each([
  [create, [1, 2, 1, 0]],
  [extend, [1, 0, 5, 0]],
] as const)(
  "keeps a class or interface export after file and line records %#",
  (code, instanceHeader) => {
    const options = { instanceHeader };
    const source = read(code, options);
    expect(source.status).toBe("inferred");
    expect(read(code.toSpliced(2, 0, 0xf1, 2, 0xf0, 0x81, 1), options)).toEqual(
      source,
    );
  },
);

const ascPrefix = [0xd0, 0x30, 0x65, 0];
const ascClass = [
  ...ascPrefix,
  0x60,
  2,
  0x2a,
  0x30,
  0x58,
  0,
  0x1d,
  0x68,
  1,
  0x47,
];

it("uses a single lookup when ASC duplicates the base for the class scope", () => {
  expect(read(ascClass, { maxStack: 3 })).toEqual(read(create));
  expect(
    read(ascClass.toSpliced(2, 0, 0xf1, 1, 0xf0, 3), { maxStack: 3 }),
  ).toEqual(read(create));
});

it("recognizes scope zero for an exported interface", () => {
  const options = { instanceHeader: [1, 0, 5, 0], maxScope: 1 };
  expect(read([...ascPrefix, ...extend.slice(3)], options)).toEqual(
    read(extend, options),
  );
});

it.each([
  ascClass.with(3, 1),
  ascClass.with(5, 3),
  ascClass.with(6, 0x20),
  ascClass.with(7, 0x1c),
  ascClass.with(9, 1),
  ascClass.with(12, 2),
])("declines an unverified ASC class export %#", (...code) => {
  expect(read(code, { maxStack: 3 }).status).not.toBe("inferred");
});

it("declines scope zero when the script inherits a scope", () => {
  expect(
    read(ascClass, { maxStack: 3, initialScope: 1, maxScope: 3 }).status,
  ).toBe("unsupported");
});

it("charges the extra stack entry for the duplicated base", () => {
  expect(read(ascClass, { maxStack: 2 })).toEqual({
    status: "malformed",
    offset: 6,
  });
});

it("reports a missing scope operand at its byte boundary", () => {
  expect(read(ascPrefix.slice(0, 3))).toEqual({
    status: "malformed",
    offset: 3,
  });
});

it("recognizes a local debug record before the exported class", () => {
  expect(read(create.toSpliced(2, 0, 0xef, 1, 2, 0, 0xac, 2))).toEqual(
    read(create),
  );
});

it("keeps the byte position of class setup after debug records", () => {
  expect(
    read(create.toSpliced(2, 0, 0xf1, 2, 0xf0, 1), { maxScope: 1 }),
  ).toEqual({
    status: "malformed",
    offset: 7,
  });
});

it.each([
  [[0xd0, 0x30, 0xf0, 0x80], 4],
  [create.toSpliced(2, 0, 0xf1, 0), 4],
  [create.toSpliced(2, 0, 0xf1, 6), 4],
] as const)(
  "checks the position record before the export %#",
  (code, offset) => {
    expect(read([...code])).toEqual({ status: "malformed", offset });
  },
);

it("does not skip an executable instruction mixed with debug records", () => {
  expect(read(create.toSpliced(2, 0, 0xf1, 1, 0x26, 0xf0, 2)).status).not.toBe(
    "inferred",
  );
});

it.each([true, false])(
  "resolves an interface multiname with a separate QName present %s",
  (alias) => {
    const words = ["Catalog", "Base", "Labels"];
    expect(
      read(create, {
        instanceHeader: [1, 2, 1, 1, alias ? 4 : 3],
        constantPool: [
          1,
          1,
          1,
          4,
          ...words.flatMap((name) => [name.length, ...Buffer.from(name)]),
          2,
          22,
          0,
          2,
          1,
          1,
          alias ? 5 : 4,
          7,
          1,
          1,
          7,
          1,
          2,
          ...(alias ? [7, 1, 3] : []),
          9,
          3,
          1,
        ],
      }),
    ).toEqual({
      status: "inferred",
      source: "class Catalog extends Base implements Labels",
    });
  },
);
it("keeps a colliding custom namespace opaque", () => {
  expect(
    read(create, {
      instanceHeader: [1, 2, 1, 0],
      constantPool: [
        1,
        1,
        1,
        3,
        7,
        ...Buffer.from("Catalog"),
        4,
        ...Buffer.from("Base"),
        3,
        22,
        0,
        8,
        0,
        1,
        4,
        7,
        1,
        1,
        7,
        1,
        2,
        7,
        2,
        1,
      ],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("keeps an unresolved explicit base distinct from an interface with none", () => {
  expect(
    read(extend, {
      instanceHeader: [1, 2, 5, 0],
      constantPool: [
        1,
        1,
        1,
        2,
        7,
        ...Buffer.from("Catalog"),
        2,
        22,
        0,
        1,
        3,
        7,
        1,
        1,
        17,
      ],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("leaves an unknown class flag opaque", () => {
  expect(read(create, { instanceHeader: [1, 2, 17, 0] })).toMatchObject({
    status: "unsupported",
  });
});
it("reports a truncated class operand at its byte boundary", () => {
  expect(read([...create.slice(0, 9), 0x80])).toEqual({
    status: "malformed",
    offset: 10,
  });
});
it("leaves unrelated script bodies to the method reader", () => {
  expect(read([0x24, 2, 0x48])).toEqual({
    status: "inferred",
    source: "return 2;",
  });
});
it("reads a variable length name reference", () => {
  expect(read([...create.slice(0, -2), 0x81, 0, 0x47])).toMatchObject({
    status: "inferred",
  });
});
it.each([
  [...create.slice(0, -2), 2, 0x47],
  [...create.slice(0, 7), 3, ...create.slice(8)],
  [...create.slice(0, 9), 1, ...create.slice(10)],
  [...create.slice(0, -1), 0x24, 1, 0x29, 0x47],
  [...create, 0x47],
  extend,
])("keeps unmatched opcodes or operands opaque", (...code) => {
  expect(read(code)).toMatchObject({ status: "unsupported" });
});
it.each([
  { scriptTable: [1, 2, 0] },
  { scriptTable: [1, 2, 1, 2, 4, 1, 0] },
  { scriptTable: [2, ...exported.slice(1), 2, 0] },
  { scriptTable: [1, 2, 2, 1, 4, 1, 0, 3, 0, 2, 0, 0] },
  { instanceHeader: [1, 3, 1, 0] },
  { instanceHeader: [1, 2, 1, 1, 0] },
  { instanceHeader: [1, 2, 1, 2, 3, 3] },
  { instanceHeader: [1, 2, 2, 0] },
  { instanceHeader: [1, 2, 5, 0] },
])("requires an unambiguous class and script record %j", (options) => {
  expect(read(create, options)).toMatchObject({ status: "unsupported" });
});
it.each(["a.b", "class", "bad name", "Base"])(
  "declines an ambiguous or invalid name %s",
  (name) => {
    expect(
      read(create, {}, ["model", name, "Base", "Labels", "Keyed"]),
    ).toMatchObject({ status: "unsupported" });
  },
);
it.each([{ locals: 0 }, { maxStack: 1 }, { maxScope: 1 }])(
  "checks method limits %j",
  (options) => {
    expect(read(create, options)).toMatchObject({ status: "malformed" });
  },
);
it("charges expansions to the shared budget", () => {
  expect(
    read(
      create,
      {},
      ["a".repeat(100), "Catalog", "Base", "Labels", "Keyed"],
      new Budget(2500),
    ),
  ).toMatchObject({ status: "limited" });
});

const declaration = create.slice(0, -1);
const fieldNames = ["", "Catalog", "Base", "label", "ready"];
const ordinary = { instanceHeader: [1, 2, 1, 0] };
const initialize = [0x60, 1, 0x2c, 5, 0x68, 3];

it("continues past debug records between the class export and the first assignment", () => {
  const withDebug = [
    ...declaration,
    0xf0,
    0x80,
    2,
    0xef,
    1,
    2,
    0,
    0xac,
    2,
    ...initialize,
    0x47,
  ];
  const expected = read(
    [...declaration, ...initialize, 0x47],
    ordinary,
    fieldNames,
  );
  expect(expected.status).toBe("inferred");
  expect(read(withDebug, ordinary, fieldNames)).toEqual(expected);
});

it("checks a debug file index after the class export", () => {
  const code = [...declaration, 0xf1, 0, ...initialize, 0x47];
  expect(read(code, ordinary, fieldNames)).toEqual({
    status: "malformed",
    offset: declaration.length + 2,
  });
});

it("keeps class initialization statements after a public export in bytecode order", () => {
  expect(
    read(
      [...declaration, ...initialize, 0x60, 1, 0x24, 4, 0x61, 3, 0x47],
      ordinary,
      fieldNames,
    ),
  ).toEqual({
    status: "inferred",
    source:
      'class Catalog extends Base\n(Catalog).label = "ready";\n(Catalog).label = 4;',
  });
});

it("follows a local alias and keeps an installed function by method index", () => {
  const tail = [0x60, 1, 0x82, 0xd5, 0xd1, 0x40, 1, 0x68, 3, 0x47];
  expect(
    read([...declaration, ...tail], { ...ordinary, locals: 2 }, fieldNames),
  ).toEqual({
    status: "inferred",
    source:
      "class Catalog extends Base\nvar local1 = Catalog;\n(local1).label = AVM2.newfunction(1);",
  });
});

it("keeps the script scope in a static initializer", () => {
  expect(
    read([...declaration, 0x60, 1, 0x64, 0x68, 3, 0x47], ordinary, fieldNames),
  ).toEqual({
    status: "inferred",
    source: "class Catalog extends Base\n(Catalog).label = AVM2.global;",
  });
});

it.each(["class", "base"])(
  "does not hide a %s name with a later local",
  (name) => {
    const names = fieldNames.with(name === "class" ? 1 : 2, "local1");
    const tail = [0x60, 4, 0xd5, 0xd1, 0x26, 0x68, 3, 0x47];
    expect(
      read([...declaration, ...tail], { ...ordinary, locals: 2 }, names),
    ).toMatchObject({ status: "unsupported" });
  },
);

it.each([
  [...initialize, 0xff, 0x47],
  [...initialize, 0x60, 1, 0x47],
  [...initialize, 0x60, 1, 0x48, 0x47],
  [...initialize, 0x60, 1, 3, 0x47],
  [...initialize, 0x26, 0x12, 1, 0, 0, 0x02, 0x47],
  [...initialize, 0xd0, 0x30, 0x47],
  [...initialize, 0x47, 0x47],
  [...initialize, 0x47, 0x24, 0x47],
])("withholds the entire listing for an unproved script tail %#", (...tail) => {
  expect(read([...declaration, ...tail], ordinary, fieldNames)).toMatchObject({
    status: "unsupported",
  });
});

it("keeps malformed references relative to the entire script", () => {
  const code = [...declaration, ...initialize, 0x60, 5, 0x47];
  expect(read(code, ordinary, fieldNames)).toEqual({
    status: "malformed",
    offset: declaration.length + initialize.length,
  });
});

it("counts the stack depth of field initialization separately from the export", () => {
  const tail = [0x60, 1, 0x26, 0x27, 0x56, 2, 0x68, 3, 0x47];
  expect(read([...declaration, ...tail], ordinary, fieldNames)).toEqual({
    status: "malformed",
    offset: declaration.length + 3,
  });
  expect(
    read([...declaration, ...tail], { ...ordinary, maxStack: 3 }, fieldNames),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("(Catalog).label = [true, false];"),
  });
});

it("does not misread a final operand as a void return", () => {
  const code = [...declaration, 0x60, 1, 0x24, 0x47];
  expect(read(code, ordinary, fieldNames)).toEqual({
    status: "malformed",
    offset: code.length,
  });
});

it("keeps interface exports with extra initialization opaque", () => {
  expect(
    read(
      [...extend.slice(0, -1), ...initialize, 0x47],
      { instanceHeader: [1, 0, 5, 0] },
      fieldNames,
    ),
  ).toMatchObject({ status: "unsupported" });
});

it("withholds the listing when the declaration fits but the initializer does not", () => {
  const budget = new Budget(8192);
  const code = [...declaration, ...initialize, 0x47];
  expect(read(create, ordinary, fieldNames, budget)).toMatchObject({
    status: "inferred",
  });
  expect(
    read(code, ordinary, fieldNames, new Budget(budget.used)),
  ).toMatchObject({ status: "limited" });
});

const staticWords = ["DynamicMethods", "Object", "first", "second", "Function"];
const staticFields = [2, 3, 0, 1, 5, 0, 4, 0, 2, 5, 0];
const installFirst = [0x2a, 0x40, 3, 0x68, 3];
const installSecond = [0x2a, 0x40, 4, 0x68, 4];
const staticScript = (
  before: number[],
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
  tail = create.slice(10),
  words = staticWords,
  budget?: Budget,
) =>
  read(
    [...create.slice(0, 10), ...before, ...tail],
    {
      ...ordinary,
      extraMethods: 4,
      classTraits: staticFields,
      maxStack: 4,
      constantPool: [
        1,
        1,
        1,
        words.length + 1,
        ...words.flatMap((name) => [name.length, ...Buffer.from(name)]),
        2,
        22,
        0,
        1,
        words.length + 1,
        ...words.flatMap((_, index) => [7, 1, index + 1]),
      ],
      ...options,
    },
    undefined,
    budget,
  );

it("keeps function slots separate from later writes on the exported class", () => {
  const after = [
    ...create.slice(10, -1),
    0x60,
    1,
    0x40,
    5,
    0x68,
    3,
    0x60,
    1,
    0x40,
    6,
    0x68,
    4,
    0x47,
  ];
  expect(staticScript([...installSecond, ...installFirst], {}, after)).toEqual({
    status: "inferred",
    source: [
      "class DynamicMethods extends Object {",
      "  static var second:Function = AVM2.newfunction(4);",
      "  static var first:Function = AVM2.newfunction(3);",
      "}",
      "(DynamicMethods).first = AVM2.newfunction(5);",
      "(DynamicMethods).second = AVM2.newfunction(6);",
    ].join("\n"),
  });
});

it("keeps static function exports after debug positions", () => {
  const position = [0xf0, 1];
  expect(
    staticScript([...position, ...installFirst, ...position, ...installSecond]),
  ).toEqual({
    status: "inferred",
    source: [
      "class DynamicMethods extends Object {",
      "  static var first:Function = AVM2.newfunction(3);",
      "  static var second:Function = AVM2.newfunction(4);",
      "}",
    ].join("\n"),
  });
});

it("accepts a single function installation with variable-length operands", () => {
  expect(staticScript([0x2a, 0x40, 0x83, 0, 0x68, 0x83, 0])).toEqual({
    status: "inferred",
    source:
      "class DynamicMethods extends Object {\n  static var first:Function = AVM2.newfunction(3);\n}",
  });
});

it.each([
  [installFirst.with(2, 7), 4, 11],
  [installFirst, 3, 11],
  [installFirst, 2, 10],
])(
  "checks function references and the stack at each push %#",
  (code, maxStack, offset) => {
    expect(staticScript(code, { maxStack })).toEqual({
      status: "malformed",
      offset,
    });
  },
);

it.each([
  [0],
  [1, 3, 6, 1, 5, 0],
  [1, 3, 0, 1, 2, 0],
  [1, 3, 0, 1, 5, 1, 12],
  [1, 3, 1, 1, 5],
  staticFields.with(6, 3),
])(
  "requires a single matching Function slot without a default %#",
  (...classTraits) => {
    expect(staticScript(installFirst, { classTraits })).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each(["class", "bad.name", "AVM2", "second", "Function"])(
  "declines an ambiguous slot name %s",
  (name) => {
    expect(
      staticScript(installFirst, {}, undefined, staticWords.with(2, name)),
    ).toMatchObject({ status: "unsupported" });
  },
);

it("does not mistake a static field for the AVM2 namespace", () => {
  expect(
    staticScript(installFirst, {}, undefined, staticWords.with(3, "AVM2")),
  ).toMatchObject({ status: "unsupported" });
});

it.each([3, 5])(
  "requires a public name for the slot and its type %#",
  (custom) => {
    const constantPool = [
      1,
      1,
      1,
      staticWords.length + 1,
      ...staticWords.flatMap((name) => [name.length, ...Buffer.from(name)]),
      3,
      22,
      0,
      8,
      0,
      1,
      staticWords.length + 1,
      ...staticWords.flatMap((_, i) => [7, i + 1 === custom ? 2 : 1, i + 1]),
    ];
    expect(staticScript(installFirst, { constantPool })).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each([
  installFirst.with(2, 0),
  installFirst.with(2, 1),
  installFirst.with(2, 2),
  installFirst.with(4, 1),
  installFirst.with(3, 0x61),
  [...installFirst, ...installFirst],
  [...installFirst, 0x2a, 0x26, 0x68, 4],
])("requires direct, distinct assignments from new functions %#", (...code) => {
  expect(staticScript(code)).toMatchObject({ status: "unsupported" });
});

it.each([
  create.slice(11),
  create.slice(10).with(2, 2),
  [...create.slice(10, -1), 0x60, 1, 0xff, 0x47],
])(
  "withholds static functions when the class export or tail is incomplete %#",
  (...tail) => {
    expect(staticScript(installFirst, {}, tail)).toMatchObject({
      status: "unsupported",
    });
  },
);

it("reports a truncated function index relative to the original body", () => {
  expect(staticScript([0x2a, 0x40, 0x80], {}, [])).toEqual({
    status: "malformed",
    offset: 13,
  });
});

it("charges function names and declarations to the shared output budget", () => {
  const budget = new Budget(8192);
  expect(staticScript([], {}, undefined, staticWords, budget)).toMatchObject({
    status: "inferred",
  });
  expect(
    staticScript(
      installFirst,
      {},
      undefined,
      staticWords,
      new Budget(budget.used + 5),
    ),
  ).toMatchObject({ status: "limited" });
});

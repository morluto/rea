import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "n", null, "saved4", "local3", "read", "m"],
  indexedNames: new Set([2]),
  qualifiedNames: new Set<number>(),
};
const read = (
  code: readonly number[],
  maxStack = 5,
  names = ["item", "idx"],
  budget = 4096,
) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    maxStack,
    locals: 6,
    parameterNames: names,
    scopeLimit: 1,
  });
const ok = (source: string) => ({ status: "inferred", source });
const field = [
  0xd1, 0xd1, 0x66, 1, 0x2a, 0x73, 0xd7, 0xc0, 0x68, 1, 0xd3, 0x48,
];

it("reads a field once and converts the saved result independently", () => {
  expect(read(field)).toEqual(
    ok(
      "var saved4 = (item).n;\nvar local3 = int(saved4);\n(item).n = int(int(saved4) + 1);\nreturn local3;",
    ),
  );
});

it.each([
  [0x74, "uint"],
  [0x75, "Number"],
  [0x76, "Boolean"],
])("keeps a field update whose saved copy is converted with %i", (op, type) => {
  expect(read(field.with(5, op))).toEqual(
    ok(
      `var saved4 = (item).n;\nvar local3 = ${type}(saved4);\n(item).n = int(int(saved4) + 1);\nreturn local3;`,
    ),
  );
});

it.each([
  [0x75, 0x91, 0x68, "+"],
  [0x84, 0x93, 0x61, "-"],
] as const)(
  "keeps the saved field value across a Number update %#",
  (convert, update, write, delta) => {
    expect(read(field.with(5, convert).with(7, update).with(8, write))).toEqual(
      ok(
        `var saved4 = (item).n;\nvar local3 = Number(saved4);\n(item).n = (Number(saved4) ${delta} 1);\nreturn local3;`,
      ),
    );
  },
);

it("still requires a property write after a Number update", () => {
  expect(read(field.with(7, 0x91).with(8, 0x48))).toMatchObject({
    status: "unsupported",
    offset: 4,
  });
});

it("keeps an indexed receiver and key across a postfix decrement", () => {
  expect(
    read([
      0xd1, 0xd2, 0xd1, 0xd2, 0x66, 2, 0x2a, 0x73, 0x63, 4, 0xc1, 0x61, 2, 0x62,
      4, 0x48,
    ]),
  ).toEqual(
    ok(
      "var saved6 = (item)[idx];\nvar local4 = int(saved6);\n(item)[idx] = int(int(saved6) - 1);\nreturn local4;",
    ),
  );
});

it("reuses the assigned value of a call without invoking it twice", () => {
  expect(
    read([0xd1, 0xd2, 0x46, 5, 0, 0x2a, 0xd7, 0x68, 1, 0xd3, 0x48]),
  ).toEqual(
    ok("var local3 = (idx).read();\n(item).n = local3;\nreturn local3;"),
  );
});

it("keeps an unqualified assignment and a prefix update in execution order", () => {
  expect(
    read([
      0xd0, 0x30, 0x5e, 1, 0x5e, 1, 0x66, 1, 0xc0, 0x73, 0x2a, 0xd7, 0x68, 1,
      0xd3, 0x48,
    ]),
  ).toEqual(
    ok(
      "var target10 = AVM2.findproperty(1);\nvar local3 = int(int(int(n) + 1));\n(target10).n = local3;\nreturn local3;",
    ),
  );
});

it("keeps strict lookup before a call that can change its result", () => {
  const code = [0x5d, 1, 0xd2, 0x46, 5, 0, 0x2a, 0xd7, 0x61, 1, 0xd3, 0x48];
  expect(read(code)).toEqual(
    ok(
      "var target6 = AVM2.findpropstrict(1);\nvar local3 = (idx).read();\n(target6).n = local3;\nreturn local3;",
    ),
  );
  for (const name of ["AVM2", "target6"])
    expect(read(code, 5, [name, "idx"])).toMatchObject({
      status: "unsupported",
    });
});

const chain = [
  0x5e, 6, 0x5d, 1, 0xd2, 0x46, 5, 0, 0x73, 0x2a, 0xd7, 0x68, 1, 0xd3, 0x73,
  0x2a, 0xd7, 0x61, 6, 0xd3, 0x48,
];
it("captures both targets before evaluating one call in a chained assignment", () => {
  expect(read(chain, 4)).toEqual(
    ok(
      "var target9_0 = AVM2.findproperty(6);\nvar target9_1 = AVM2.findpropstrict(1);\nvar local3 = int((idx).read());\n(target9_1).n = local3;\nlocal3 = int(local3);\n(target9_0).m = local3;\nreturn local3;",
    ),
  );
  expect(read(chain, 3)).toEqual({ status: "malformed", offset: 9 });
  expect(read(chain, 4, ["target9_1", "idx"])).toMatchObject({
    status: "unsupported",
  });
});

it.each([
  [0x74, "uint"],
  [0x71, "AVM2.esc_xelem"],
] as const)(
  "keeps %i before the second store in a chain",
  (opcode, conversion) => {
    expect(read(chain.with(14, opcode), 4)).toEqual(
      ok(
        `var target9_0 = AVM2.findproperty(6);\nvar target9_1 = AVM2.findpropstrict(1);\nvar local3 = int((idx).read());\n(target9_1).n = local3;\nlocal3 = ${conversion}(local3);\n(target9_0).m = local3;\nreturn local3;`,
      ),
    );
  },
);

it("uses the long local operands for each link even without a conversion", () => {
  expect(
    read([
      0x5d, 6, 0x5e, 1, 0xd1, 0x2a, 0x63, 4, 0x61, 1, 0x62, 4, 0x2a, 0x63, 4,
      0x68, 6, 0x62, 4, 0x48,
    ]),
  ).toEqual(
    ok(
      "var target5_0 = AVM2.findpropstrict(6);\nvar target5_1 = AVM2.findproperty(1);\nvar local4 = item;\n(target5_1).n = local4;\n(target5_0).m = local4;\nreturn local4;",
    ),
  );
});

it.each([
  [11, 0xc0],
  [12, 6],
  [13, 0xd2],
  [14, 0x6c],
  [15, 0x29],
  [16, 0xd6],
  [17, 0x48],
  [18, 1],
])("declines an unmatched chained write at %s", (position, value) => {
  expect(read(chain.with(position, value))).toMatchObject({
    status: "unsupported",
  });
});
it("declines a truncated second local operand", () => {
  expect(read([...chain.slice(0, 16), 0x63, 0x80])).toMatchObject({
    status: "malformed",
  });
});

it("returns an assigned parameter without calling the producer twice", () => {
  expect(read([0xd2, 0x46, 5, 0, 0x2a, 0xd5, 0x48])).toEqual(
    ok("item = (idx).read();\nreturn item;"),
  );
});

it.each([
  [0x91, 0x75, "+"],
  [0x93, 0x84, "-"],
] as const)(
  "returns the old Number when updating a duplicate %#",
  (op, cast, delta) => {
    expect(read([0xd1, 0x75, 0x2a, op, cast, 0xd5, 0x48])).toEqual(
      ok(
        `var saved2 = Number(item);\nitem = Number((Number(saved2) ${delta} 1));\nreturn saved2;`,
      ),
    );
  },
);

it("returns the incremented value when the copy follows the update", () => {
  expect(read([0xd1, 0x91, 0x2a, 0x82, 0x63, 1, 0x48])).toEqual(
    ok("item = (Number(item) + 1);\nreturn item;"),
  );
});

it("keeps the value before conversion when returning a prefix update", () => {
  expect(read([0xd1, 0x93, 0x2a, 0x75, 0xd5, 0x48])).toEqual(
    ok(
      "var saved2 = (Number(item) - 1);\nitem = Number(saved2);\nreturn saved2;",
    ),
  );
});

it("saves a getter once even when the store targets the receiver", () => {
  expect(read([0xd1, 0x66, 1, 0x2a, 0xc0, 0xd5, 0x48])).toEqual(
    ok("var saved3 = (item).n;\nitem = int(int(saved3) + 1);\nreturn saved3;"),
  );
});

it("keeps an integer decrement on a copy separate from the return value", () => {
  expect(read([0xd1, 0x2a, 0xc1, 0x73, 0xd7, 0x48])).toEqual(
    ok(
      "var saved1 = item;\nvar local3 = int(int(int(saved1) - 1));\nreturn saved1;",
    ),
  );
});

it("declines collisions with temporaries and conversions in direct updates", () => {
  const code = [0xd1, 0x2a, 0x91, 0x82, 0xd5, 0x48];
  for (const name of ["Number", "saved1"]) {
    expect(read(code, 2, [name])).toMatchObject({ status: "unsupported" });
  }
  expect(read(code, 1)).toMatchObject({ status: "malformed" });
  expect(read(code, 2, undefined, 17)).toMatchObject({ status: "limited" });
});

it("supports a duplicate copied into a fresh local before returning", () => {
  expect(read([0xd1, 0x2a, 0x63, 3, 0x48])).toEqual(
    ok("var local3 = item;\nreturn local3;"),
  );
});

it.each([
  [[0x2a, 0x48], "malformed"],
  [[0xd1, 0x2a, 0x63, 6, 0x48], "malformed"],
  [[0xd1, 0x2a, 0x63, 0x80], "malformed"],
  [[0xd1, 0x2a, 0x91, 0x75, 0x63, 0x80], "malformed"],
  [[0xd1, 0x2a, 0x91, 0x75, 0xd5, 0x29, 0x47], "unsupported"],
  [[0xd1, 0x2a, 0x93, 0xd4, 0x48], "unsupported"],
  [[0xd1, 0xd2, 0x2a, 0x91, 0xd5, 0x48], "unsupported"],
  [[0xd1, 0x2a, 0x92, 1, 0xd5, 0x48], "unsupported"],
  [[0xd1, 0x2a, 0xd4, 0x48], "unsupported"],
  [[0xd1, 0x2a, 0x48], "unsupported"],
  [[0xd1, 0x2a, 0xd7, 0x73, 0x48], "unsupported"],
  [[0xd1, 0x66, 1, 0xd2, 0x2a, 0xd7, 0x61, 1, 0x47], "unsupported"],
  [[0x5d, 1, 0x2a, 0xd7, 0x48], "unsupported"],
  [[0xd1, 0x12, 4, 0, 0, 0xd2, 0x2a, 0xd7, 0x48, 0x47], "unsupported"],
] as const)(
  "declines unsafe or malformed duplicate stores %#",
  (code, status) => {
    expect(read(code)).toMatchObject({ status });
  },
);

it("checks the transient stack peak and the output budget", () => {
  expect(read(field, 2)).toEqual({ status: "malformed", offset: 4 });
  expect(read(field, 3)).toMatchObject({ status: "inferred" });
  expect(read(field, 3, undefined, 36)).toMatchObject({ status: "limited" });
});

it.each(["saved4", "local3"])(
  "declines a generated name collision with %s",
  (name) => {
    expect(read(field, 3, [name, "idx"])).toMatchObject({
      status: "unsupported",
    });
  },
);

const cached = [0x5e, 1, 0xd2, 0x46, 5, 0, 0x2a, 0xd7, 0x68, 1, 0xd3, 0x48];
const conditional = (arm = cached, setup = [0x20, 0x82, 0xd7]) => [
  ...setup,
  0xd1,
  0x12,
  arm.length,
  0,
  0,
  ...arm,
  0xd3,
  0x48,
];
it("uses the existing local for a conditional field assignment", () => {
  expect(read(conditional())).toEqual(
    ok(
      "var local3 = null;\nif (item) {\n  var target14 = AVM2.findproperty(1);\n  local3 = (idx).read();\n  (target14).n = local3;\n  return local3;\n}\nreturn local3;",
    ),
  );
});
it("keeps the strict lookup ahead of a call and uses the long local form", () => {
  const arm = [
    0x5d, 1, 0xd2, 0x46, 5, 0, 0x2a, 0x63, 4, 0x61, 1, 0x62, 4, 0x48,
  ];
  expect(
    read([0x20, 0x63, 4, 0xd1, 0x12, arm.length, 0, 0, ...arm, 0xd2, 0x48]),
  ).toEqual(
    ok(
      "var local4 = null;\nif (item) {\n  var target14 = AVM2.findpropstrict(1);\n  local4 = (idx).read();\n  (target14).n = local4;\n  return local4;\n}\nreturn idx;",
    ),
  );
});
it("preserves a prior declaration outside a branch", () => {
  expect(read([0x20, 0xd7, ...cached])).toEqual(
    ok(
      "var local3 = null;\nvar target8 = AVM2.findproperty(1);\nlocal3 = (idx).read();\n(target8).n = local3;\nreturn local3;",
    ),
  );
});
it.each([
  conditional(cached, []),
  conditional(cached.with(7, 0xd5)),
  conditional(cached.with(7, 0xd4)),
  conditional(cached.with(9, 6)),
  conditional([0xd3, ...cached.slice(2)]),
  conditional([0x5e, 6, ...cached]),
  conditional([0x5e, 1, 0xd2, 0x2a, 0x73, 0xd7, 0x68, 1, 0xd3, 0x48]),
  conditional([0x5e, 1, 0xd2, 0x2a, 0xd7, 0xc0, 0x68, 1, 0xd3, 0x48]),
])("declines an ambiguous conditional copy %#", (...code) => {
  expect(read(code)).toMatchObject({ status: "unsupported" });
});
it("checks transient depth, name collisions and output cost before emitting a copy", () => {
  const code = conditional();
  expect(read(code, 2)).toEqual({ status: "malformed", offset: 14 });
  expect(read(code, 3)).toMatchObject({ status: "inferred" });
  expect(read(code, 3, ["target14", "idx"])).toMatchObject({
    status: "unsupported",
  });
  expect(read(code, 3, undefined, 61)).toMatchObject({ status: "limited" });
});

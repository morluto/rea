import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const binding = [0x20, 0x82, 0xd7];
const setup = [0xd1, 0x64, 0x41, 0, 0x63, 4];
const store = [0x24, 1, 0x63, 4];
const read = ({
  before = binding,
  discard = true,
  prefix = setup,
  body = store,
  fallback = [0xd3, 0x63, 4],
  tail = [0x62, 4, 0x48],
  shift = 0,
  globalName = "trace",
  budget = new Budget(8192),
} = {}) => {
  const head = [0xd0, 0x30, 0x57, 0x2a, 0xd6, 0x30, ...before, ...prefix];
  const end = head.length + body.length;
  const handler = [
    0xd0,
    0x30,
    0xd2,
    0x30,
    0x82,
    0xd7,
    ...(discard ? [0x20, 0x82, 0x29] : []),
    ...fallback,
  ];
  const abc = inspectAbc(
    traceAbc(
      [...head, ...body, 0x10, handler.length, 0, 0, ...handler, ...tail],
      {
        maxScope: 2,
        constantPool: [
          1,
          1,
          1,
          2,
          globalName.length,
          ...Buffer.from(globalName),
          2,
          22,
          0,
          1,
          2,
          7,
          1,
          1,
        ],
        locals: 6,
        signature: [1, 0, 0, 0, 2],
        exceptions: [1, head.length + shift, end, end + 4, 0, 0],
      },
    ),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

const listing = [
  "var local4 = AVM2.call(arg1, AVM2.global);",
  "try {",
  "  local4 = 1;",
  "} catch (caught3:*) {",
  "  void (null);",
  "  local4 = caught3;",
  "}",
  "return local4;",
].join("\n");

it("leaves a throwing call before the protected assignment", () => {
  expect(read()).toEqual({ status: "inferred", source: listing });
});

it("retains the shared return after a handler with only debug records", () => {
  expect(read({ discard: false, fallback: [0xf0, 1] })).toEqual({
    status: "inferred",
    source: listing.replace("{\n  void (null);\n  local4 = caught3;\n}", "{}"),
  });
});

it("keeps preceding guards outside the protected code", () => {
  expect(read({ prefix: [0xd1, 0x12, 2, 0, 0, 0x27, 0x48, ...setup] })).toEqual(
    {
      status: "inferred",
      source: "if (arg1) {\n  return false;\n}\n" + listing,
    },
  );
});

it.each([
  { before: [] },
  { prefix: [0x24, 0x46, 0x63, 4, 0x24, 0x12, 0x63, 4] },
  { before: [...binding, ...binding] },
  { before: [0x26, 0xd7] },
  { prefix: [...setup, 0x26, 0xd7] },
  { prefix: [...setup, 0xd1, 0x26, 0x61, 1] },
  { prefix: [...setup, 0xd3, 0x29] },
  { prefix: [...setup, 0xd1] },
  { prefix: [...setup, 0xd1, 0x12, 2, 0, 0] },
  { tail: [0xd3, 0x48] },
  { body: [0xd3, 0x29] },
  { body: [0x27, 0x63, 5] },
  { fallback: [0xd2, 0x29] },
  { shift: -1 },
])("rejects an ambiguous region or a hidden register in case %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it("keeps the method scope restriction after the protected statements", () => {
  expect(read({ tail: [0xd0, 0x30, 0x47] })).toEqual({
    status: "unsupported",
    offset: 36,
  });
});

it("reports failures relative to the original method", () => {
  expect(read({ body: [0x02, 0xff] })).toEqual({
    status: "unsupported",
    offset: 16,
  });
  expect(read({ fallback: [0xff] })).toEqual({
    status: "unsupported",
    offset: 32,
  });
});

const jump = (op: number, delta: number) => [
  op,
  delta & 255,
  (delta >> 8) & 255,
  (delta >> 16) & 255,
];

const loop = (after: number[] = [], shift = 0, inside: number[] = []) => {
  const protectedBytes = store.length + 4 + 12;
  const extent = 1 + inside.length + protectedBytes + after.length;
  return {
    prefix: [...setup, ...jump(0x10, extent + shift), 0x09, ...inside],
    tail: [...after, 0xd1, ...jump(0x11, -extent - 5), 0x62, 4, 0x48],
  };
};

it("resumes at the loop test after a protected assignment", () => {
  const result = read(loop());
  expect(result).toEqual({
    status: "inferred",
    source: [
      "var local4 = AVM2.call(arg1, AVM2.global);",
      "while (arg1) {",
      "  try {",
      "    local4 = 1;",
      "  } catch (caught3:*) {",
      "    void (null);",
      "    local4 = caught3;",
      "  }",
      "}",
      "return local4;",
    ].join("\n"),
  });
});

it("keeps the loop exit outside the protected range", () => {
  const after = [0xd1, ...jump(0x12, 4), ...jump(0x10, 5)];
  expect(read(loop(after))).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "    local4 = caught3;\n  }\n  if (arg1) {\n    break;\n  }",
    ),
  });
});

it.each([
  loop([], -1),
  loop([], -20),
  loop([], 1),
  loop([], 0, [0xd1, ...jump(0x12, 20)]),
  loop([], 0, [0xd1]),
  loop([], 0, binding),
])("requires the whole handler in a straight loop body %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it("uses one byte allowance for the setup, both paths and tail", () => {
  const budget = new Budget(8192);
  const result = read({ budget });
  expect(result).toEqual({ status: "inferred", source: listing });
  expect(read({ budget: new Budget(budget.used) })).toEqual(result);
  expect(read({ budget: new Budget(budget.used - 1) })).toMatchObject({
    status: "limited",
  });
});

it("keeps a global in either path distinct from a later declaration", () => {
  const access = [0x60, 1, 0x29];
  for (const path of [{ body: access }, { fallback: access }]) {
    expect(
      read({ ...path, globalName: "local5", tail: [0x27, 0x63, 5, 0x47] }),
    ).toMatchObject({ status: "unsupported" });
  }
  expect(read({ body: access, globalName: "local4" })).toMatchObject({
    status: "unsupported",
  });
  expect(read({ fallback: access, globalName: "caught3" })).toMatchObject({
    status: "unsupported",
  });
});

it.each([
  { prefix: setup, initial: "AVM2.call(arg1, AVM2.global)" },
  { prefix: [0x20, 0x82, 0x63, 4], initial: "null" },
])(
  "keeps the shared return when only one path continues from $initial",
  ({ prefix, initial }) => {
    const expected = listing.replace("AVM2.call(arg1, AVM2.global)", initial);
    expect(read({ prefix, body: [0x26, 0x48] })).toEqual({
      status: "inferred",
      source: expected.replace("local4 = 1;", "return true;"),
    });
    expect(read({ prefix, fallback: [0x27, 0x48] })).toEqual({
      status: "inferred",
      source: expected.replace("local4 = caught3;", "return false;"),
    });
  },
);

it("requires a real continuation when both arms return", () => {
  const exits = { body: [0x26, 0x48], fallback: [0x27, 0x48] };
  expect(read(exits)).toMatchObject({ status: "unsupported" });
  expect(read({ ...exits, tail: [0x47] })).toMatchObject({
    status: "inferred",
  });
});

it("keeps an immediate handler store after a guarded setup", () => {
  const prefix = [...setup, 0xd1, 0x12, 3, 0, 0, 0x62, 4, 0x48];
  expect(read({ prefix, discard: false })).toEqual({
    status: "inferred",
    source: listing
      .replace("try {", "if (arg1) {\n  return local4;\n}\ntry {")
      .replace("  void (null);\n", ""),
  });
});

const update = [0xd1, 0xc2, 1, 0x73, 0x63, 4];
const previous = (offset: number) =>
  [
    `var saved${offset} = arg1;`,
    "  arg1 = int(int(arg1) + 1);",
    `  local4 = int(saved${offset});`,
  ].join("\n");

it("numbers each saved register from its byte offset in the method", () => {
  expect(read({ body: update })).toEqual({
    status: "inferred",
    source: listing.replace("local4 = 1;", previous(16)),
  });
  expect(read({ fallback: update, discard: false })).toEqual({
    status: "inferred",
    source: listing.replace("void (null);\n  local4 = caught3;", previous(30)),
  });
  expect(read({ body: update, fallback: update, discard: false })).toEqual({
    status: "inferred",
    source: listing
      .replace("local4 = 1;", previous(16))
      .replace("void (null);\n  local4 = caught3;", previous(32)),
  });
});

it("reserves generated temporaries across setup, paths and continuation", () => {
  const access = [0x60, 1, 0x29];
  for (const options of [
    { body: update, fallback: access, globalName: "saved16" },
    { body: access, fallback: update, discard: false, globalName: "saved29" },
    { body: update, tail: [...access, 0x47], globalName: "saved16" },
  ])
    expect(read(options)).toMatchObject({ status: "unsupported" });
  expect(
    read({
      prefix: [...access, ...setup],
      globalName: "saved19",
      body: update,
    }),
  ).toEqual({
    status: "unsupported",
    offset: 19,
  });
});

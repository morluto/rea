import { expect, it, vi } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { stringValue } from "./swfScriptExpressions.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";

const doubles = Buffer.alloc(24);
doubles.writeDoubleLE(2.25, 0);
doubles.writeDoubleLE(-0, 8);
doubles.writeDoubleLE(Number.NaN, 16);
const words = ["count", "flag", "value", 'a"\n\u2028b'];
const pool = [
  2,
  0xff,
  0xff,
  0xff,
  0xff,
  15,
  2,
  0xff,
  0xff,
  0xff,
  0xff,
  15,
  4,
  ...doubles,
  words.length + 1,
  ...words.flatMap((word) => [Buffer.byteLength(word), ...Buffer.from(word)]),
  2,
  22,
  0,
  1,
  2,
  7,
  1,
  1,
];
const read = (
  signature: number[],
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
  budget = 8192,
) =>
  inspectAbc(
    traceAbc([0x47], { signature, locals: 4, constantPool: pool, ...options }),
    new Budget(budget),
  );
const named = [3, 0, 0, 0, 0, 0, 0x88, 2, 10, 10, 4, 1, 1, 2, 3];
const required = { name: "count", declared_type: null };
const parameters = [
  required,
  {
    name: "flag",
    declared_type: null,
    default_value: { index: 10, kind: 10, source: "false" },
  },
  {
    name: "value",
    declared_type: null,
    default_value: { index: 4, kind: 1, source: '"a\\"\\n\\u2028b"' },
  },
];
it("attaches defaults only to the trailing parameters before reading their names", () => {
  const abc = read(named);
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods[0]!.parameters).toEqual(parameters);
  expect(abc.methods[0]!.reconstruction).toEqual({
    status: "inferred",
    source: "",
  });
});
it("retains defaults on declarations without a body", () => {
  const abc = read(named, { withClass: true, bodyIndex: 1 });
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods_without_bodies?.[0]?.parameters).toEqual(parameters);
  expect(abc.methods[0]!.parameters).toEqual([]);
});
it.each([
  [1, 3, "-1"],
  [1, 4, "4294967295"],
  [1, 6, "2.25"],
  [2, 6, "-0"],
  [3, 6, "NaN"],
  [11, 11, "true"],
  [12, 12, "null"],
  [1, 0, "undefined"],
  [1, 13, null],
  [1, 22, null],
  [0, 0, null],
  [0, 3, null],
  [1, 0xff, null],
] as const)("preserves default %i, kind %i", (index, kind, source) => {
  expect(read([1, 0, 0, 0, 8, 1, index, kind])).toMatchObject({
    status: "decoded",
    methods: [{ parameters: [{ default_value: { index, kind, source } }] }],
  });
});
it.each([
  [1, 0, 0, 0, 8, 0],
  [1, 0, 0, 0, 8, 2, 1, 1, 1, 3],
  ...[1, 3, 4, 6, 22].map((kind) => [1, 0, 0, 0, 8, 1, 8, kind]),
])("rejects an invalid default table or reference %#", (...signature) => {
  expect(read(signature)).toMatchObject({ status: "malformed" });
});
it.each([
  "",
  "plain",
  "é",
  "🐾",
  "\r\n\t\u0000",
  'a"b\\c',
  "\u2028\u2029",
  "文🐾\n",
])("reserves exactly the emitted UTF-8 bytes for %j", (literal) => {
  let charged = 0;
  const { text } = stringValue(literal, (amount) => {
    charged += amount;
  });
  expect(charged).toBe(Buffer.byteLength(text));
  expect(JSON.parse(text)).toBe(literal);
});
it("reserves the escaped literal before quoting a default", () => {
  const text = "\0".repeat(100);
  const constantPool = [1, 1, 1, 2, text.length, ...Buffer.from(text), 1, 1, 1];
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const result = read([1, 0, 0, 0, 8, 1, 1, 1], { constantPool }, 540);
    expect(result).toMatchObject({ status: "limited" });
    expect(stringify).not.toHaveBeenCalledWith(text);
  } finally {
    stringify.mockRestore();
  }
});
it("charges each use of the escaped value to the metadata budget", () => {
  const long = [1, 1, 1, 2, 100, ...Array<number>(100).fill(10), 1, 1, 1];
  const repeats = [3, 0, 0, 0, 0, 0, 8, 3, 1, 1, 1, 1, 1, 1];
  expect(read(repeats, { constantPool: long }, 950)).toMatchObject({
    status: "limited",
  });
  expect(read(repeats, { constantPool: long })).toMatchObject({
    status: "decoded",
  });
});
it("reads old records and verifies the shape of new defaults", () => {
  const abc = read(named);
  if (abc.status !== "decoded") throw new Error(abc.status);
  const accepts = (param: unknown) =>
    swfScriptMetadataSchema.safeParse({
      kind: "swf-script",
      tag_code: 82,
      normalized_tag_offset: 14,
      normalized_payload_offset: 21,
      init_sprite_id: null,
      abc_name: "defaults",
      abc_flags: 0,
      abc: { ...abc, methods: [{ ...abc.methods[0], parameters: [param] }] },
    }).success;
  expect(accepts(required)).toBe(true);
  expect(accepts(parameters[1])).toBe(true);
  expect(
    accepts({
      ...required,
      default_value: { kind: 1, index: -1, source: "x" },
    }),
  ).toBe(false);
  expect(
    accepts({
      ...required,
      default_value: { kind: 256, index: 0, source: null },
    }),
  ).toBe(false);
  expect(
    accepts({
      ...required,
      default_value: { kind: 10, index: 10, source: false },
    }),
  ).toBe(false);
});

it("keeps slot and constant values on instances, classes and script exports", () => {
  const abc = read([0, 0, 0, 0], {
    withClass: true,
    instanceTraits: [1, 1, 0, 1, 0, 1, 3],
    classTraits: [1, 1, 6, 1, 0, 1, 1],
    scriptTable: [1, 2, 1, 1, 0, 1, 0, 12, 12],
  });
  expect(abc).toMatchObject({
    status: "decoded",
    classes: [
      {
        instance_traits: [
          { kind: "slot", default_value: { index: 1, kind: 3, source: "-1" } },
        ],
        class_traits: [
          {
            kind: "const",
            default_value: { index: 1, kind: 1, source: '"count"' },
          },
        ],
      },
    ],
    script_traits: [
      [
        {
          kind: "slot",
          default_value: { index: 12, kind: 12, source: "null" },
        },
      ],
    ],
  });
});
it("omits uninitialized slots and does not read the following trait as their kind", () => {
  const abc = read([0, 0, 0, 0], {
    withClass: true,
    instanceTraits: [2, 1, 0, 1, 0, 0, 1, 6, 2, 0, 11, 11],
  });
  if (abc.status !== "decoded") throw new Error(abc.status);
  const traits = abc.classes[0]!.instance_traits;
  expect(traits[0]).not.toHaveProperty("default_value");
  expect(traits[1]?.default_value?.source).toBe("true");
});
it("rejects a constant that points outside the string pool", () => {
  expect(
    read([0, 0, 0, 0], { withClass: true, classTraits: [1, 1, 6, 1, 0, 5, 1] }),
  ).toMatchObject({ status: "malformed" });
});

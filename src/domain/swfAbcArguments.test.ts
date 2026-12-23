import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";

const read = (
  signature: number[],
  code: number[],
  locals: number,
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
) =>
  inspectAbc(
    traceAbc(code, { signature, locals, ...options }),
    new Budget(8192),
  );

const inferred = (source: string) => ({ status: "inferred", source });

it.each([
  [1, "arguments"],
  [4, "rest"],
] as const)(
  "reads the argument array for flag %i after the declared parameters",
  (flags, name) => {
    expect(read([1, 0, 1, 0, flags], [0xd2, 0x48], 3)).toMatchObject({
      status: "decoded",
      methods: [
        {
          parameters: [{ name: null, declared_type: "trace" }],
          argument_array: name,
          reconstruction: inferred("return " + name + ";"),
        },
      ],
    });
  },
);
it("keeps a rest array separate from optional parameters and their names", () => {
  expect(
    read([1, 0, 0, 0, 140, 1, 2, 1, 1], [0xd1, 0xd2, 0x56, 2, 0x48], 3),
  ).toMatchObject({
    status: "decoded",
    methods: [
      {
        parameters: [
          {
            name: "trace",
            declared_type: null,
            default_value: { source: '"hello"' },
          },
        ],
        argument_array: "rest",
        reconstruction: inferred("return [trace, rest];"),
      },
    ],
  });
});
it("uses the long register form with three fixed arguments", () => {
  expect(read([3, 0, 0, 0, 0, 0, 1], [0x62, 4, 0x48], 5)).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: inferred("return arguments;") }],
  });
});
it("keeps the next ordinary local after the implicit array", () => {
  expect(read([0, 0, 0, 4], [0xd1, 0xd6, 0xd2, 0x48], 3)).toMatchObject({
    status: "decoded",
    methods: [
      {
        parameters: [],
        reconstruction: inferred("var local2 = rest;\nreturn local2;"),
      },
    ],
  });
});
it("does not infer a binding from a spare register", () => {
  const abc = read([0, 0, 0, 0], [0xd1, 0x48], 2);
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods[0]).not.toHaveProperty("argument_array");
  expect(abc.methods[0]!.reconstruction).toEqual({
    status: "unsupported",
    offset: 0,
  });
});
it("checks the extra register even when the body never reads it", () => {
  expect(read([0, 0, 0, 1], [0x47], 1)).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "malformed", offset: 0 } }],
  });
});
it("points conflicting flags at the method declaration", () => {
  const bytes = traceAbc([0x47], {
    signature: [0, 0, 0, 5],
    locals: 2,
    constantPool: [1, 1, 1, 1, 1, 1, 1],
  });
  expect(inspectAbc(bytes, new Budget(8192))).toEqual({
    status: "malformed",
    offset: 15,
  });
});
it.each([
  [1, "arguments"],
  [4, "rest"],
] as const)("declines a parameter collision for flag %i", (flags, name) => {
  const constantPool = [1, 1, 1, 2, name.length, ...Buffer.from(name), 1, 1, 1];
  expect(
    read([1, 0, 0, 0, flags | 128, 1], [0xd1, 0x48], 3, { constantPool }),
  ).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "unsupported", offset: 0 } }],
  });
});
it("keeps a bodyless declaration and validates the saved array kind", () => {
  const abc = read([0, 0, 0, 4], [0x47], 1, { withClass: true, bodyIndex: 1 });
  if (abc.status !== "decoded") throw new Error(abc.status);
  const method = abc.methods_without_bodies![0]!;
  expect(method).toMatchObject({ argument_array: "rest", parameters: [] });
  expect(abc.methods[0]).not.toHaveProperty("argument_array");
  const parse = (item: unknown) =>
    swfScriptMetadataSchema.safeParse({
      kind: "swf-script",
      tag_code: 82,
      init_sprite_id: null,
      abc_flags: 0,
      abc_name: "",
      normalized_tag_offset: 16,
      normalized_payload_offset: 24,
      abc: { ...abc, methods_without_bodies: [item] },
    }).success;
  expect(parse(method)).toBe(true);
  expect(parse({ ...method, argument_array: "all" })).toBe(false);
});

it("charges the implicit array and its references to the same budget", () => {
  const bytes = traceAbc([0xd1, 0x48], { signature: [0, 0, 0, 4], locals: 2 });
  const budget = new Budget(8192);
  const abc = inspectAbc(bytes, budget);
  expect(abc).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: inferred("return rest;") }],
  });
  expect(inspectAbc(bytes, new Budget(budget.used))).toEqual(abc);
  expect(inspectAbc(bytes, new Budget(budget.used - 1))).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "limited" } }],
  });
});

it("consumes the namespace that follows a method with SET_DXNS", () => {
  const constantPool = [1, 1, 1, 2, 5, ...Buffer.from("trace"), 1, 1, 1];
  expect(read([0, 0, 0, 64, 0], [0x47], 1, { constantPool })).toMatchObject({
    status: "decoded",
    methods: [{ name: null, parameters: [] }],
  });
});

import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";
import { inspectAbc } from "./swfAbc.js";

const method = (code: number[], signature: number[], locals: number) => {
  const result = inspectAbc(
    traceAbc(code, { signature, locals }),
    new Budget(4096),
  );
  if (result.status !== "decoded") throw new Error(result.status);
  return result.methods[0]!;
};

it("pairs recorded ABC names and declared types with the parameter registers", () => {
  const body = method(
    [0xd1, 0x62, 2, 0xa0, 0x48],
    [2, 1, 1, 0, 0, 128, 2, 1],
    3,
  );
  expect(body).toMatchObject({
    parameters: [
      { name: "hello", declared_type: "trace" },
      { name: "trace", declared_type: null },
    ],
    return_type: "trace",
    reconstruction: { status: "inferred", source: "return (hello + trace);" },
  });
});

it("labels stripped names by position without inventing metadata", () => {
  const body = method(
    [0xd3, 0xd2, 0xa1, 0x62, 4, 0xa0, 0x48],
    [4, 0, 0, 0, 0, 0, 0, 0],
    5,
  );
  expect(body.parameters).toEqual(
    Array(4).fill({ name: null, declared_type: null }),
  );
  expect(body.return_type).toBeNull();
  expect(body.reconstruction).toEqual({
    status: "inferred",
    source: "return ((arg3 - arg2) + arg4);",
  });
});

it.each([
  [[0xd1, 0x48], [0, 0, 0, 0], 1, "malformed"],
  [[0x62, 2, 0x48], [1, 0, 0, 0, 0], 2, "malformed"],
  [[0xd2, 0x48], [1, 0, 0, 0, 0], 3, "unsupported"],
  [[0xd1, 0x48], [2, 0, 0, 0, 0, 128, 2, 2], 3, "unsupported"],
  [[0x60, 1, 0x48], [1, 0, 0, 0, 128, 1], 2, "unsupported"],
  [[0xd1, 0x48], [1, 0, 0, 0, 0], 1, "malformed"],
] as const)(
  "declines invalid or ambiguous local access %#",
  (code, signature, locals, status) => {
    expect(
      method([...code], [...signature], locals).reconstruction,
    ).toMatchObject({ status });
  },
);

it("keeps the signature and register bindings local to a method", () => {
  const result = inspectAbc(
    traceAbc([0xd1, 0x48], {
      signature: [1, 0, 0, 0, 128, 2],
      locals: 2,
      secondBody: [0xd1, 0x48],
    }),
    new Budget(4096),
  );
  expect(result).toMatchObject({
    methods: [
      {
        parameters: [{ name: "hello" }],
        reconstruction: { status: "inferred", source: "return hello;" },
      },
      { parameters: [], reconstruction: { status: "malformed", offset: 0 } },
    ],
  });
});

it.each([
  ["undefined", [0x21]],
  ["NaN", [0x28]],
  ["Infinity", [0x2f, 1]],
  ["Infinity", [0x2f, 2]],
] as const)("declines a parameter that shadows %s", (name, constant) => {
  const result = inferAvm2(
    Buffer.from([0xd1, ...constant, 0xac, 0x48]),
    {
      integers: [0],
      unsigned: [0],
      doubles: [NaN, Infinity, -Infinity],
      strings: [""],
      qualifiedNames: new Set<number>(),
      names: [null],
    },
    new Budget(4096),
    { maxStack: 2, locals: 2, scopeLimit: 0, parameterNames: [name] },
  );
  expect(result).toMatchObject({ status: "unsupported" });
});

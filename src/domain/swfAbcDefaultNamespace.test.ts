import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (
  code: number[],
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
) =>
  inspectAbc(
    traceAbc(code, { signature: [0, 0, 0, 64], ...options }),
    new Budget(8192),
  );

const inferred = (source: string) => ({ status: "inferred", source });

it("reads the next method immediately after SET_DXNS", () => {
  expect(read([0x47], { secondBody: [0x24, 3, 0x48] })).toMatchObject({
    status: "decoded",
    method_count: 2,
    methods: [
      { method_index: 0, reconstruction: inferred("") },
      { method_index: 1, reconstruction: inferred("return 3;") },
    ],
  });
});

it("reads a literal XML namespace from the string pool", () => {
  expect(read([0x06, 2, 0x47], { maxStack: 0 })).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: inferred('default xml namespace = "hello";') }],
  });
});

it("sets the XML namespace from a named parameter and keeps the subsequent return", () => {
  expect(
    read([0xd1, 0x07, 0x24, 3, 0x48], {
      signature: [1, 0, 0, 0, 192, 1],
      locals: 2,
    }),
  ).toMatchObject({
    status: "decoded",
    methods: [
      { reconstruction: inferred("default xml namespace = trace;\nreturn 3;") },
    ],
  });
});

it("does not carry SET_DXNS to the following method", () => {
  expect(read([0x06, 2, 0x47], { secondBody: [0x06, 2, 0x47] })).toMatchObject({
    status: "decoded",
    methods: [
      { reconstruction: inferred('default xml namespace = "hello";') },
      { reconstruction: { status: "malformed", offset: 0 } },
    ],
  });
});

it.each([
  [[0x06, 2, 0x47], 0, 0],
  [[0x2c, 2, 0x07, 0x47], 0, 2],
  [[0x07, 0x47], 64, 0],
  [[0x06, 0, 0x47], 64, 2],
  [[0x06, 3, 0x47], 64, 2],
  [[0x06, 128], 64, 2],
] as const)(
  "isolates a malformed XML namespace instruction %j",
  (code, flags, offset) => {
    expect(
      read([...code], { signature: [0, 0, 0, flags], secondBody: [0x47] }),
    ).toMatchObject({
      status: "decoded",
      methods: [
        { reconstruction: { status: "malformed", offset } },
        { reconstruction: inferred("") },
      ],
    });
  },
);

it("declines to move an earlier read past a change of namespace", () => {
  expect(read([0xd0, 0x06, 2, 0x48])).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "unsupported", offset: 1 } }],
  });
});

it("keeps the method flag inside protected code and the catch body", () => {
  const code = [0x06, 2, 0x24, 4, 0x48, 0xd5, 0xd1, 0x07, 0x24, 0, 0x48];
  expect(
    read(code, { locals: 2, exceptions: [1, 0, 5, 5, 0, 0] }),
  ).toMatchObject({
    status: "decoded",
    methods: [
      {
        reconstruction: inferred(
          'try {\n  default xml namespace = "hello";\n  return 4;\n} catch (caught1:*) {\n  default xml namespace = caught1;\n  return 0;\n}',
        ),
      },
    ],
  });
});

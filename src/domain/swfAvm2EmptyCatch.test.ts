import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const call = [0xd1, 0x64, 0x41, 0, 0x82, 0x29];
const statement = "void (AVM2.call(arg1, AVM2.global));";
const read = ({
  typed = false,
  locals = 5,
  prefix = [] as number[],
  body = call,
  adjustment = 0,
  handlerSlot = 0xd7,
  tail = [0x24, 4, 0x48],
  budget = new Budget(8192),
} = {}) => {
  const head = [
    0xd0,
    0x30,
    0x57,
    0x2a,
    0xd6,
    0x30,
    0x20,
    ...(typed ? [0x86, 1] : [0x82]),
    0xd7,
    ...prefix,
  ];
  const handler = [
    0xd0,
    0x30,
    0xd2,
    0x30,
    ...(typed ? [0x80, 1] : [0x82]),
    handlerSlot,
  ];
  const end = head.length + body.length;
  const abc = inspectAbc(
    traceAbc(
      [
        ...head,
        ...body,
        0x10,
        handler.length + adjustment,
        0,
        0,
        ...handler,
        ...tail,
      ],
      {
        maxScope: 2,
        locals,
        signature: [1, 0, 0, 0, 2],
        exceptions: [1, head.length, end, end + 4, Number(typed), 0],
        constantPool: [
          1,
          1,
          1,
          2,
          5,
          ...Buffer.from("Error"),
          2,
          22,
          0,
          1,
          2,
          7,
          1,
          1,
        ],
      },
    ),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

const joined = (after: string, main = statement, type = "*") => ({
  status: "inferred",
  source: `try {\n  ${main}\n} catch (caught3:${type}) {}${after}`,
});
it("keeps the common return outside the protected region", () => {
  expect(read()).toEqual(joined("\nreturn 4;"));
  expect(read({ typed: true })).toEqual(
    joined("\nreturn 4;", statement, "Error"),
  );
});
it("keeps a common side effect and allows a final void return", () => {
  expect(read({ tail: [...call, 0x47] })).toEqual(joined("\n" + statement));
  expect(read({ tail: [0x47] })).toEqual(joined(""));
});
it("closes a conditional at the protected boundary before the catch", () => {
  expect(read({ body: [0xd1, 0x12, call.length, 0, 0, ...call] })).toEqual(
    joined("\nreturn 4;", "if (arg1) {\n    " + statement + "\n  }"),
  );
});
it("retains an initialized variable in the common return", () => {
  expect(
    read({
      prefix: [0x24, 3, 0x63, 4],
      body: [0x24, 9, 0x63, 4],
      tail: [0x62, 4, 0x48],
    }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = 3;\n" + joined("\nreturn local4;", "local4 = 9;").source,
  });
});
it.each([
  { adjustment: -1 },
  { adjustment: 1 },
  { adjustment: 2 },
  { adjustment: call.length, tail: [...call, 0x47] },
  { handlerSlot: 0xd6 },
  { tail: [0xd3, 0x48] },
  { tail: [0xd2, 0x48] },
  { tail: [0x24, 1, 0x63, 4, 0x47] },
  { body: [0xd3, 0x29] },
  { body: [0xd1] },
  { body: [0x47] },
  { body: [0x24, 1, 0x48, ...call] },
])("rejects a different join or hidden state %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it("does not extend a branch past the protected boundary", () => {
  expect(
    read({ body: [0xd1, 0x12, call.length + 1, 0, 0, ...call] }),
  ).toMatchObject({ status: "malformed", offset: 10 });
});
it("reports tail failures at the original method offset", () => {
  expect(read({ tail: [0x02, 0xff, 0x47] })).toEqual({
    status: "unsupported",
    offset: 26,
  });
  expect(read({ tail: [0x48] })).toEqual({ status: "malformed", offset: 25 });
});
it("requires a real shared exit", () => {
  expect(read({ tail: [] })).toMatchObject({ status: "unsupported" });
  expect(read({ tail: call })).toMatchObject({ status: "malformed" });
});

it("charges the protected range and common statements to one allowance", () => {
  const budget = new Budget(8192);
  const result = read({ budget });
  expect(result).toMatchObject({ status: "inferred" });
  expect(read({ budget: new Budget(budget.used) })).toEqual(result);
  expect(read({ budget: new Budget(budget.used - 1) })).toMatchObject({
    status: "limited",
  });
});

it("distinguishes a register operand from a terminal return opcode", () => {
  const prefix = [0x24, 1, 0x63, 0x48];
  const body = [0xd1, 0x64, 0x41, 0, 0x63, 0x48];
  expect(read({ prefix, body, locals: 73, tail: [0x62, 0x48, 0x48] })).toEqual({
    status: "inferred",
    source:
      "var local72 = 1;\n" +
      joined("\nreturn local72;", "local72 = AVM2.call(arg1, AVM2.global);")
        .source,
  });
});
it("preserves an early return while letting the other path reach the common return", () => {
  const body = [0xd1, 0x12, 3, 0, 0, 0x24, 7, 0x48];
  expect(read({ body })).toEqual(
    joined("\nreturn 4;", "if (arg1) {\n    return 7;\n  }"),
  );
});

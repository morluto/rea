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
  fallback = [] as number[],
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
    ...fallback,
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
  { adjustment: 2 },
  { adjustment: call.length + 1, tail: [...call, 0x47] },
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

const caughtCall = [0xd3, ...call.slice(1)];
const catchStatement = "void (AVM2.call(caught3, AVM2.global));";
const recovered = (handler: string, tail = "\nreturn 4;", type = "*") => ({
  status: "inferred",
  source: `try {\n  ${statement}\n} catch (caught3:${type}) {\n  ${handler}\n}${tail}`,
});
it("places the handler and the shared call on opposite sides of the boundary", () => {
  expect(read({ fallback: caughtCall, tail: [...call, 0x47] })).toEqual(
    recovered(catchStatement, "\n" + statement),
  );
  expect(read({ fallback: call, tail: [0x47] })).toEqual(
    recovered(statement, ""),
  );
});
it("binds the typed value only inside the handler", () => {
  expect(read({ typed: true, fallback: caughtCall })).toEqual(
    recovered(catchStatement, "\nreturn 4;", "Error"),
  );
  expect(read({ typed: true, fallback: [0x20, 0xd7] })).toMatchObject({
    status: "unsupported",
  });
  expect(
    read({ typed: true, fallback: caughtCall, tail: [0xd3, 0x48] }),
  ).toMatchObject({ status: "unsupported" });
});
it("keeps a handler return or rethrow distinct from the successful return", () => {
  expect(read({ fallback: [0x24, 5, 0x48] })).toEqual(recovered("return 5;"));
  expect(read({ fallback: [0xd3, 3] })).toEqual(recovered("throw caught3;"));
});
it("closes a handler conditional before the common code", () => {
  const branch = [0xd1, 0x12, caughtCall.length, 0, 0, ...caughtCall];
  expect(read({ fallback: branch })).toEqual(
    recovered("if (arg1) {\n    " + catchStatement + "\n  }"),
  );
});
it("keeps one result slot in try, catch and the shared return", () => {
  expect(
    read({
      prefix: [0xd1, 0x24, 1, 0xc5, 0x73, 0x63, 4],
      body: [0x24, 7, 0x63, 4],
      fallback: [0x24, 0, 0x63, 4],
      tail: [0x62, 4, 0x48],
    }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = int(AVM2.add_i(arg1, 1));\ntry {\n  local4 = 7;\n} catch (caught3:*) {\n  local4 = 0;\n}\nreturn local4;",
  });
});
it("does not treat a jump into an operand as a valid join", () => {
  expect(read({ adjustment: 1 })).toEqual({ status: "malformed", offset: 26 });
});
it.each([
  [0xd3],
  [0x47],
  [0xd2, 0x29],
  [0x24, 8, 0x63, 4],
  [0x24, 8, 0x48, 0x02],
])("declines an invalid statement handler %#", (...fallback) => {
  expect(read({ fallback })).toMatchObject({ status: "unsupported" });
});
it("does not allow a branch inside catch to enter the tail", () => {
  expect(
    read({
      fallback: [0xd1, 0x12, caughtCall.length + 1, 0, 0, ...caughtCall],
    }),
  ).toMatchObject({ status: "malformed", offset: 26 });
});
it("keeps handler and common offsets relative to the original method", () => {
  expect(read({ fallback: [0x02, 0xff] })).toEqual({
    status: "unsupported",
    offset: 26,
  });
  expect(read({ fallback: caughtCall, tail: [0x02, 0xff] })).toEqual({
    status: "unsupported",
    offset: 32,
  });
});
it("charges all three segments to one allowance", () => {
  const budget = new Budget(8192);
  const options = { fallback: caughtCall };
  const result = read({ ...options, budget });
  expect(result).toEqual(recovered(catchStatement));
  expect(read({ ...options, budget: new Budget(budget.used) })).toEqual(result);
  expect(
    read({ ...options, budget: new Budget(budget.used - 1) }),
  ).toMatchObject({ status: "limited" });
});

const protectedReturn = [0xd1, 0x48];
it.each([false, true])(
  "keeps a return of the catch binding across debug positions (typed %s)",
  (typed) => {
    const options = { typed, body: protectedReturn, tail: [0xd3, 0x48] };
    const expected = {
      status: "inferred",
      source: `try {\n  return arg1;\n} catch (caught3:${typed ? "Error" : "*"}) {\n  return caught3;\n}`,
    };
    expect(read(options)).toEqual(expected);
    expect(
      read({
        ...options,
        fallback: [0xf1, 1, 0xef, 1, 1, 3, 0, 0xf0, 0x80, 1],
      }),
    ).toEqual(expected);
  },
);
it("keeps the catch return inside a handler with only a line before the jump target", () => {
  const options = { body: protectedReturn, tail: [0xf0, 106, 0x27, 0x48] };
  expect(read({ ...options, fallback: [0xf0, 101] })).toEqual({
    status: "inferred",
    source: "try {\n  return arg1;\n} catch (caught3:*) {\n  return false;\n}",
  });
});
it("keeps a real join after debug positions outside the catch", () => {
  expect(read({ fallback: [0xf0, 7] })).toEqual(joined("\nreturn 4;"));
  expect(read({ fallback: [0xf0, 7], tail: [0xd3, 0x48] })).toMatchObject({
    status: "unsupported",
  });
  expect(
    read({
      body: protectedReturn,
      fallback: [0xf0, 7, ...caughtCall],
      tail: [0xd3, 0x48],
    }),
  ).toMatchObject({
    status: "unsupported",
  });
});
it("rejects a jump into the line number after the catch binding", () => {
  expect(
    read({
      body: protectedReturn,
      fallback: [0xf0, 0x80, 1],
      adjustment: -1,
    }),
  ).toEqual({ status: "malformed", offset: 23 });
});
it("keeps a discarded null in the catch before a fallback return", () => {
  expect(read({ body: protectedReturn, fallback: [0x20, 0x82, 0x29] })).toEqual(
    {
      status: "inferred",
      source:
        "try {\n  return arg1;\n} catch (caught3:*) {\n  void (null);\n}\nreturn 4;",
    },
  );
});
it("keeps a handler assignment after a protected return", () => {
  expect(
    read({
      prefix: [0x20, 0x82, 0x63, 4],
      body: protectedReturn,
      fallback: [0xd3, 0x63, 4],
      tail: [0x62, 4, 0x48],
    }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\ntry {\n  return arg1;\n} catch (caught3:*) {\n  local4 = caught3;\n}\nreturn local4;",
  });
});
it("uses the typed binding only until the exit from the handler", () => {
  const options = { typed: true, body: protectedReturn, fallback: caughtCall };
  expect(read(options)).toEqual({
    status: "inferred",
    source:
      "try {\n  return arg1;\n} catch (caught3:Error) {\n  " +
      catchStatement +
      "\n}\nreturn 4;",
  });
  expect(read({ ...options, tail: [0xd3, 0x48] })).toMatchObject({
    status: "unsupported",
  });
});
it("rejects an unreachable tail when both paths already returned", () => {
  expect(read({ body: protectedReturn, fallback: [0xd3, 0x48] })).toMatchObject(
    { status: "unsupported" },
  );
});
it("rejects a nonempty stack before the fallback", () => {
  expect(
    read({
      body: protectedReturn,
      fallback: [0x20, 0x82],
      tail: [0x29, 0xd1, 0x48],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("counts the fallback against the method budget", () => {
  const budget = new Budget(8192);
  const options = { body: protectedReturn, fallback: caughtCall };
  const result = read({ ...options, budget });
  expect(result).toMatchObject({ status: "inferred" });
  expect(read({ ...options, budget: new Budget(budget.used) })).toEqual(result);
  expect(
    read({ ...options, budget: new Budget(budget.used - 1) }),
  ).toMatchObject({ status: "limited" });
});

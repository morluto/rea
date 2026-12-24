import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";

const uri = "http://adobe.com/AS3/2006/builtin";
const infer = (
  code: readonly number[],
  {
    namespace = uri,
    kind = 8,
    method = "toUpperCase",
    parameter = "text",
    qname = 7,
  } = {},
) => {
  const strings = [namespace, method, "String", parameter];
  const abc = inspectAbc(
    traceAbc(code, {
      constantPool: [
        1,
        1,
        1,
        strings.length + 1,
        ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
        3,
        kind,
        1,
        22,
        0,
        1,
        3,
        qname,
        1,
        2,
        7,
        2,
        3,
      ],
      signature: [1, 0, 0, 0, 128, 4],
      locals: 2,
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
const upper = [0xd1, 0x46, 1, 0, 0x80, 2, 0x48];
it("keeps the AS3 namespace on a built-in string method", () => {
  expect(infer(upper)).toEqual({
    status: "inferred",
    source: "return AVM2.coerce_s((text).AS3::toUpperCase());",
  });
});
it("reads an AS3-qualified member before it is called", () => {
  expect(infer([0xd1, 0x66, 1, 0x48])).toEqual({
    status: "inferred",
    source: "return (text).AS3::toUpperCase;",
  });
});
it("retains arguments of a call without a result", () => {
  expect(
    infer([0xd1, 0x24, 5, 0x4f, 1, 1, 0x47], { method: "charAt" }),
  ).toEqual({ status: "inferred", source: "(text).AS3::charAt(5);" });
});
it.each([
  { kind: 22 },
  { kind: 5 },
  { kind: 23 },
  { qname: 13 },
  { namespace: uri + "/" },
  { namespace: "https://adobe.com/AS3/2006/builtin" },
  { namespace: "", method: uri + ".toUpperCase" },
  { namespace: "", method: "AS3::toUpperCase" },
  { method: "name.with.dots" },
  { method: "private" },
  { parameter: "AS3" },
  { method: "bad()" },
])("does not invent a built-in access for %j", (options) => {
  expect(infer(upper, options)).toEqual({ status: "unsupported", offset: 1 });
});
it("keeps an ordinary public method unqualified", () => {
  expect(infer(upper, { kind: 22, namespace: "" })).toEqual({
    status: "inferred",
    source: "return AVM2.coerce_s((text).toUpperCase());",
  });
});

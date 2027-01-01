import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (type: string, fallback: number[]) => {
  const start = [
    0xd0, 0x30, 0x57, 0x2a, 0xd6, 0x30, 0x20, 0x86, 1, 0xd7, 0x20, 0x82, 0x63,
    4,
  ];
  const code = [...start, 0xd1, 0x63, 4, 0x62, 4, 0x48];
  const handler = [0xd0, 0x30, 0xd2, 0x30, 0x80, 1, 0xd7, ...fallback];
  const abc = inspectAbc(
    traceAbc([...code, ...handler], {
      constantPool: [
        1,
        1,
        1,
        2,
        Buffer.byteLength(type),
        ...Buffer.from(type),
        2,
        22,
        0,
        1,
        2,
        7,
        1,
        1,
      ],
      locals: 5,
      maxScope: 2,
      signature: [1, 0, 0, 0, 2],
      exceptions: [1, start.length, code.length, code.length, 1, 0],
    }),
    new Budget(8192),
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};
const store = [0xd3, 0x63, 4, 0x62, 4, 0x48];

it("assigns the typed exception to the same local as the successful value", () => {
  expect(read("Error", store)).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\ntry {\n  local4 = arg1;\n  return local4;\n} catch (caught3:Error) {\n  local4 = caught3;\n  return local4;\n}",
  });
});
it("points to the handler when an initialized local hides its type", () => {
  expect(read("local4", store)).toEqual({ status: "unsupported", offset: 20 });
});
it("still prevents writes from the local to the typed catch slot", () => {
  expect(read("Error", [0x62, 4, 0xd7, 0xd3, 0x48])).toEqual({
    status: "unsupported",
    offset: 29,
  });
});

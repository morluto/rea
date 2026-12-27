import { it, expect } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const read = (bytes: number[], version = 7, budget = 8192) =>
  inferAvm1(Buffer.from([...bytes, 0]), version, new Budget(budget));
const push = (word: string) => [
  0x96,
  word.length + 2,
  0,
  0,
  ...Buffer.from(word),
  0,
];
const raise = [...push("oops"), 0x2a];
const handled = [...push("err"), 0x1c, 0x26];
const block = (
  body: number[],
  caught?: number[],
  cleanup?: number[],
  variable = "err",
) => {
  const count = (a: number[] | undefined) => [
    (a?.length ?? 0) & 255,
    (a?.length ?? 0) >> 8,
  ];
  const flags = (caught ? 1 : 0) | (cleanup ? 2 : 0);
  const header = [
    flags,
    ...count(body),
    ...count(caught),
    ...count(cleanup),
    ...Buffer.from(caught ? variable : ""),
    0,
  ];
  return [
    0x8f,
    header.length,
    0,
    ...header,
    ...body,
    ...(caught ?? []),
    ...(cleanup ?? []),
  ];
};
it("reads a named handler, cleanup and following timeline commands", () => {
  expect(read([...block(raise, handled, [7]), 6])).toEqual({
    status: "inferred",
    source:
      'try {\n  throw "oops";\n} catch (err) {\n  trace(err);\n} finally {\n  stop();\n}\nplay();',
  });
});
it("ignores the catch register flag when only a finally block is present", () => {
  const finalOnly = [0x8f, 8, 0, 6, 1, 0, 0, 0, 1, 0, 2, 7, 6];
  expect(read(finalOnly)).toEqual({
    status: "inferred",
    source: "try {\n  stop();\n} finally {\n  play();\n}",
  });
});
it("does not invent absent handlers", () => {
  expect(read(block([7], [], undefined))).toMatchObject({
    source: "try {\n  stop();\n} catch (err) {}",
  });
  expect(read(block([6], undefined, [7]))).toMatchObject({
    source: "try {\n  play();\n} finally {\n  stop();\n}",
  });
});
it("keeps the nested throw inside the right catch", () => {
  expect(
    read(
      block(
        block(raise, [...push("err"), 0x1c, 0x2a]),
        [7],
        undefined,
        "other",
      ),
    ),
  ).toMatchObject({
    source:
      'try {\n  try {\n    throw "oops";\n  } catch (err) {\n    throw err;\n  }\n} catch (other) {\n  stop();\n}',
  });
});
it("preserves a constant pool inherited from the surrounding block", () => {
  expect(
    read([
      0x88,
      4,
      0,
      1,
      0,
      120,
      0,
      ...block([0x96, 2, 0, 8, 0, 0x2a], handled),
    ]),
  ).toMatchObject({
    source: 'try {\n  throw "x";\n} catch (err) {\n  trace(err);\n}',
  });
});
it("supports terminal throws outside a handler", () => {
  expect(read(raise)).toEqual({ status: "inferred", source: 'throw "oops";' });
  expect(read([0x2a])).toEqual({ status: "malformed", offset: 0 });
  expect(read([...raise, 6])).toMatchObject({ status: "unsupported" });
});
it.each([
  [0x8f, 0, 0],
  [0x8f, 8, 0, 1, 0, 0, 0, 0, 0, 0, 65],
  block([7], [6]).with(4, 9),
  block([7], [6]).with(3, 2),
  block([7], undefined, [6]).with(3, 1),
  block([7], [6]).with(6, 255),
  block([7], [6], [4]).with(8, 2),
  block([0x96, 1, 0], handled),
  block([0], handled),
  block([7], [0]),
  block([7], [6], [0]),
])("rejects inconsistent sizes or a nested end record %#", (...bytes) => {
  expect(read(bytes)).toMatchObject({ status: "malformed" });
});
it.each([
  block([7], [6]).with(3, 9),
  block([7], [6], undefined, "bad name"),
  block([7], [6], undefined, "trace"),
  block([7], [6], undefined, "class"),
  block([7]),
  block([7], [0x88, 2, 0, 0, 0]),
  block([0x99, 2, 0, 0, 0], [6]),
  block([...push("x")], [6]),
  [...push("x"), ...block([7], [6]), 0x26],
  [0x8f, 8, 0, 5, 1, 0, 1, 0, 0, 0, 2, 7, 6],
])("leaves ambiguous dispatch and inconsistent state opaque %#", (...bytes) => {
  expect(read(bytes)).toMatchObject({ status: "unsupported" });
});
it("reports the nested instruction offset", () => {
  expect(read(block([7], [0x26]))).toEqual({ status: "malformed", offset: 15 });
});
it("declines earlier versions", () => {
  expect(read(raise, 6)).toMatchObject({ status: "unsupported" });
  expect(read(block([7], [6]), 6)).toMatchObject({ status: "unsupported" });
});
it("applies the same depth and text allowances to protected blocks", () => {
  let bytes = [7];
  for (let i = 0; i < 33; i++) bytes = block(bytes, []);
  expect(read(bytes, 7, 1_000_000)).toMatchObject({ status: "limited" });
  const small = block(raise, handled, [7]);
  expect(read(small, 7, small.length + 40)).toMatchObject({
    status: "limited",
  });
});

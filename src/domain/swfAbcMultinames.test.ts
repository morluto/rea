import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";

const read = (
  code: number[],
  {
    kind = 9,
    ns = 22,
    uri = "",
    name = "draw",
    members = [1],
    index = 1,
    nameIndex = 2,
  } = {},
) => {
  const strings = [uri, name];
  const pool = [
    1,
    1,
    1,
    strings.length + 1,
    ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
    3,
    ns,
    1,
    22,
    0,
    2,
    members.length,
    ...members,
    2,
    kind,
    nameIndex,
    index,
  ];
  return inspectAbc(
    traceAbc(code, {
      constantPool: pool,
      signature: [1, 1, 1, 0, 0],
      locals: 2,
    }),
    new Budget(4096),
  );
};
const method = (...args: Parameters<typeof read>) => {
  const abc = read(...args);
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!;
};
it("keeps the name of an unambiguous public multiname in declarations and code", () => {
  expect(method([0xd1, 0x46, 1, 0, 0x48])).toMatchObject({
    parameters: [{ name: null, declared_type: "draw" }],
    return_type: "draw",
    reconstruction: { status: "inferred", source: "return (arg1).draw();" },
  });
});
it("resolves a matching scope lookup using the same public set", () => {
  expect(method([0x5d, 1, 0x66, 1, 0x48]).reconstruction).toEqual({
    status: "inferred",
    source: "return draw;",
  });
});
it("keeps a package reference qualified in a declaration and lexical lookup", () => {
  expect(
    method([0x60, 1, 0x48], { uri: "game.ui", name: "Widget" }),
  ).toMatchObject({
    return_type: "game.ui.Widget",
    reconstruction: { status: "inferred", source: "return game.ui.Widget;" },
  });
});
it.each([
  { kind: 14 },
  { ns: 5 },
  { ns: 8 },
  { ns: 23 },
  { members: [1, 2] },
  { members: [0] },
  { members: [] },
  { index: 0 },
  { nameIndex: 0 },
])("leaves ambiguous multinames unresolved in %j", (options) => {
  expect(method([0x60, 1, 0x48], options)).toMatchObject({
    return_type: null,
    reconstruction: { status: "unsupported", offset: 0 },
  });
});
it.each([{ index: 2 }, { members: [1, 3] }, { nameIndex: 3 }])(
  "checks indices even when a multiname is not used in code %j",
  (options) => {
    expect(read([0x47], options)).toMatchObject({ status: "malformed" });
  },
);
it.each([
  { name: "a.b" },
  { name: "a.b", uri: "pkg" },
  { name: "class" },
  { uri: "bad-name" },
])("does not turn an invalid component into a path %j", (options) => {
  expect(method([0x60, 1, 0x48], options).reconstruction).toMatchObject({
    status: "unsupported",
  });
});
it("does not treat an explicit namespace as an object path", () => {
  expect(
    method([0xd1, 0x66, 1, 0x48], { uri: "game.ui" }).reconstruction,
  ).toEqual({ status: "unsupported", offset: 1 });
});

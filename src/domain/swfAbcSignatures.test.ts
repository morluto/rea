import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";

const signature = [2, 1, 1, 0, 1, 128, 2, 0];
const fixture = traceAbc([0x47], {
  withClass: true,
  bodyIndex: 1,
  signature,
  instanceTraits: [1, 1, 1, 0, 0],
});
const read = (bytes = fixture, n = 4096) => inspectAbc(bytes, new Budget(n));
const declared = {
  method_index: 0,
  name: "trace",
  parameters: [
    { name: "hello", declared_type: "trace" },
    { name: null, declared_type: null },
  ],
  return_type: "trace",
};

it("keeps interface signatures indexed by declaration, independent of body order", () => {
  const abc = read();
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.method_count).toBe(3);
  expect(abc.classes[0]!.instance_traits[0]!.method_index).toBe(0);
  expect(abc.methods_without_bodies).toEqual([
    declared,
    { method_index: 2, name: null, parameters: [], return_type: null },
  ]);
  expect(abc.methods).toMatchObject([
    { method_index: 1, parameters: [], code_bytes: 1 },
  ]);
});
it("omits the extra list when every declaration has a body", () => {
  const abc = read(traceAbc([0x47], { secondBody: [0x47] }));
  expect(abc).toMatchObject({ status: "decoded", method_count: 2 });
  expect(abc).not.toHaveProperty("methods_without_bodies");
});
it("checks for duplicate body indices before assigning unimplemented declarations", () => {
  expect(
    read(traceAbc([0x47], { bodyIndex: 1, secondBody: [0x47] })),
  ).toMatchObject({ status: "malformed" });
});
it("rejects an invalid reference on a declaration without code", () => {
  expect(
    read(
      traceAbc([0x47], {
        withClass: true,
        signature: [1, 1, 2, 0, 0],
        bodyIndex: 1,
      }),
    ),
  ).toMatchObject({ status: "malformed" });
});
it("accepts saved declarations without inventing offsets for them", () => {
  const abc = read();
  if (abc.status !== "decoded") throw new Error(abc.status);
  const parse = (declaration: unknown) =>
    swfScriptMetadataSchema.safeParse({
      kind: "swf-script",
      tag_code: 82,
      init_sprite_id: null,
      abc_flags: 0,
      abc_name: "example",
      normalized_tag_offset: 16,
      normalized_payload_offset: 27,
      abc: { ...abc, methods_without_bodies: [declaration] },
    }).success;
  expect(parse(declared)).toBe(true);
  expect(parse({ ...declared, method_index: -1 })).toBe(false);
  expect(
    parse({ ...declared, parameters: [{ name: 42, declared_type: null }] }),
  ).toBe(false);
  expect(parse({ ...declared, code_offset: 0 })).toBe(false);
});
it("charges for repeated type names even when there is no body", () => {
  const type = "Widget".repeat(20);
  const bytes = traceAbc([0x47], {
    withClass: true,
    bodyIndex: 1,
    constantPool: [
      1,
      1,
      1,
      2,
      type.length,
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
    signature: [12, 1, ...Array<number>(12).fill(1), 0, 0],
  });
  expect(read(bytes, 1750)).toMatchObject({ status: "limited" });
  expect(read(bytes, 4096)).toMatchObject({ status: "decoded" });
});

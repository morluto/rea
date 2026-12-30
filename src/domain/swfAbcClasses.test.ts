import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";

const names = ["model", "Catalog", "Base", "Labels", "NumericLabels"];
const inspect = (header: number[]) =>
  inspectAbc(
    traceAbc([0x47], {
      withClass: true,
      instanceHeader: header,
      constantPool: [
        1,
        1,
        1,
        6,
        ...names.flatMap((name) => [name.length, ...Buffer.from(name)]),
        3,
        22,
        1,
        24,
        1,
        1,
        5,
        7,
        1,
        2,
        7,
        1,
        3,
        7,
        1,
        4,
        7,
        1,
        5,
      ],
    }),
    new Budget(4096),
  );

it("distinguishes an interface and the interfaces it extends", () => {
  expect(inspect([4, 0, 5, 1, 3])).toMatchObject({
    classes: [
      {
        name: "model.NumericLabels",
        kind: "interface",
        is_sealed: true,
        is_final: false,
        base: null,
        interfaces: ["model.Labels"],
      },
    ],
  });
});
it("keeps the superclass, interfaces and initializer after a protected namespace", () => {
  expect(inspect([1, 2, 11, 2, 2, 3, 4])).toMatchObject({
    classes: [
      {
        name: "model.Catalog",
        kind: "class",
        is_sealed: true,
        is_final: true,
        base: "model.Base",
        interfaces: ["model.Labels", "model.NumericLabels"],
        instance_initializer: 0,
        class_initializer: 1,
      },
    ],
  });
});
it("accepts a wildcard namespace without consuming an extra field", () => {
  expect(inspect([1, 2, 8, 0, 1, 3])).toMatchObject({
    classes: [{ kind: "class", interfaces: ["model.Labels"] }],
  });
});
it.each([3, 127])("checks the protected namespace reference %i", (id) => {
  expect(inspect([1, 2, 8, id, 0])).toMatchObject({ status: "malformed" });
});
it("retains independent sealed and final bits", () => {
  expect(inspect([1, 2, 2, 0])).toMatchObject({
    classes: [{ kind: "class", is_sealed: false, is_final: true }],
  });
});
it("accepts older class records and validates new declarations", () => {
  const abc = inspect([1, 2, 3, 0]);
  if (abc.status !== "decoded") throw new Error(abc.status);
  const current = abc.classes[0]!;
  const previous = {
    name: current.name,
    base: current.base,
    interfaces: current.interfaces,
    instance_initializer: current.instance_initializer,
    class_initializer: current.class_initializer,
    instance_traits: current.instance_traits,
    class_traits: current.class_traits,
  };
  const parse = (row: unknown) =>
    swfScriptMetadataSchema.safeParse({
      kind: "swf-script",
      tag_code: 82,
      init_sprite_id: null,
      abc_flags: 0,
      abc_name: "example",
      normalized_tag_offset: 16,
      normalized_payload_offset: 32,
      abc: { ...abc, classes: [row] },
    }).success;
  expect(parse(previous)).toBe(true);
  expect(
    parse({ ...previous, kind: "interface", is_sealed: true, is_final: false }),
  ).toBe(true);
  expect(parse({ ...previous, kind: "prototype" })).toBe(false);
  expect(parse({ ...previous, is_final: 1 })).toBe(false);
  expect(parse({ ...previous, is_sealed: undefined })).toBe(false);
});

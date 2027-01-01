import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";
const read = (
  scriptTable: number[],
  instanceTraits: number[] = [0],
  budget = 4096,
) =>
  inspectAbc(
    traceAbc([0x47], { withClass: true, scriptTable, instanceTraits }),
    new Budget(budget),
  );

it("keeps class, function and slot exports aligned with their script initializers", () => {
  const abc = read([2, 0, 0, 2, 3, 1, 4, 1, 0, 1, 5, 2, 1, 1, 0, 3, 1, 0]);
  expect(abc).toMatchObject({
    script_initializers: [0, 2],
    script_traits: [
      [],
      [
        { kind: "class", class_index: 0, method_index: null, name: "trace" },
        { kind: "function", class_index: null, method_index: 1 },
        { kind: "slot", declared_type: "trace" },
      ],
    ],
  });
  if (abc.status !== "decoded") throw new Error(abc.status);
  const record = {
    kind: "swf-script",
    tag_code: 82,
    init_sprite_id: null,
    abc_flags: 0,
    abc_name: "app",
    normalized_tag_offset: 16,
    normalized_payload_offset: 26,
    abc,
  };
  expect(swfScriptMetadataSchema.safeParse(record).success).toBe(true);
  expect(
    swfScriptMetadataSchema.safeParse({
      ...record,
      abc: { ...abc, script_traits: [[{ kind: "getter" }]] },
    }).success,
  ).toBe(false);
});
it("omits the script table when there are no exports", () => {
  expect(read([1, 2, 0])).not.toHaveProperty("script_traits");
});
it.each([
  [0x11, "method", true, false],
  [0x22, "getter", false, true],
  [0x33, "setter", true, true],
  [1, "method", false, false],
] as const)(
  "preserves member flags %#",
  (flags, kind, is_final, is_override) => {
    expect(read([1, 2, 0], [1, 1, flags, 0, 0])).toMatchObject({
      classes: [
        { instance_traits: [{ kind, is_final, is_override, method_index: 0 }] },
      ],
    });
  },
);
it("keeps metadata references distinct from the override flag", () => {
  const abc = read([1, 2, 1, 1, 0x41, 0, 1, 0]);
  expect(abc).toMatchObject({
    script_traits: [[{ kind: "method", is_final: false, is_override: false }]],
  });
});
it.each([
  [1, 2, 1, 1, 4, 1, 1],
  [1, 2, 1, 1, 5, 1, 3],
  [1, 2, 1, 1, 0x41, 0, 1, 1, 0],
])("checks script export references %#", (...table) => {
  expect(read(table)).toMatchObject({ status: "malformed" });
});
it("includes every retained trait in the output budget", () => {
  const table = [
    1,
    2,
    16,
    ...Array.from({ length: 16 }, () => [1, 4, 1, 0]).flat(),
  ];
  expect(read(table, [0], 1400)).toMatchObject({ status: "limited" });
  expect(read(table)).toMatchObject({ status: "decoded" });
});

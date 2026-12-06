import { expect, it } from "vitest";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { buildNativePeFixture } from "../ManagedPe.fixture.js";
import { featureAssembly } from "../../../tests/fixtures/featureAssembly.js";
import { inventoryManagedFeatures } from "./ManagedFeatureInventory.js";

const inventory = (bytes: Buffer, maxEntries = 1024, maxTextBytes = 1 << 20) =>
  inventoryManagedFeatures(
    bytes,
    { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: bytes.length },
    {
      max_entries: maxEntries,
      max_text_bytes: maxTextBytes,
      max_metadata_representation_bytes: undefined,
    },
  );

const site = { method: "Demo.Program.Main", method_token: "0x06000002" };

it("lists enums, constant enum arguments and GUID literals with their CIL sites", () => {
  const result = inventory(featureAssembly());
  expect(result.enums).toEqual([
    {
      type: "Demo.Mode",
      token: "0x02000001",
      underlying_type: expect.any(String),
      kind_name: true,
      members: [
        { name: "Simple", value: "0" },
        { name: "Advanced", value: "5" },
      ],
      argument_sites: 2,
    },
  ]);
  expect(result.enum_arguments).toEqual([
    {
      enum: "Demo.Mode",
      defined_here: true,
      value: "5",
      member: "Advanced",
      callee: "Demo.Program.Use",
      parameter: 0,
      ...site,
      il_offset: 0,
    },
    {
      enum: "External.Shade",
      defined_here: false,
      value: "2",
      member: null,
      callee: "External.Painter.Paint",
      parameter: 0,
      ...site,
      il_offset: 6,
    },
    {
      enum: "Demo.Mode",
      defined_here: true,
      value: "0",
      member: "Simple",
      callee: "External.Painter.Paint",
      parameter: 1,
      ...site,
      il_offset: 7,
    },
  ]);
  expect(result.guid_literals).toEqual([
    { value: "44eca225-98f6-489c-b97a-03163e83ce7e", ...site, il_offset: 13 },
  ]);
  expect(result.coverage).toEqual({
    status: "complete",
    methods: 2,
    undecoded_methods: 0,
  });
});

it("refuses an inventory above max_entries or max_text_bytes by name", () => {
  for (const [entries, text, name] of [
    [3, 1 << 20, "max_entries"],
    [1024, 16, "max_text_bytes"],
  ] as const) {
    const thrown = (() => {
      try {
        inventory(featureAssembly(), entries, text);
      } catch (cause) {
        return cause;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(ParseFailureError);
    expect((thrown as ParseFailureError).failure).toMatchObject({
      kind: "limit",
      limit: { name },
    });
  }
});

it("refuses a file without a CLI header", () => {
  expect(() => inventory(buildNativePeFixture())).toThrow(ParseFailureError);
});

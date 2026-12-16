import { expect, it } from "vitest";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { buildNativePeFixture } from "../ManagedPe.fixture.js";
import {
  FIXTURE_GUID,
  featureAssembly,
} from "../../../tests/fixtures/featureAssembly.js";
import { inventoryManagedFeatures } from "./ManagedFeatureInventory.js";

const inventory = (
  bytes: Buffer,
  maxEntries = 1024,
  maxTextBytes = 1 << 20,
  maxMetadataRepresentationBytes?: number,
) =>
  inventoryManagedFeatures(
    bytes,
    { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: bytes.length },
    {
      max_entries: maxEntries,
      max_text_bytes: maxTextBytes,
      max_metadata_representation_bytes: maxMetadataRepresentationBytes,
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

it("names an unsigned enum's member from the bit pattern its constant pushes", () => {
  const result = inventory(featureAssembly({ unsigned: true }));
  expect(result.enums[0]).toMatchObject({
    underlying_type: "u4",
    members: [
      { name: "Simple", value: "0" },
      { name: "Advanced", value: "4294967295" },
    ],
  });
  expect(result.enum_arguments[0]).toMatchObject({
    value: "4294967295",
    member: "Advanced",
  });
});

it("reads a modified enum parameter's type from the signature, not its rendering", () => {
  const result = inventory(featureAssembly({ modifier: true }));
  expect(result.enum_arguments[0]).toMatchObject({
    enum: "Demo.Mode",
    member: "Advanced",
    callee: "Demo.Program.Use",
  });
});

it("counts a malformed method body and keeps the rest of the inventory", () => {
  const result = inventory(featureAssembly({ brokenUse: true }));
  expect(result.coverage).toEqual({
    status: "partial",
    methods: 2,
    undecoded_methods: 1,
  });
  expect(result.enums).toHaveLength(1);
  expect(result.enum_arguments).toHaveLength(3);
});

it("keeps a literal's metadata issue in coverage", () => {
  const bytes = featureAssembly();
  // Clear the GUID literal's required terminal flag.
  const text = Buffer.from(FIXTURE_GUID, "utf16le");
  const at = bytes.indexOf(text) + text.length;
  expect(bytes[at]).toBe(1);
  bytes[at] = 0;
  const result = inventory(bytes);
  expect(result.guid_literals).toHaveLength(1);
  expect(result.coverage.status).toBe("partial");
});

it("names a nested enum the same way in its definition and at its call sites", () => {
  const result = inventory(featureAssembly({ nested: true }));
  const name = result.enums[0]?.type;
  expect(name).toBe("Demo.Program/Mode");
  expect(result.enum_arguments[0]).toMatchObject({
    enum: name,
    member: "Advanced",
  });
});

it("lists the enums of a core library, which defines System.Enum itself", () => {
  const result = inventory(featureAssembly({ coreLibrary: true }));
  expect(result.enums).toEqual([
    {
      type: "Demo.Mode",
      token: "0x02000001",
      underlying_type: "i4",
      kind_name: true,
      members: [
        { name: "Simple", value: "0" },
        { name: "Advanced", value: "5" },
      ],
      argument_sites: 2,
    },
  ]);
  expect(result.enum_arguments).toMatchObject([
    { enum: "Demo.Mode", defined_here: true, member: "Advanced" },
    { enum: "External.Shade", defined_here: false, member: null },
    { enum: "Demo.Mode", defined_here: true, member: "Simple" },
  ]);
});

it("marks coverage partial when a callee signature references a missing TypeDef", () => {
  const result = inventory(featureAssembly({ brokenUseSignature: true }));
  expect(result.coverage).toEqual({
    status: "partial",
    methods: 2,
    undecoded_methods: 0,
  });
  expect(result.enum_arguments.map((site) => site.callee)).toEqual([
    "External.Painter.Paint",
    "External.Painter.Paint",
  ]);
  expect(
    result.limitations.some((line) => line.includes("metadata issue")),
  ).toBe(true);
});

it("charges retained callee parameter caches against max_metadata_representation_bytes", () => {
  // 80 distinct callees x 50 i4 parameters = 4000 cached slots (64 KiB retained)
  // while each individual signature is small (~13 KiB transient) and emits no extra rows.
  const wide = featureAssembly({ wideCallees: { count: 80, params: 50 } });
  const narrow = featureAssembly({ wideCallees: { count: 80, params: 1 } });
  // A budget that fits the narrow callees must reject the wide parameter cache.
  const budget = 95_000;
  expect(inventory(narrow, 1024, 1 << 20, budget).coverage.status).toBe(
    "complete",
  );
  const thrown = (() => {
    try {
      inventory(wide, 1024, 1 << 20, budget);
    } catch (cause) {
      return cause;
    }
    return undefined;
  })();
  expect(thrown).toBeInstanceOf(ParseFailureError);
  expect((thrown as ParseFailureError).failure).toMatchObject({
    kind: "limit",
    limit: { name: "max_metadata_representation_bytes" },
  });
});

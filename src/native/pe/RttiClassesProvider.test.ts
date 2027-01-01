import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { PeFixtureMachine } from "../../../tests/fixtures/peImage.js";
import {
  buildRttiImage,
  type RttiFixtureClass,
  type RttiFixtureOptions,
} from "../../../tests/fixtures/rttiImage.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  CPP_CLASS_LIMITATIONS,
  inspectCppClassesInputSchema,
  type InspectCppClassesInput,
} from "../../domain/native/cppClasses.js";
import { ok } from "../../domain/result.js";
import { CppClassesProvider } from "../cpp/CppClassesProvider.js";

const inspectBytes = async (
  bytes: Buffer,
  input: Partial<InspectCppClassesInput> = {},
) => {
  const path = join(await createTestTempDirectory("rea-rtti-"), "app.exe");
  await writeFile(path, bytes);
  const provider = new CppClassesProvider();
  try {
    const result = await provider.inspect(
      inspectCppClassesInputSchema.parse({ path, ...input }),
    );
    if (!result.ok) return result;
    if (result.value.source !== "msvc-rtti") throw new Error("Expected RTTI");
    return ok(result.value);
  } finally {
    await provider.close();
  }
};

type Image = ReturnType<typeof buildRttiImage>;

const report = async (
  bytes: Buffer,
  input: Partial<InspectCppClassesInput> = {},
) => {
  const result = await inspectBytes(bytes, input);
  if (!result.ok) throw result.error;
  return result.value;
};

const ROOT: RttiFixtureClass = {
  type: ".?AVShape@app@@",
  vftables: [{ slots: ["code", "code"] }],
};
const CIRCLE: RttiFixtureClass = {
  type: ".?AVCircle@app@@",
  bases: [{ type: ROOT.type }],
  vftables: [{ slots: ["jump", "import", "adjust"] }],
};

const DIAMOND: readonly RttiFixtureClass[] = [
  { type: ".?AUStream@@" },
  { type: ".?AVInput@@", bases: [{ type: ".?AUStream@@", virtual: [8, 4] }] },
  { type: ".?AVLock@@" },
  {
    type: ".?AVBoth@@",
    bases: [
      { type: ".?AVInput@@", contained: 1 },
      { type: ".?AUStream@@", virtual: [8, 4] },
      { type: ".?AVLock@@", offset: 24, attributes: 0x4d },
    ],
    vftables: [
      { slots: ["code"] },
      { objectOffset: 24, displacement: 4, slots: ["code", "code"] },
    ],
  },
];

describe.each<PeFixtureMachine>(["x86", "x64", "arm64"])(
  "%s images",
  (machine) => {
    it("ties each class to its bases and to the functions of its vftable", async () => {
      const image = buildRttiImage([ROOT, CIRCLE], { machine });
      const [root, circle] = image.vftables;
      const value = await report(image.bytes, { slots: true });
      expect(value).toMatchObject({
        source: "msvc-rtti",
        format: image.width === 8 ? "pe32-plus" : "pe32",
        coverage: {
          status: "complete",
          total_classes: 2,
          classes_with_vftable: 2,
          unknown_hierarchies: 0,
          vftables: 2,
        },
        classes: [
          {
            index: 0,
            tag: "class",
            name: "app::Shape",
            type_name: ROOT.type,
            type_descriptor_rva: hex(image.descriptors.get(ROOT.type)!),
            hierarchy: "read",
            bases: [],
            vftables: [
              {
                rva: hex(root!.rva),
                locator_rva: hex(root!.locator),
                slot_count: 2,
                slots: root!.slots.map(({ body }) => hex(body)),
              },
            ],
          },
          {
            name: "app::Circle",
            bases: [
              {
                index: 0,
                name: "app::Shape",
                depth: 1,
                offset: 0,
                virtual: null,
                accessible: true,
              },
            ],
            vftables: [
              {
                slot_count: 3,
                slots: circle!.slots.map(({ body }) => hex(body)),
                imported_slots: [
                  {
                    slot: 1,
                    kind: "import",
                    module: "mfc140u.dll",
                    ordinal: 1,
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(value.limitations).toEqual([
        CPP_CLASS_LIMITATIONS.scope,
        CPP_CLASS_LIMITATIONS.slots,
      ]);
    });

    it("keeps nesting, virtual bases, private bases and secondary vftables", async () => {
      const image = buildRttiImage(DIAMOND, { machine });
      const { classes, coverage } = await report(image.bytes);
      const both = classes.find(({ name }) => name === "Both")!;
      expect(both.bases).toMatchObject([
        { name: "Input", depth: 1, virtual: null, accessible: true },
        {
          name: "Stream",
          depth: 2,
          virtual: { vbtable_pointer_offset: 8, vbtable_offset: 4 },
        },
        { name: "Lock", depth: 1, offset: 24, accessible: false },
      ]);
      expect(both.vftables).toMatchObject([
        { object_offset: 0, constructor_displacement: 0, slot_count: 1 },
        { object_offset: 24, constructor_displacement: 4, slot_count: 2 },
      ]);
      expect(both.vftables.every((table) => !("slots" in table))).toBe(true);
      expect(classes.find(({ name }) => name === "Input")).toMatchObject({
        hierarchy: "read",
        bases: [{ name: "Stream" }],
        vftables: [],
      });
      expect(coverage).toMatchObject({
        status: "complete",
        classes_with_vftable: 1,
        unknown_hierarchies: 0,
      });
    });
  },
);

it("finds the classes whose vftable reaches a function, also through a thunk", async () => {
  const image = buildRttiImage([ROOT, CIRCLE]);
  const { body, entry } = image.vftables[1]!.slots[0]!;
  for (const rva of [body, entry])
    for (const address of [
      hex(rva),
      `0X${hex(rva).slice(2)}`,
      `0X${hex(rva).slice(2).toUpperCase()}`,
    ])
      expect(
        await report(image.bytes, { function_address: address }),
      ).toMatchObject({
        page: { total: 1, returned: 1, next_offset: null },
        classes: [{ index: 1, name: "app::Circle" }],
      });
  expect(
    (await report(image.bytes, { function_address: "0x1" })).page.total,
  ).toBe(0);
});

it.each<readonly [PeFixtureMachine, string, readonly number[], boolean]>([
  ["x64", "sub rcx, 8", [0x48, 0x83, 0xe9, 0x08], true],
  ["x64", "sub rcx, 400", [0x48, 0x81, 0xe9, 0x90, 0x01, 0, 0], true],
  ["x64", "add rcx, -16", [0x48, 0x83, 0xc1, 0xf0], false],
  ["x86", "add ecx, -8", [0x83, 0xc1, 0xf8], false],
  ["x86", "sub [esp+4], 4", [0x83, 0x6c, 0x24, 0x04, 0x04], true],
  ["x86", "inc ecx", [0x41], false],
])(
  "on %s resolves %s before a jump: %s",
  async (machine, _, bytes, follows) => {
    const image = buildRttiImage([CIRCLE, ROOT], { machine });
    const { body, entry } = image.vftables[0]!.slots[2]!;
    const at = image.fileOffset(entry);
    Buffer.from([...bytes, 0xe9]).copy(image.bytes, at);
    const end = bytes.length + 5;
    image.bytes.writeInt32LE(body - entry - end, at + end - 4);
    const value = await report(image.bytes, { slots: true });
    expect(value.classes[0]!.vftables[0]!.slots![2]).toBe(
      hex(follows ? body : entry),
    );
  },
);

it("selects by name and pages the selection", async () => {
  const { bytes } = buildRttiImage([ROOT, CIRCLE, ...DIAMOND]);
  expect(await report(bytes, { name: "app::", limit: 1 })).toMatchObject({
    coverage: { total_classes: 6 },
    page: { total: 2, returned: 1, next_offset: 1 },
    classes: [{ name: "app::Shape" }],
  });
  expect(
    await report(bytes, { name: "app::", limit: 1, offset: 1 }),
  ).toMatchObject({
    page: { next_offset: null },
    classes: [{ name: "app::Circle" }],
  });
  expect(await report(bytes, { limit: 0 })).toMatchObject({
    page: { total: 6, returned: 0, next_offset: 0 },
    classes: [],
  });
});

it.each([true, false])(
  "uses base relocations to end a vftable (present: %s)",
  async (relocations) => {
    const image = buildRttiImage([ROOT], { relocations });
    const [{ rva, slots }] = image.vftables as [(typeof image.vftables)[0]];
    const start = image.fileOffset(rva);
    image.bytes.copy(image.bytes, start + slots.length * 8, start, start + 8);
    const value = await report(image.bytes);
    expect(value.classes[0]!.vftables[0]!.slot_count).toBe(relocations ? 2 : 3);
    expect(value.limitations.includes(CPP_CLASS_LIMITATIONS.fixed)).toBe(
      !relocations,
    );
  },
);

const RELOCATION_ENTRY = 0x98 + 112 + 5 * 8;
it.each<readonly [string, (image: Image) => void]>([
  [
    "end in a damaged block",
    ({ bytes, fileOffset, relocationDirectory }) =>
      bytes.writeUInt32LE(0x7ffffffe, fileOffset(relocationDirectory![0]) + 4),
  ],
  [
    "have an odd size that cuts a block",
    ({ bytes, relocationDirectory }) =>
      bytes.writeUInt32LE(relocationDirectory![1] - 1, RELOCATION_ENTRY + 4),
  ],
  [
    "end inside a block header",
    ({ bytes, fileOffset, relocationDirectory }) => {
      const [rva] = relocationDirectory!;
      const block = bytes.readUInt32LE(fileOffset(rva) + 4);
      bytes.writeUInt32LE(block + 4, RELOCATION_ENTRY + 4);
    },
  ],
  [
    "name no address",
    ({ bytes, fileOffset, relocationDirectory }) => {
      const [rva, size] = relocationDirectory!;
      bytes.fill(0, fileOffset(rva) + 8, fileOffset(rva) + size);
      bytes.writeUInt32LE(size, fileOffset(rva) + 4);
    },
  ],
  [
    "lie outside the sections",
    ({ bytes }) => bytes.writeUInt32LE(0x4fff, RELOCATION_ENTRY),
  ],
])("does not trust relocations that %s", async (_, damage) => {
  const image = buildRttiImage([ROOT]);
  damage(image);
  const value = await report(image.bytes);
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.fixed);
  expect(value.classes[0]!.vftables).toHaveLength(1);
});

it("lists a class that only a throw or typeid names without its bases", async () => {
  const { bytes } = buildRttiImage([ROOT, { type: ".?AUFailure@@" }]);
  const value = await report(bytes);
  expect(value.classes[1]).toMatchObject({
    tag: "struct",
    name: "Failure",
    hierarchy: "not-found",
    bases: [],
    vftables: [],
  });
  expect(value.coverage).toMatchObject({
    status: "complete",
    unknown_hierarchies: 1,
  });
});

const circleBase = (image: Image, index: number): number =>
  image.fileOffset(image.baseDescriptors.get(CIRCLE.type)![index]!);
const circleHierarchy = (image: Image): number =>
  image.fileOffset(image.hierarchies.get(CIRCLE.type)!);

it.each<readonly [string, (image: Image) => void]>([
  [
    "starts with another class",
    (image) =>
      image.bytes.writeUInt32LE(
        image.descriptors.get(ROOT.type)!,
        circleBase(image, 0),
      ),
  ],
  [
    "names an address that is not a class",
    (image) => image.bytes.writeUInt32LE(0x2000, circleBase(image, 1)),
  ],
  [
    "nests bases past its end",
    (image) => image.bytes.writeUInt32LE(5, circleBase(image, 1) + 4),
  ],
  [
    "declares more bases than the section holds",
    (image) =>
      image.bytes.writeUInt32LE(0xffffffff, circleHierarchy(image) + 8),
  ],
  [
    "declares no entries",
    (image) => image.bytes.writeUInt32LE(0, circleHierarchy(image) + 8),
  ],
])("reports unknown bases when the hierarchy %s", async (_, damage) => {
  const image = buildRttiImage([ROOT, CIRCLE]);
  damage(image);
  const value = await report(image.bytes);
  expect(value.classes).toMatchObject([
    { hierarchy: "read" },
    { hierarchy: "unreadable", bases: [], vftables: [{ slot_count: 3 }] },
  ]);
  expect(value.coverage).toMatchObject({
    status: "partial",
    unknown_hierarchies: 1,
  });
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.hierarchy);
});

it("ignores a 64-bit locator that does not name its own address", async () => {
  const image = buildRttiImage([ROOT]);
  const { locator } = image.vftables[0]!;
  image.bytes.writeUInt32LE(locator + 8, image.fileOffset(locator) + 20);
  expect(await report(image.bytes)).toMatchObject({
    coverage: { total_classes: 1, vftables: 0 },
    classes: [{ vftables: [] }],
  });
});

it("keeps the encoded name of a class local to a function", async () => {
  const type = ".?AUmarshaler@?1??make@impl@@YAHX@Z@";
  const { bytes } = buildRttiImage([{ ...ROOT, type }]);
  const value = await report(bytes);
  expect(value.classes[0]).toMatchObject({ name: type, type_name: type });
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.names);
});

it.each([
  ["UTF-8", Buffer.from("Café"), "Café", false],
  ["another encoding", Buffer.from("Caf\u00e9", "latin1"), "Caf\u00e9", true],
] as const)("keeps a class name in %s", async (_, encoded, name, noted) => {
  const type = `.?AU${encoded.toString("latin1")}@@`;
  const { bytes } = buildRttiImage([{ ...ROOT, type }]);
  const value = await report(bytes);
  expect(value.classes[0]).toMatchObject({ name, vftables: [{}] });
  expect(value.limitations.includes(CPP_CLASS_LIMITATIONS.encoding)).toBe(
    noted,
  );
});

it("explains an image without RTTI", async () => {
  const { bytes } = buildRttiImage([]);
  expect(await report(bytes)).toMatchObject({
    coverage: { status: "complete", total_classes: 0 },
    limitations: [CPP_CLASS_LIMITATIONS.scope, CPP_CLASS_LIMITATIONS.none],
  });
});

it("keeps an unresolved import when the import table is damaged", async () => {
  const { bytes } = buildRttiImage([ROOT, CIRCLE]);
  bytes.writeUInt32LE(0x7ffffff0, 0x98 + 112 + 8);
  expect(await report(bytes, { slots: true })).toMatchObject({
    coverage: { status: "partial" },
    classes: [
      {},
      { vftables: [{ imported_slots: [{ slot: 1, module: null }] }] },
    ],
    limitations: expect.arrayContaining([CPP_CLASS_LIMITATIONS.imports]),
  });
});

it("refuses an image with more records than max_records", async () => {
  const { bytes } = buildRttiImage([ROOT, CIRCLE]);
  const records = 2 + 2 + 3 + 5;
  expect((await inspectBytes(bytes, { max_records: records })).ok).toBe(true);
  expect(await inspectBytes(bytes, { max_records: records - 1 })).toMatchObject(
    {
      ok: false,
      error: {
        limit: { parameter: "max_records", effective_value: records - 1 },
      },
    },
  );
});

it.each([{ slots: true }, { function_address: "0x1000" }])(
  "refuses %o for MFC records",
  (input) => {
    expect(
      inspectCppClassesInputSchema.safeParse({
        path: "/app.exe",
        kind: "mfc",
        ...input,
      }).error?.issues,
    ).toMatchObject([{ path: [Object.keys(input)[0]] }]);
  },
);

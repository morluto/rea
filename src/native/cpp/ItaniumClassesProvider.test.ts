import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildItaniumImage,
  ITANIUM_DATA_OFFSET,
  type ElfFixtureMachine,
  type ItaniumFixtureClass,
  type ItaniumFixtureOptions,
} from "../../../tests/fixtures/itaniumImage.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  CPP_CLASS_LIMITATIONS,
  inspectCppClassesInputSchema,
  type InspectCppClassesInput,
} from "../../domain/native/cppClasses.js";
import { ok } from "../../domain/result.js";
import { withStableArtifactHandle } from "../../resources/index.js";
import { ElfPointerImage } from "../elf/ElfPointerImage.js";
import { CppClassesProvider } from "./CppClassesProvider.js";

const inspectBytes = async (
  bytes: Buffer,
  input: Partial<InspectCppClassesInput> = {},
) => {
  const path = join(await createTestTempDirectory("rea-itanium-"), "lib.so");
  await writeFile(path, bytes);
  const provider = new CppClassesProvider();
  try {
    const result = await provider.inspect(
      inspectCppClassesInputSchema.parse({ path, ...input }),
    );
    if (!result.ok) return result;
    if (result.value.source !== "itanium-rtti")
      throw new Error("Expected Itanium RTTI");
    return ok(result.value);
  } finally {
    await provider.close();
  }
};

const report = async (
  bytes: Buffer,
  input: Partial<InspectCppClassesInput> = {},
) => {
  const result = await inspectBytes(bytes, input);
  if (!result.ok) throw result.error;
  return result.value;
};

const PURE = { symbol: "__cxa_pure_virtual" } as const;
const SHAPE: ItaniumFixtureClass = {
  type: "N3app5ShapeE",
  vftables: [{ slots: [null, null, PURE, "code"] }],
};
const NAMED: ItaniumFixtureClass = {
  type: "5Named",
  vftables: [{ slots: ["code"] }],
};
const CIRCLE: ItaniumFixtureClass = {
  type: "N3app6CircleE",
  bases: [{ type: SHAPE.type }, { type: NAMED.type, offset: 16, hidden: true }],
  vftables: [
    { slots: ["code", "code", "code"] },
    { objectOffset: 16, slots: ["code"] },
  ],
};
const PROGRAM = [SHAPE, NAMED, CIRCLE];

const IMAGES = (
  ["x86_64", "aarch64", "arm", "x86"] satisfies ElfFixtureMachine[]
).flatMap((machine) =>
  (["imported", "copied", "linked"] as const).map((runtime) => ({
    machine,
    runtime,
  })),
) satisfies ItaniumFixtureOptions[];

describe.each(IMAGES)("$machine with $runtime runtime", (options) => {
  it("ties each class to its bases and to the functions of its vftables", async () => {
    const image = buildItaniumImage(PROGRAM, options);
    const value = await report(image.bytes, { slots: true });
    const functions = (type: string, table = 0): (string | null)[] =>
      image.vftables
        .filter((row) => row.type === type)
        [table]!.slots.map((slot) =>
          slot === null
            ? null
            : hex(options.machine === "arm" ? slot - 1 : slot),
        );
    const own = value.classes.filter(
      ({ type_name: type }) => !type.startsWith("N10__cxxabiv1"),
    );
    expect(value).toMatchObject({
      source: "itanium-rtti",
      format: "elf",
      bits: image.width * 8,
      coverage: {
        status: "complete",
        total_classes: options.runtime === "linked" ? 6 : 3,
        unknown_hierarchies: 0,
      },
    });
    expect(own).toEqual([
      expect.objectContaining({
        name: "app::Shape",
        type_info_address: hex(image.typeInfos.get(SHAPE.type)!),
        hierarchy: "read",
        bases: [],
        vftables: [
          {
            address: hex(
              image.vftables.find((r) => r.type === SHAPE.type)!.address,
            ),
            object_offset: 0,
            slot_count: 4,
            slots: functions(SHAPE.type),
            imported_slots: [{ slot: 2, symbol: PURE.symbol }],
          },
        ],
      }),
      expect.objectContaining({ name: "Named", bases: [] }),
      expect.objectContaining({
        name: "app::Circle",
        bases: [
          {
            index: own[0]!.index,
            name: "app::Shape",
            offset: 0,
            virtual: null,
            accessible: true,
          },
          {
            index: own[1]!.index,
            name: "Named",
            offset: 16,
            virtual: null,
            accessible: false,
          },
        ],
        vftables: [
          expect.objectContaining({
            object_offset: 0,
            slots: functions(CIRCLE.type),
          }),
          expect.objectContaining({
            object_offset: 16,
            slots: functions(CIRCLE.type, 1),
          }),
        ],
      }),
    ]);
  });

  it("names a base class from another library", async () => {
    const { bytes } = buildItaniumImage(
      [
        {
          type: "6Broken",
          bases: [{ type: "St13runtime_error", imported: true }],
        },
        {
          type: "6Stream",
          bases: [
            { type: "4Base", imported: true, offset: -24, virtual: true },
          ],
        },
      ],
      options,
    );
    const value = await report(bytes);
    expect(value.coverage.status).toBe("complete");
    expect(value.classes.slice(-2)).toMatchObject([
      {
        bases: [
          { index: null, name: "std::runtime_error", offset: 0, virtual: null },
        ],
      },
      {
        bases: [
          {
            index: null,
            name: "Base",
            offset: null,
            virtual: { vftable_offset: -24 },
          },
        ],
      },
    ]);
  });
});

it("selects by name and by function, including Thumb addresses", async () => {
  const image = buildItaniumImage(PROGRAM, { machine: "arm" });
  const thumb = image.vftables.at(-1)!.slots[0]!;
  for (const address of [thumb, thumb - 1])
    for (const spelled of [
      hex(address),
      `0X${hex(address).slice(2)}`,
      `0X${hex(address).slice(2).toUpperCase()}`,
    ])
      expect(
        await report(image.bytes, { function_address: spelled }),
      ).toMatchObject({
        page: { total: 1 },
        classes: [{ name: "app::Circle" }],
      });
  expect(await report(image.bytes, { name: "app::", limit: 1 })).toMatchObject({
    page: { total: 2, returned: 1, next_offset: 1 },
    classes: [{ name: "app::Shape" }],
  });
});

it.each([
  ["an abstract class", ["code", null, null, PURE], 0, 4],
  ["an abstract class with a later gap", [PURE, null, null, "code"], 0, 4],
] as const)("counts the slots of %s", async (_, slots, untyped, count) => {
  const { bytes } = buildItaniumImage([
    { type: "4Task", vftables: [{ slots, followedByUntyped: untyped }] },
  ]);
  const value = await report(bytes);
  expect(value.classes[0]!.vftables).toMatchObject([{ slot_count: count }]);
});

it.each([1, 2, 5])(
  "lists functions after %i empty slots as possible",
  async (empty) => {
    const image = buildItaniumImage([
      {
        type: "4Task",
        vftables: [
          { slots: ["code", ...Array<null>(empty).fill(null), "code", "code"] },
        ],
      },
    ]);
    const first = image.vftables[0]!.slots[0];
    const last = image.vftables[0]!.slots.at(-1);
    const value = await report(image.bytes, {
      slots: true,
      function_address: hex(last!),
    });
    expect(value).toMatchObject({
      coverage: { status: "partial" },
      classes: [
        {
          vftables: [
            {
              slot_count: 1,
              slots: [hex(first!)],
              possible_slots: {
                first: 1 + empty,
                count: 2,
                slots: [expect.any(String), hex(last!)],
              },
            },
          ],
        },
      ],
    });
    expect(value.limitations).toContain(
      CPP_CLASS_LIMITATIONS.elf_possible_slots,
    );
  },
);

it("finds records in one executable segment without section headers", async () => {
  const { bytes } = buildItaniumImage(PROGRAM, {
    runtime: "copied",
    executableData: true,
  });
  expect((await report(bytes)).coverage).toMatchObject({ total_classes: 3 });
});

it("reads a small segment at the end of a large sparse file", async () => {
  const { bytes } = buildItaniumImage(PROGRAM, { farOffset: 0x7000_0000 });
  const path = join(await createTestTempDirectory("rea-itanium-"), "far.so");
  const file = await open(path, "w");
  try {
    await file.write(
      bytes.subarray(0, ITANIUM_DATA_OFFSET),
      0,
      ITANIUM_DATA_OFFSET,
      0,
    );
    const data = bytes.subarray(ITANIUM_DATA_OFFSET);
    await file.write(data, 0, data.length, 0x7000_0000);
  } finally {
    await file.close();
  }
  const image = await withStableArtifactHandle(
    path,
    0xffffffff,
    { retainBytes: () => 4096 },
    (handle) => ElfPointerImage.load(handle, "test", () => {}, undefined),
  );
  expect(image.bytes.length).toBeLessThan(0x1_0000);
});

it("reports a base that points at nothing as unreadable", async () => {
  const image = buildItaniumImage(PROGRAM, { runtime: "copied" });
  const field = image.typeInfos.get(CIRCLE.type)! + 2 * image.width + 8;
  image.bytes.writeBigUInt64LE(0x1234n, image.fileOffset(field));
  const value = await report(image.bytes);
  expect(value.coverage).toMatchObject({
    status: "partial",
    unknown_hierarchies: 1,
  });
  expect(value.classes[2]).toMatchObject({
    hierarchy: "unreadable",
    bases: [],
  });
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.hierarchy);
});

it("does not report complete coverage with unknown relocations", async () => {
  const { bytes } = buildItaniumImage(PROGRAM, { unknownRelocation: true });
  const value = await report(bytes);
  expect(value.coverage).toMatchObject({ status: "partial", total_classes: 3 });
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.elf_relocations);
});

it("says when no type information exists", async () => {
  const value = await report(buildItaniumImage([]).bytes);
  expect(value.coverage).toMatchObject({
    status: "complete",
    total_classes: 0,
  });
  expect(value.limitations).toContain(CPP_CLASS_LIMITATIONS.elf_none);
});

it("stops at max_records and names the allowance", async () => {
  const result = await inspectBytes(buildItaniumImage(PROGRAM).bytes, {
    max_records: 5,
  });
  expect(result).toMatchObject({
    ok: false,
    error: { limit: { parameter: "max_records", effective_value: 5 } },
  });
});

it("explains that MFC records need a PE image", async () => {
  const result = await inspectBytes(buildItaniumImage(PROGRAM).bytes, {
    kind: "mfc",
  });
  expect(result.ok ? null : result.error.message).toContain("kind rtti");
});

it("asks for the linked file when nothing is loaded", async () => {
  const { bytes } = buildItaniumImage(PROGRAM);
  bytes.writeUInt16LE(1, 16);
  bytes.writeUInt16LE(0, 56);
  const result = await inspectBytes(bytes);
  expect(result.ok ? null : result.error.message).toContain(
    "inspect the linked program or library instead",
  );
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildMfcImage,
  type MfcFixtureClass,
  type MfcFixtureOptions,
} from "../../../tests/fixtures/mfcImage.js";
import type { PeFixtureMachine } from "../../../tests/fixtures/peImage.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  inspectCppClassesInputSchema,
  type InspectCppClassesInput,
} from "../../domain/native/cppClasses.js";
import { MFC_CLASS_LIMITATIONS } from "../../domain/native/mfcClasses.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import { ok } from "../../domain/result.js";
import { CppClassesProvider } from "../cpp/CppClassesProvider.js";

const inspectBytes = async (
  bytes: Buffer,
  input: Partial<InspectCppClassesInput> = {},
) => {
  const path = join(await createTestTempDirectory("rea-mfc-"), "app.exe");
  await writeFile(path, bytes);
  const provider = new CppClassesProvider();
  try {
    const result = await provider.inspect(
      inspectCppClassesInputSchema.parse({ path, kind: "mfc", ...input }),
    );
    if (!result.ok) return result;
    if (result.value.source !== "mfc") throw new Error("Expected MFC records");
    return ok(result.value);
  } finally {
    await provider.close();
  }
};

const inspect = async (
  classes: readonly MfcFixtureClass[],
  options: MfcFixtureOptions = {},
  input: Partial<InspectCppClassesInput> = {},
) => {
  const image = buildMfcImage(classes, options);
  const result = await inspectBytes(image.bytes, input);
  if (!result.ok) throw result.error;
  return {
    ...image,
    report: result.value,
    classNamed: (name: string) =>
      result.value.classes.find((row) => row.name === name)!,
  };
};

const pointerBytes = (machine: PeFixtureMachine) => (machine === "x86" ? 4 : 8);
const root = (machine: PeFixtureMachine): MfcFixtureClass => ({
  name: "CObject",
  size: pointerBytes(machine),
});

describe.each<PeFixtureMachine>(["x86", "x64", "arm64"])(
  "%s images",
  (machine) => {
    it("ties a serializable class to its base, vftable and Serialize", async () => {
      const image = await inspect(
        [
          root(machine),
          {
            name: "CShape",
            size: 72,
            schema: 0x80000003,
            create: true,
            base: "CObject",
            vftables: [
              {
                type: ".?AVCShape@@",
                serialize: "thunk",
                thunkedGetter: true,
              },
            ],
          },
        ],
        { machine },
      );
      const { report, classNamed } = image;
      expect(report.base_links).toBe("direct");
      expect(report.coverage).toEqual({
        status: "complete",
        total_classes: 2,
        serializable_classes: 1,
        unresolved_bases: 0,
        classes_without_vftable: 1,
        ambiguous_vftables: 0,
      });
      expect(classNamed("CObject")).toMatchObject({
        base: { kind: "root" },
        schema: null,
        create_object_rva: null,
        vftable_link: "none",
        serialize_shared_by: null,
      });
      const record = image.records.get("CShape")!;
      expect(classNamed("CShape")).toMatchObject({
        record_rva: hex(record),
        record_file_offset: image.fileOffset(record),
        name_rva: hex(image.names.get("CShape")!),
        object_size: 72,
        schema: { number: 3, versionable: true },
        create_object_rva: expect.stringMatching(/^0x1[0-9a-f]{3}$/u),
        base: {
          kind: "record",
          name: "CObject",
          record_rva: hex(image.records.get("CObject")!),
        },
        vftable_link: "exact",
        serialize_shared_by: 0,
        vftables: [
          {
            rva: hex(image.vftables.get("CShape")![0]!),
            rtti_type: ".?AVCShape@@",
            serialize: {
              kind: "code",
              rva: hex(image.serializers.get("CShape")!),
            },
          },
        ],
      });
    });

    it("follows base getters into the MFC DLL", async () => {
      const { report, classNamed } = await inspect(
        [
          {
            name: "CMyView",
            base: { ordinal: 7173 },
            vftables: [{ type: ".?AVCMyView@@", serialize: "import" }],
          },
          { name: "CMySubView", base: "CMyView", vftables: [{}] },
        ],
        { machine, getters: true },
      );
      expect(report.base_links).toBe("getter");
      expect(report.coverage.status).toBe("complete");
      expect(classNamed("CMyView").base).toMatchObject({
        kind: "import",
        module: "mfc140u.dll",
        name: null,
        ordinal: 7173,
      });
      expect(classNamed("CMyView").vftables[0]!.serialize).toMatchObject({
        kind: "import",
        ordinal: 1,
      });
      expect(classNamed("CMySubView")).toMatchObject({
        base: { kind: "record", name: "CMyView" },
        vftable_link: "single",
      });
      expect(report.limitations).toContain(MFC_CLASS_LIMITATIONS.ordinal);
    });

    it("resolves base getters that load the MFC 4.2 record from the import table", async () => {
      const { report, classNamed } = await inspect(
        [
          { name: "CMyPage", base: { ordinal: 1856, loaded: true } },
          { name: "CMySubPage", base: "CMyPage", vftables: [{}] },
        ],
        { machine, getters: true },
      );
      expect(report.base_links).toBe("getter");
      expect(report.coverage).toMatchObject({
        status: "complete",
        total_classes: 2,
        unresolved_bases: 0,
      });
      expect(classNamed("CMyPage").base).toMatchObject({
        kind: "import",
        module: "mfc140u.dll",
        name: null,
        ordinal: 1856,
      });
      expect(classNamed("CMySubPage").base).toMatchObject({
        kind: "record",
        name: "CMyPage",
      });
    });

    it("accepts a getter that returns no base only for CObject", async () => {
      const { report, classNamed } = await inspect(
        [
          { ...root(machine), base: { returns: null } },
          { name: "CShape", base: "CObject" },
          { name: "COther", base: { returns: null }, vftables: [{}] },
        ],
        { machine, getters: true },
      );
      expect(report.base_links).toBe("getter");
      expect(report.classes.map(({ name }) => name)).toEqual([
        "CObject",
        "CShape",
        "COther",
      ]);
      expect(classNamed("CObject").base).toEqual({ kind: "root" });
      expect(classNamed("CShape").base).toMatchObject({ name: "CObject" });
      expect(classNamed("COther").base).toMatchObject({ kind: "unknown" });
      expect(report.coverage.unresolved_bases).toBe(1);
    });
  },
);

describe("vftable links", () => {
  const linked = (vftables: MfcFixtureClass["vftables"]) =>
    inspect([
      root("x64"),
      { name: "CDoc", base: "CObject", vftables: vftables ?? [] },
    ]);

  it("lists every candidate when nothing says which one is the class's own", async () => {
    const { report, classNamed } = await linked([{ serialize: 1 }, {}]);
    expect(classNamed("CDoc")).toMatchObject({
      vftable_link: "ambiguous",
      serialize_shared_by: null,
      vftables: [{ rtti_type: null }, { rtti_type: null }],
    });
    expect(report.coverage.ambiguous_vftables).toBe(1);
  });

  it("picks the vftable that RTTI names", async () => {
    const { classNamed } = await linked([
      { type: ".?AVCDocHelper@@" },
      { type: ".?AVCDoc@App@@", serialize: 1 },
    ]);
    expect(classNamed("CDoc")).toMatchObject({
      vftable_link: "exact",
      serialize_shared_by: 0,
    });
  });

  it("does not credit a class with a derived type's vftable", async () => {
    const { classNamed } = await linked([{ type: ".?AVCDocHelper@@" }]);
    expect(classNamed("CDoc")).toMatchObject({
      vftable_link: "other-types",
      serialize_shared_by: null,
    });
  });

  it("counts the classes that share a Serialize function", async () => {
    const { classNamed } = await inspect([
      root("x64"),
      { name: "CFirst", base: "CObject", vftables: [{}] },
      { name: "CSecond", base: "CObject", vftables: [{}] },
      { name: "CThird", base: "CObject", vftables: [{ serialize: 1 }] },
    ]);
    expect(classNamed("CFirst").serialize_shared_by).toBe(1);
    expect(classNamed("CThird").serialize_shared_by).toBe(0);
  });
});

it("finds records in a code section that also holds read-only data", async () => {
  const image = buildMfcImage(
    [root("x86"), { name: "CDoc", base: "CObject", vftables: [{}] }],
    { machine: "x86" },
  );
  const sectionTable = 0x98 + 96 + 128;
  for (const index of [1, 2])
    image.bytes.writeUInt32LE(0x60000020, sectionTable + index * 40 + 36);
  const result = await inspectBytes(image.bytes);
  expect(result).toMatchObject({
    ok: true,
    value: {
      base_links: "direct",
      classes: [
        { name: "CObject" },
        { name: "CDoc", base: { kind: "record" }, vftable_link: "single" },
      ],
    },
  });
});

it("finds records in a section that starts with the resource directory", async () => {
  const { bytes } = buildMfcImage([{ name: "CObject", size: 8 }]);
  bytes.writeUInt32LE(0x4000, 0x98 + 112 + 16);
  bytes.writeUInt32LE(0x10, 0x98 + 112 + 20);
  expect(await inspectBytes(bytes)).toMatchObject({
    ok: true,
    value: { classes: [{ name: "CObject" }] },
  });
});

it("reads nothing from address ranges that two sections share", async () => {
  const { bytes } = buildMfcImage([{ name: "CObject", size: 8 }]);
  const rdata = bytes.indexOf(".rdata");
  bytes.writeUInt32LE(0x3000, rdata + 8);
  bytes.writeUInt32LE(0x3000, rdata + 16);
  expect(await inspectBytes(bytes)).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "partial", total_classes: 0 },
      limitations: expect.arrayContaining([
        expect.stringMatching(/sections of this image overlap/u),
      ]),
    },
  });
});

it("follows short jumps to the getter and to Serialize", async () => {
  const { bytes } = buildMfcImage([
    { name: "CObject", size: 8, vftables: [{ serialize: 1 }] },
    {
      name: "CDoc",
      base: "CObject",
      vftables: [{ serialize: "thunk", thunkedGetter: true }],
    },
  ]);
  const longJumps = await inspectBytes(bytes);
  let jumps = 0;
  for (let offset = 0x400; offset < 0x1400; offset += 16)
    if (bytes[offset] === 0xe9) {
      jumps++;
      bytes.writeInt8(bytes.readInt32LE(offset + 1) + 3, offset + 1);
      bytes[offset] = 0xeb;
    }
  expect(jumps).toBe(2);
  const shortJumps = await inspectBytes(bytes);
  if (!longJumps.ok || !shortJumps.ok) throw new Error("Expected both reports");
  expect(shortJumps.value.classes).toEqual(longJumps.value.classes);
  expect(shortJumps.value.coverage.classes_without_vftable).toBe(0);
});

it("keeps a class whose base is damaged and drops unlinked look-alikes", async () => {
  const { report, classNamed } = await inspect([
    { name: "CLinked", base: { rva: 0x4ff0 }, vftables: [{}] },
    { name: "CLookAlike", base: { rva: 0x4ff0 } },
    { name: "CChild", base: "CLinked", vftables: [{}] },
  ]);
  expect(report.classes.map(({ name }) => name)).toEqual(["CLinked", "CChild"]);
  expect(classNamed("CLinked").base).toEqual({
    kind: "unknown",
    rva: "0x4ff0",
  });
  expect(report.coverage).toMatchObject({
    status: "partial",
    unresolved_bases: 2,
  });
  expect(report.limitations).toContain(MFC_CLASS_LIMITATIONS.chain);
});

it("stops at a base chain that loops", async () => {
  const { report } = await inspect([
    { name: "CLeft", base: "CRight", vftables: [{}] },
    { name: "CRight", base: "CLeft" },
  ]);
  expect(report.classes.map(({ name }) => name)).toEqual(["CLeft"]);
  expect(report.coverage.unresolved_bases).toBe(1);
});

it("keeps an imported base without a name when the import table is damaged", async () => {
  const image = buildMfcImage([{ name: "CDoc", base: { ordinal: 5 } }]);
  image.bytes.writeUInt32LE(0x7ffffff0, 0x98 + 112 + 8);
  const result = await inspectBytes(image.bytes);
  expect(result).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "partial" },
      classes: [
        { name: "CDoc", base: { kind: "import", module: null, ordinal: null } },
      ],
      limitations: expect.arrayContaining([MFC_CLASS_LIMITATIONS.imports]),
    },
  });
});

it("leaves a loaded base unknown when the import table is damaged", async () => {
  const image = buildMfcImage([
    { name: "CDoc", base: { ordinal: 5, loaded: true }, vftables: [{}] },
  ]);
  image.bytes.writeUInt32LE(0x7ffffff0, 0x98 + 112 + 8);
  expect(await inspectBytes(image.bytes)).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "partial", unresolved_bases: 1 },
      classes: [{ name: "CDoc", base: { kind: "unknown" } }],
    },
  });
});

it("leaves a base unknown when its getter loads something other than an import", async () => {
  const image = buildMfcImage([
    { name: "CDoc", base: { ordinal: 5, loaded: true }, vftables: [{}] },
  ]);
  const load = image.bytes.indexOf(Buffer.from([0x48, 0x8b, 0x05]));
  image.bytes.writeInt32LE(
    image.bytes.readInt32LE(load + 3) + 0x1000,
    load + 3,
  );
  expect(await inspectBytes(image.bytes)).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "partial", unresolved_bases: 1 },
      classes: [{ name: "CDoc", base: { kind: "unknown" } }],
    },
  });
});

const loaded = { ordinal: 5, loaded: true } as const;
const returnsNull = { returns: null } as const;
const word = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

it.each<{
  readonly name: string;
  readonly machine: PeFixtureMachine;
  readonly base: NonNullable<MfcFixtureClass["base"]>;
  readonly at: number;
  readonly bytes: Uint8Array;
}>([
  {
    name: "x86 code that stores to the slot",
    machine: "x86",
    base: loaded,
    at: 0,
    bytes: Buffer.from([0xa3]),
  },
  {
    name: "x86 code that continues after the load",
    machine: "x86",
    base: loaded,
    at: 5,
    bytes: Buffer.from([0x90]),
  },
  {
    name: "x64 code that continues after the load",
    machine: "x64",
    base: loaded,
    at: 7,
    bytes: Buffer.from([0x90]),
  },
  {
    name: "ARM64 code that loads 32 bits",
    machine: "arm64",
    base: loaded,
    at: 7,
    bytes: Buffer.from([0xb9]),
  },
  {
    name: "ARM64 code that loads another register",
    machine: "arm64",
    base: loaded,
    at: 4,
    bytes: Buffer.from([0x01]),
  },
  {
    name: "ARM64 code that continues after the load",
    machine: "arm64",
    base: loaded,
    at: 8,
    bytes: word(0xd503201f),
  },
  {
    name: "x86 code that combines two registers",
    machine: "x86",
    base: returnsNull,
    at: 1,
    bytes: Buffer.from([0xc1]),
  },
  {
    name: "x86 code that continues after clearing the result",
    machine: "x86",
    base: returnsNull,
    at: 2,
    bytes: Buffer.from([0x90]),
  },
  {
    name: "ARM64 code that returns one",
    machine: "arm64",
    base: returnsNull,
    at: 0,
    bytes: word(0xd2800020),
  },
  {
    name: "ARM64 code that continues after clearing the result",
    machine: "arm64",
    base: returnsNull,
    at: 4,
    bytes: word(0xd503201f),
  },
])("does not take $name for a base getter", async (scenario) => {
  const { machine, base, at, bytes } = scenario;
  const image = buildMfcImage([{ ...root(machine), base, vftables: [{}] }], {
    machine,
  });
  const baseField = image.records.get("CObject")! + 2 * image.width + 8;
  const getter = image.bytes.readUInt32LE(image.fileOffset(baseField)) & 0xffff;
  image.bytes.set(bytes, image.fileOffset(getter) + at);
  expect(await inspectBytes(image.bytes)).toMatchObject({
    ok: true,
    value: {
      classes: [
        { name: "CObject", base: { kind: "unknown", rva: hex(getter) } },
      ],
    },
  });
});

it.each([
  { name: "returns null", bytes: [0x33, 0xc0, 0xc3] },
  {
    name: "returns a loaded value",
    bytes: [0x48, 0x8b, 0x05, 0, 0, 0, 0, 0xc3],
  },
])("reports a Serialize slot that $name as code", async ({ bytes }) => {
  const image = buildMfcImage([
    { name: "CObject", size: 8, vftables: [{ serialize: 1 }] },
  ]);
  const serialize = image.serializers.get("CObject")!;
  image.bytes.set(bytes, image.fileOffset(serialize));
  expect(await inspectBytes(image.bytes)).toMatchObject({
    ok: true,
    value: {
      classes: [
        {
          name: "CObject",
          vftables: [{ serialize: { kind: "code", rva: hex(serialize) } }],
        },
      ],
    },
  });
});

it("treats a jump to an address before the image as unknown", async () => {
  const image = buildMfcImage([
    { name: "CDoc", base: { ordinal: 5 }, vftables: [{}] },
  ]);
  image.bytes.writeUInt32LE(0x7ffffff0, 0x98 + 112 + 8);
  const jump = image.bytes.indexOf(Buffer.from([0x48, 0xff, 0x25]));
  image.bytes.writeInt32LE(-0x7fffffff, jump + 3);
  expect(await inspectBytes(image.bytes)).toMatchObject({
    ok: true,
    value: { classes: [{ name: "CDoc", base: { kind: "unknown" } }] },
  });
});

it("does not call a jump outside the import table an import", async () => {
  const image = buildMfcImage([
    { name: "CDoc", base: { ordinal: 5 }, vftables: [{}] },
  ]);
  image.bytes.writeUInt32LE(0, 0x98 + 112 + 8);
  image.bytes.writeUInt32LE(0, 0x98 + 112 + 12);
  const result = await inspectBytes(image.bytes);
  expect(result).toMatchObject({
    ok: true,
    value: {
      coverage: { status: "partial", unresolved_bases: 1 },
      classes: [{ name: "CDoc", base: { kind: "unknown" } }],
    },
  });
});

it("reports a program without MFC classes", async () => {
  const { report } = await inspect([]);
  expect(report).toMatchObject({
    base_links: null,
    coverage: { status: "complete", total_classes: 0 },
    classes: [],
  });
  expect(report.limitations).toContain(MFC_CLASS_LIMITATIONS.none);
});

it("pages and selects serializable classes", async () => {
  const classes: readonly MfcFixtureClass[] = [
    root("x64"),
    { name: "CFirst", base: "CObject", schema: 1 },
    { name: "CPlain", base: "CObject" },
    { name: "CSecond", base: "CObject", schema: 0 },
  ];
  const { report } = await inspect(
    classes,
    {},
    { kind: "mfc-serializable", limit: 1 },
  );
  expect(report.page).toEqual({
    kind: "mfc-serializable",
    offset: 0,
    limit: 1,
    returned: 1,
    total: 2,
    next_offset: 1,
  });
  expect(report.classes).toMatchObject([{ index: 1, name: "CFirst" }]);
  const next = await inspect(
    classes,
    {},
    { kind: "mfc-serializable", offset: 1 },
  );
  expect(next.report.classes).toMatchObject([
    { index: 3, name: "CSecond", schema: { number: 0, versionable: false } },
  ]);
  expect(next.report.page.next_offset).toBeNull();
});

it("names the parameter that stopped the scan", async () => {
  const { bytes } = buildMfcImage([
    root("x64"),
    { name: "A", base: "CObject" },
  ]);
  expect(await inspectBytes(bytes, { max_records: 1 })).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_records", effective_value: 1 },
    },
  });
  expect(await inspectBytes(bytes, { max_file_bytes: 4096 })).toMatchObject({
    ok: false,
    error: { limit: { parameter: "max_file_bytes" } },
  });
});

it("refuses other machines", async () => {
  const { bytes } = buildMfcImage([], { machine: "x86", machineNumber: 0x1c4 });
  expect(await inspectBytes(bytes)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("machine 0x1c4") },
  });
});

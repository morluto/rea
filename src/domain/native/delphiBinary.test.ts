import { describe, expect, it } from "vitest";
import {
  classifyDelphiBinary,
  decodePackageInfo,
  type DelphiBinaryReport,
} from "./delphiBinary.js";
import {
  delphiPeFixture,
  lazarusUnicodeDfm,
  dfmStream,
  FIXTURE_IMAGE_BASE,
  packageInfoPayload,
  PF_DELPHI_EXE,
  type FixtureClass,
} from "./delphiBinary.fixture.js";
import { decodeDfm, dfmEventHandlers, type DfmBudget } from "./delphiDfm.js";
import {
  DELPHI_VMT_LAYOUTS,
  scanDelphiVmts as scanImageVmts,
  type DelphiScanImage,
  type DelphiImageSegment,
} from "./delphiVmt.js";

const budget = (objects = 1000, properties = 1000): DfmBudget => ({
  objects,
  properties,
});

const form = dfmStream({
  className: "TMainForm",
  name: "MainForm",
  properties: [
    ["Left", 8],
    ["Width", 640],
    ["Caption", "Main"],
    ["Font.Name", { utf8: "Ségoe" }],
    ["Hint", { wide: "Ω" }],
    ["Visible", true],
    ["BorderIcons", { set: ["biSystemMenu", "biMinimize"] }],
    ["Ratio", { double: 1.5 }],
    ["OnCreate", { ident: "FormCreate" }],
    ["Align", { ident: "alClient" }],
  ],
  children: [
    {
      className: "TButton",
      name: "Button1",
      inherited: true,
      properties: [
        ["OnClick", { ident: "button1click" }],
        ["Lines.Strings", { list: ["one", "two"] }],
        ["Glyph.Data", { binary: Buffer.from([1, 2, 3]) }],
      ],
    },
    {
      className: "TStatusBar",
      name: "Status",
      properties: [
        [
          "Panels",
          {
            collection: [
              [["Width", 50]],
              [
                ["Width", 70],
                ["Text", "ready"],
              ],
            ],
          },
        ],
      ],
    },
  ],
});

describe("binary DFM forms", () => {
  it.each([false, true])(
    "stops an ambiguous FPC string and preserves preceding facts (following %s)",
    (following) => {
      const decoded = decodeDfm(lazarusUnicodeDfm(following), 100, budget());
      expect(decoded).toMatchObject({
        status: "stopped",
        stop_reason: "unknown_dialect",
        error: { message: expect.stringContaining("Value type 21") },
      });
      expect(decoded.objects[0]?.properties).toEqual([
        { name: "Before", value: { type: "integer", width: 8, value: 7 } },
      ]);
    },
  );

  it("decodes the object tree with typed values, collections and flags", () => {
    const decoded = decodeDfm(form, 1000, budget(), "delphi");
    expect(decoded).toMatchObject({
      status: "decoded",
      error: null,
      root_class: "TMainForm",
      root_name: "MainForm",
      trailing_bytes: 0,
    });
    expect(decoded.objects.map((entry) => [entry.parent, entry.name])).toEqual([
      [null, "MainForm"],
      [0, "Button1"],
      [0, "Status"],
    ]);
    expect(decoded.objects[0]?.properties).toEqual([
      { name: "Left", value: { type: "integer", width: 8, value: 8 } },
      { name: "Width", value: { type: "integer", width: 32, value: 640 } },
      {
        name: "Caption",
        value: { type: "string", encoding: "ansi", text: "Main", hex: null },
      },
      {
        name: "Font.Name",
        value: { type: "string", encoding: "utf-8", text: "Ségoe", hex: null },
      },
      {
        name: "Hint",
        value: { type: "string", encoding: "utf-16le", text: "Ω", hex: null },
      },
      { name: "Visible", value: { type: "boolean", value: true } },
      {
        name: "BorderIcons",
        value: {
          type: "set",
          values: ["biSystemMenu", "biMinimize"],
          terminated: true,
        },
      },
      {
        name: "Ratio",
        value: {
          type: "float",
          encoding: "double",
          value: 1.5,
          hex: "000000000000f83f",
        },
      },
      { name: "OnCreate", value: { type: "ident", value: "FormCreate" } },
      { name: "Align", value: { type: "ident", value: "alClient" } },
    ]);
    const button = decoded.objects[1];
    expect(button).toMatchObject({ inherited: true, inline: false });
    expect(button?.properties[2]?.value).toEqual({
      type: "binary",
      offset: 1000 + form.indexOf(Buffer.from([1, 2, 3])),
      bytes: 3,
    });
    expect(decoded.objects[2]?.properties[0]?.value).toEqual({
      type: "collection",
      items: [0, 1],
      terminated: true,
    });
    expect(decoded.collection_items[1]).toEqual({
      index: 1,
      owner: { kind: "object", index: 2 },
      property: "Panels",
      order: null,
      properties: [
        { name: "Width", value: { type: "integer", width: 8, value: 70 } },
        {
          name: "Text",
          value: { type: "string", encoding: "ansi", text: "ready", hex: null },
        },
      ],
    });
  });

  it("binds only idents that name a published method, case-insensitively", () => {
    const decoded = decodeDfm(form, 0, budget(), "delphi");
    expect(
      dfmEventHandlers(
        decoded,
        new Map([
          ["formcreate", 0x1000],
          ["button1click", 0x1010],
        ]),
      ),
    ).toEqual([
      {
        owner: { kind: "object", index: 0 },
        property: "OnCreate",
        method: "FormCreate",
        method_rva: 0x1000,
      },
      {
        owner: { kind: "object", index: 1 },
        property: "OnClick",
        method: "button1click",
        method_rva: 0x1010,
      },
    ]);
  });

  it("keeps the objects read before a truncated stream fails", () => {
    const decoded = decodeDfm(
      form.subarray(0, form.indexOf("Glyph.Data") + 4),
      0,
      budget(),
      "delphi",
    );
    expect(decoded.status).toBe("malformed");
    expect(decoded.error?.message).toMatch(/past the end/u);
    expect(decoded.objects.map((entry) => entry.name)).toEqual([
      "MainForm",
      "Button1",
    ]);
  });

  it("stops at the object and property budgets without losing earlier rows", () => {
    const objects = decodeDfm(form, 0, budget(2), "delphi");
    expect(objects).toMatchObject({
      status: "stopped",
      stop_reason: "max_form_objects",
    });
    expect(objects.objects).toHaveLength(2);
    const shared = budget(1000, 3);
    expect(decodeDfm(form, 0, shared, "delphi")).toMatchObject({
      status: "stopped",
      stop_reason: "max_form_properties",
    });
    expect(shared.properties).toBe(0);
  });

  it.each([
    ["list elements", { list: Array.from({ length: 500 }, () => true) }],
    ["set elements", { set: Array.from({ length: 500 }, () => "x") }],
    ["collection items", { collection: Array.from({ length: 500 }, () => []) }],
  ] as const)(
    "charges %s to the property budget before allocating them",
    (_, value) => {
      const stream = dfmStream({
        className: "TForm1",
        name: "Form1",
        properties: [["Values", value]],
      });
      const shared = budget(1000, 10);
      expect(decodeDfm(stream, 0, shared)).toMatchObject({
        status: "stopped",
        stop_reason: "max_form_properties",
      });
      expect(shared.properties).toBe(0);
    },
  );

  it.each([
    {
      stop: "the budget runs out",
      properties: 3,
      end: undefined,
      report: { status: "stopped", stop_reason: "max_form_properties" },
    },
    {
      stop: "the stream is cut",
      properties: 1000,
      end: "ccc",
      report: { status: "malformed", stop_reason: null },
    },
  ])(
    "keeps the elements a list or set decoded before $stop",
    ({ properties, end, report }) => {
      const decode = (value: { list: string[] } | { set: string[] }) => {
        const stream = dfmStream({
          className: "TForm1",
          name: "Form1",
          properties: [["Values", value]],
        });
        return decodeDfm(
          end === undefined
            ? stream
            : stream.subarray(0, stream.indexOf(end) + 1),
          0,
          budget(1000, properties),
        );
      };
      const text = (value: string) => ({
        type: "string",
        encoding: "ansi",
        text: value,
        hex: null,
      });
      const list = decode({ list: ["aaa", "bbb", "ccc"] });
      expect(list).toMatchObject(report);
      expect(list.objects[0]?.properties).toEqual([
        {
          name: "Values",
          value: {
            type: "list",
            items: [text("aaa"), text("bbb")],
            terminated: false,
          },
        },
      ]);
      const set = decode({ set: ["aaa", "bbb", "ccc"] });
      expect(set).toMatchObject(report);
      expect(set.objects[0]?.properties).toEqual([
        {
          name: "Values",
          value: { type: "set", values: ["aaa", "bbb"], terminated: false },
        },
      ]);
    },
  );

  it("keeps every unfinished value around the element that stopped", () => {
    const stream = dfmStream({
      className: "TGrid",
      name: "Grid",
      properties: [
        [
          "Columns",
          {
            collection: [
              [["Options", { set: ["coEdit"] }]],
              [["Styles", { list: [{ set: ["fsBold", "fsItalic"] }] }]],
            ],
          },
        ],
      ],
    });
    const decoded = decodeDfm(
      stream.subarray(0, stream.indexOf("fsItalic") + 1),
      0,
      budget(),
    );
    expect(decoded.status).toBe("malformed");
    expect(decoded.objects[0]?.properties).toEqual([
      {
        name: "Columns",
        value: { type: "collection", items: [0, 1], terminated: false },
      },
    ]);
    expect(decoded.collection_items.map((item) => item.properties)).toEqual([
      [
        {
          name: "Options",
          value: { type: "set", values: ["coEdit"], terminated: true },
        },
      ],
      [
        {
          name: "Styles",
          value: {
            type: "list",
            items: [{ type: "set", values: ["fsBold"], terminated: false }],
            terminated: false,
          },
        },
      ],
    ]);
  });

  it("keeps the smallest normal extended value", () => {
    const extended = Buffer.alloc(10);
    extended.writeBigUInt64LE(1n << 63n, 0);
    extended.writeUInt16LE(16383 - 1022, 8);
    const stream = Buffer.concat([
      Buffer.from("TPF0\u0006TForm1\u0005Form1\u0004Tiny", "latin1"),
      Buffer.from([5]),
      extended,
      Buffer.from([0, 0]),
    ]);
    const [root] = decodeDfm(stream, 0, budget()).objects;
    expect(root?.properties[0]?.value).toMatchObject({
      type: "float",
      value: 2 ** -1022,
    });
  });

  it("refuses a stream without the TPF0 signature and unknown value types", () => {
    expect(
      decodeDfm(Buffer.from("object Form1: TForm1"), 0, budget()),
    ).toMatchObject({ status: "malformed", objects: [] });
    const unknown = Buffer.concat([
      Buffer.from("TPF0"),
      Buffer.from([1, 0x41, 1, 0x42, 1, 0x50, 99]),
    ]);
    expect(decodeDfm(unknown, 0, budget()).error).toEqual({
      offset: 10,
      message: "Unknown value type 99.",
    });
  });
});

describe("PACKAGEINFO", () => {
  it("decodes an executable's producer, requirements and units", () => {
    const payload = packageInfoPayload(
      PF_DELPHI_EXE,
      ["rtl", "vcl"],
      ["System", "SysInit", "Main"],
    );
    expect(decodePackageInfo(payload, { offset: 64, bytes: 7 }, 1000)).toEqual({
      status: "decoded",
      offset: 64,
      bytes: 7,
      flags: PF_DELPHI_EXE,
      module_type: "executable",
      producer: "delphi",
      requires: ["rtl", "vcl"],
      units: [
        { name: "System", flags: 0 },
        { name: "SysInit", flags: 0 },
        { name: "Main", flags: 0 },
      ],
      dcp_name: null,
    });
  });

  it.each([
    [0x0c000000, "executable"],
    [0xcc100000, "executable"],
    [0x4c300003, "package"],
    [0x8c000000, "library"],
  ] as const)("classifies module flags %i as %s", (flags, moduleType) => {
    const payload = Buffer.concat([
      packageInfoPayload(flags, [], ["Unit1"]),
      ...(moduleType === "package" ? [Buffer.from("\0Alcinoe_rio\0")] : []),
    ]);
    expect(
      decodePackageInfo(payload, { offset: 0, bytes: payload.length }, 1000),
    ).toMatchObject({
      status: "decoded",
      module_type: moduleType,
      producer: "delphi",
      dcp_name: moduleType === "package" ? "Alcinoe_rio" : null,
    });
  });

  it("reads a package's DCP name and the C++Builder producer", () => {
    const payload = Buffer.concat([
      packageInfoPayload(0x48000000, [], ["Unit1"]),
      Buffer.from("\0pkg.bpi\0"),
    ]);
    expect(
      decodePackageInfo(payload, { offset: 0, bytes: 1 }, 1000),
    ).toMatchObject({
      module_type: "package",
      producer: "c++builder",
      dcp_name: "pkg.bpi",
    });
  });

  it("stops at max_package_entries before allocating more rows", () => {
    const payload = packageInfoPayload(
      PF_DELPHI_EXE,
      ["rtl", "vcl"],
      ["System", "SysInit", "Main"],
    );
    expect(decodePackageInfo(payload, { offset: 0, bytes: 1 }, 3)).toEqual({
      status: "stopped",
      offset: 0,
      bytes: 1,
      flags: PF_DELPHI_EXE,
      module_type: "executable",
      producer: "delphi",
      requires: ["rtl", "vcl"],
      units: [{ name: "System", flags: 0 }],
      stop_reason: "max_package_entries",
    });
  });

  it("reports an unreadable DCP name as malformed", () => {
    const payload = Buffer.concat([
      packageInfoPayload(0x48000000, [], ["Unit1"]),
      Buffer.from("\0pkg.bpi"),
    ]);
    expect(decodePackageInfo(payload, { offset: 0, bytes: 1 }, 1000)).toEqual({
      status: "malformed",
      offset: 0,
      bytes: 1,
      flags: 0x48000000,
      module_type: "package",
      producer: "c++builder",
      requires: [],
      units: [{ name: "Unit1", flags: 0 }],
      reason: "DCP name is unreadable.",
    });
  });

  it("reports truncated flags as malformed without header facts", () => {
    expect(
      decodePackageInfo(Buffer.alloc(3), { offset: 0, bytes: 3 }, 1000),
    ).toEqual({
      status: "malformed",
      offset: 0,
      bytes: 3,
      flags: null,
      module_type: null,
      producer: null,
      requires: [],
      units: [],
      reason: "Flags are truncated.",
    });
  });

  it("reports counts that do not fit and unterminated names as malformed", () => {
    const header = Buffer.alloc(8);
    header.writeInt32LE(1000, 4);
    expect(
      decodePackageInfo(header, { offset: 0, bytes: 8 }, 1000),
    ).toMatchObject({
      status: "malformed",
      reason: "Requires count 1000 does not fit the resource.",
    });
    const unterminated = packageInfoPayload(PF_DELPHI_EXE, [], ["System"]);
    expect(
      decodePackageInfo(
        unterminated.subarray(0, -1),
        { offset: 0, bytes: 1 },
        1000,
      ),
    ).toMatchObject({
      status: "malformed",
      producer: "delphi",
      units: [],
      reason: "Unit 0 name is unreadable.",
    });
  });
});

const classes: readonly FixtureClass[] = [
  { name: "TObject", unit: "System", instanceSize: 8 },
  { name: "TComponent", parent: "TObject", unit: "System.Classes" },
  {
    name: "TForm1",
    parent: "TComponent",
    unit: "Unit1",
    instanceSize: 0x400,
    methods: ["FormCreate", "Button1Click"],
    fields: [{ name: "Button1", offset: 0x3a0, class: "TComponent" }],
  },
  { name: "TPluginForm", parent: "import" },
];

const segmentsOf = (
  image: ReturnType<typeof delphiPeFixture>,
): DelphiImageSegment[] => [
  {
    name: "CODE",
    rva: image.codeRva,
    fileOffset: image.codeOffset,
    bytes: image.bytes.subarray(image.codeOffset),
  },
];

const scanDelphiVmts = (
  segments: readonly DelphiImageSegment[],
  imageBase: bigint,
  pointerBytes: 4 | 8,
  maxClasses: number,
  maxMembers: number,
  signal?: AbortSignal,
  zeroFills: DelphiScanImage["zero_fills"] = [],
) =>
  scanImageVmts(
    segments,
    {
      image_base: imageBase,
      bits: pointerBytes === 8 ? 64 : 32,
      mappings: segments.map((segment) => ({
        address: imageBase + BigInt(segment.rva),
        offset: segment.fileOffset,
        size: segment.bytes.length,
      })),
      zero_fills: zeroFills,
    },
    maxClasses,
    maxMembers,
    signal,
  );

describe("Delphi VMT scan", () => {
  it.each([
    [false, 22, "win32-22-slot"],
    [false, 19, "win32-19-slot"],
    [true, 25, "win64-25-slot"],
    [true, 22, "win64-22-slot"],
  ] as const)(
    "validates classes, parents, RTTI units and published tables (64-bit %s, %i slots)",
    async (plus, slots, layout) => {
      const image = delphiPeFixture({ plus, classes, layout: slots });
      const scan = await scanDelphiVmts(
        segmentsOf(image),
        BigInt(FIXTURE_IMAGE_BASE),
        plus ? 8 : 4,
        100,
        1000,
      );
      expect(scan).toMatchObject({
        layouts: [layout],
        candidates: 4,
        rejected: 0,
        stopReason: null,
      });
      const form = scan.classes.find((entry) => entry.name === "TForm1");
      expect(form).toEqual({
        name: "TForm1",
        layout,
        vmt_rva: image.vmtRva("TForm1"),
        vmt_offset: image.codeOffset + image.vmtRva("TForm1") - image.codeRva,
        instance_size: 0x400,
        parent: {
          status: "resolved",
          name: "TComponent",
          vmt_rva: image.vmtRva("TComponent"),
        },
        unit_name: "Unit1",
        published_methods: [
          { name: "FormCreate", rva: expect.any(Number) },
          { name: "Button1Click", rva: expect.any(Number) },
        ],
        published_fields: [
          { name: "Button1", offset: 0x3a0, class_name: "TComponent" },
        ],
        tables: { methods: "decoded", fields: "decoded" },
      });
      expect(
        scan.classes.find((entry) => entry.name === "TObject")?.parent,
      ).toEqual({ status: "none" });
      expect(
        scan.classes.find((entry) => entry.name === "TPluginForm")?.parent,
      ).toMatchObject({ status: "unresolved" });
    },
  );

  it("rejects a self-pointer whose other fields do not validate", async () => {
    const image = delphiPeFixture({ classes: [{ name: "TObject" }] });
    const renamed = Buffer.from(image.bytes);
    renamed.write("XObject", renamed.indexOf("\u0007TObject") + 1, "latin1");
    const scan = await scanDelphiVmts(
      segmentsOf({ ...image, bytes: renamed }),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(scan).toMatchObject({ candidates: 1, rejected: 1, classes: [] });
  });

  it("stops at max_classes and says so", async () => {
    const image = delphiPeFixture({ classes });
    const scan = await scanDelphiVmts(
      segmentsOf(image),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      2,
      1000,
    );
    expect(scan).toMatchObject({ stopReason: "max_classes", rejected: 0 });
    expect(scan.classes).toHaveLength(2);
  });

  it("charges published rows to one allowance when classes share a table", async () => {
    const image = delphiPeFixture({ classes });
    const bytes = Buffer.from(image.bytes);
    const { methodTable } = DELPHI_VMT_LAYOUTS.find(
      (layout) => layout.id === "win32-22-slot",
    )!;
    const slot = (name: string) =>
      image.codeOffset + image.vmtRva(name) - image.codeRva + methodTable;
    const shared = bytes.readUInt32LE(slot("TForm1"));
    bytes.writeUInt32LE(shared, slot("TObject"));
    bytes.writeUInt32LE(shared, slot("TComponent"));
    const scan = await scanDelphiVmts(
      segmentsOf({ ...image, bytes }),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      3,
    );
    expect(scan.stopReason).toBe("max_published_members");
    expect(
      scan.classes.map((entry) => [
        entry.name,
        entry.published_methods.length + entry.published_fields.length,
        entry.tables.methods,
      ]),
    ).toEqual([
      ["TObject", 2, "decoded"],
      ["TComponent", 1, "stopped"],
      ["TForm1", 0, "stopped"],
      ["TPluginForm", 0, "absent"],
    ]);
  });

  it("reads tables with work independent of the section count", async () => {
    const methods = Array.from(
      { length: 3_000 },
      (_, index) => `Method${index.toString()}`,
    );
    const image = delphiPeFixture({
      classes: [{ name: "TObject", methods }],
    });
    const count = 65_535;
    const allowed = 64 * count;
    let reads = 0;
    const tiny: DelphiImageSegment[] = Array.from(
      { length: count },
      (_, index) => {
        const fields = {
          name: `.s${index.toString()}`,
          rva: 0x4000_0000 + index * 2,
          fileOffset: 0,
          bytes: Buffer.alloc(1),
        };
        const read = <K extends keyof typeof fields>(key: K) => {
          if (++reads > allowed)
            throw new Error(`more than ${allowed.toString()} section reads`);
          return fields[key];
        };
        return {
          get name() {
            return read("name");
          },
          get rva() {
            return read("rva");
          },
          get fileOffset() {
            return read("fileOffset");
          },
          get bytes() {
            return read("bytes");
          },
        };
      },
    );
    const scan = await scanDelphiVmts(
      [...tiny, ...segmentsOf(image)],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      10_000,
    );
    expect(reads).toBeLessThanOrEqual(allowed);
    expect(scan.classes[0]?.published_methods).toHaveLength(3_000);
  });

  it("does not read a class from sections that map its RVA to different bytes", async () => {
    const image = delphiPeFixture({ classes: [{ name: "TObject" }] });
    const [code] = segmentsOf(image);
    const conflicting = Buffer.from(code!.bytes);
    conflicting.write(
      "XObject",
      conflicting.indexOf("\u0007TObject") + 1,
      "latin1",
    );
    const scan = await scanDelphiVmts(
      [
        code!,
        {
          ...code!,
          name: "ALIAS",
          fileOffset: code!.fileOffset + code!.bytes.length,
          bytes: conflicting,
        },
      ],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(scan.classes).toEqual([]);
  });

  it("drops a class whose address the image also declares to hold zeros", async () => {
    const image = delphiPeFixture({ classes });
    const scan = await scanDelphiVmts(
      segmentsOf(image),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
      undefined,
      [
        {
          address: BigInt(FIXTURE_IMAGE_BASE + image.vmtRva("TForm1") - 88),
          size: 4n,
        },
      ],
    );
    const names = scan.classes.map((entry) => entry.name);
    expect(names).not.toContain("TForm1");
    expect(names).toContain("TObject");
    expect(scan.rejected).toBe(1);
  });

  it("reads a class from sections that map its RVA to the same file bytes", async () => {
    const image = delphiPeFixture({ classes });
    const [code] = segmentsOf(image);
    const overlap = { ...code!, name: "ALIAS" };
    const alone = await scanDelphiVmts(
      [code!],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    const overlapping = await scanDelphiVmts(
      [code!, overlap],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(alone.classes).toHaveLength(4);
    expect(overlapping).toEqual(alone);
  });

  it("reads a class whose self-pointer a shorter matching header cuts off", async () => {
    const image = delphiPeFixture({ classes });
    const [code] = segmentsOf(image);
    const slot = image.vmtRva("TObject") - 88 - code!.rva;
    const short = {
      ...code!,
      name: "SHORT",
      bytes: code!.bytes.subarray(0, slot + 1),
    };
    const alone = await scanDelphiVmts(
      [code!],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    const cut = await scanDelphiVmts(
      [short, code!],
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(cut.classes).toEqual(alone.classes);
  });

  it("yields to cancellation across overlapping sections", async () => {
    const span = 3 * 1024 * 1024;
    const bytes = Buffer.alloc(span + 4);
    const sections = [0, 1].map((index) => ({
      name: `S${String(index)}`,
      rva: 0x1000 + index * span,
      fileOffset: index * span,
      bytes,
    }));
    const controller = new AbortController();
    setImmediate(() => setImmediate(() => controller.abort()));
    await expect(
      scanDelphiVmts(
        sections,
        BigInt(FIXTURE_IMAGE_BASE),
        4,
        100,
        1000,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects a method entry whose declared size runs past the section", async () => {
    const image = delphiPeFixture({ classes });
    const bytes = Buffer.from(image.bytes);
    const last = bytes.indexOf("\u000cButton1Click", 0, "latin1");
    bytes.writeUInt16LE(0xffff, last - 4 - 2);
    const scan = await scanDelphiVmts(
      segmentsOf({ ...image, bytes }),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(scan.classes.find((entry) => entry.name === "TForm1")).toMatchObject(
      {
        published_methods: [{ name: "FormCreate" }],
        tables: { methods: "malformed" },
      },
    );
  });

  it.each([
    ["a class-table count that runs past the section", "count"],
    ["a class-table pointer outside the section", "pointer"],
  ] as const)("reports %s as a malformed field table", async (_, damage) => {
    const image = delphiPeFixture({ classes });
    const bytes = Buffer.from(image.bytes);
    const table = bytes.indexOf("\u0007Button1", 0, "latin1") - 6 - 4 - 2;
    const classTabVa = bytes.readUInt32LE(table + 2);
    if (damage === "pointer") bytes.writeUInt32LE(0x7fff0000, table + 2);
    else
      bytes.writeUInt16LE(
        0xffff,
        classTabVa - FIXTURE_IMAGE_BASE - image.codeRva + image.codeOffset,
      );
    const scan = await scanDelphiVmts(
      segmentsOf({ ...image, bytes }),
      BigInt(FIXTURE_IMAGE_BASE),
      4,
      100,
      1000,
    );
    expect(scan.classes.find((entry) => entry.name === "TForm1")).toMatchObject(
      { published_fields: [], tables: { fields: "malformed" } },
    );
  });
});

const markers = (
  overrides: Partial<
    Pick<
      DelphiBinaryReport,
      "package_info" | "dvclal" | "vmt" | "forms" | "packer_sections"
    >
  >,
) =>
  classifyDelphiBinary({
    package_info: null,
    dvclal: null,
    vmt: {
      layouts: [],
      classes: [],
      coverage: {
        status: "complete",
        stop_reason: null,
        sections: [],
        candidates: 0,
        rejected: 0,
      },
    },
    forms: {
      resources: [],
      items: [],
      coverage: {
        status: "complete",
        located: 0,
        decoded: 0,
        objects: 0,
        properties: 0,
      },
    },
    packer_sections: [],
    ...overrides,
  });

describe("Delphi verdict", () => {
  it("does not identify Delphi from forms and DVCLAL alone", () => {
    const verdict = markers({
      dvclal: { offset: 0, bytes: 16, sha256: "0".repeat(64) },
    });
    expect(verdict).toMatchObject({
      status: "unknown",
      unknown_reason: "insufficient_markers",
      markers: ["dvclal"],
    });
  });

  it("separates packed images from images without markers", () => {
    expect(markers({ packer_sections: ["UPX0"] }).unknown_reason).toBe(
      "packed",
    );
    expect(markers({}).unknown_reason).toBe("no_markers");
  });
});

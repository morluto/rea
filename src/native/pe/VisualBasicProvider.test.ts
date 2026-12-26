import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectVisualBasicInputSchema } from "../../domain/native/visualBasic.js";
import { artifactRangeReads } from "../../../tests/fixtures/artifactRangeReads.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  VB_FIXTURE_IMAGE_BASE,
  vbFixtureOffset,
  visualBasicFixture,
} from "./VisualBasic.fixture.js";
import { VisualBasicProvider } from "./VisualBasicProvider.js";

const inspect = async (
  bytes: Buffer,
  input: {
    readonly max_objects?: number;
    readonly max_controls?: number;
    readonly max_methods?: number;
  } = {},
  signal?: AbortSignal,
) => {
  const root = await createTestTempDirectory("rea-visual-basic-provider-");
  const path = join(root, "sample.exe");
  await writeFile(path, bytes);
  const provider = new VisualBasicProvider();
  try {
    return await provider.inspect(
      inspectVisualBasicInputSchema.parse({ path, ...input }),
      signal === undefined ? {} : { signal },
    );
  } finally {
    await provider.close();
  }
};

const report = async (
  bytes: Buffer,
  input: Parameters<typeof inspect>[1] = {},
) => {
  const result = await inspect(bytes, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const va = (rva: number) => VB_FIXTURE_IMAGE_BASE + rva;

describe("native VB6 executables", () => {
  it("identifies the entry stub and decodes the header chain", async () => {
    const fixture = visualBasicFixture();
    const value = await report(fixture.bytes);
    expect(value.verdict).toMatchObject({
      status: "identified",
      unknown_reason: null,
    });
    expect(value.entry).toMatchObject({
      rva: fixture.entry,
      offset: vbFixtureOffset(fixture.entry),
      header_va: `0x${va(fixture.header).toString(16)}`,
      header_magic_hex: "56423521",
      call_target_rva: fixture.thunk,
    });
    expect(value.runtime).toEqual({
      dll: "MSVBVM60.DLL",
      function: "ThunRTMain",
      ordinal: null,
      iat_rva: fixture.iat,
    });
    expect(value.compilation).toBe("native");
    expect(value.header).toMatchObject({
      place: { rva: fixture.header, offset: vbFixtureOffset(fixture.header) },
      runtime_build: 9782,
      lang_dll: { text: "*", hex: null },
      form_count: 1,
      project_description: { text: "Demo project" },
      project_exe_name: { text: "Demo" },
      project_help_file: null,
      project_name: { text: "DemoProject" },
    });
    expect(value.project).toMatchObject({
      place: { rva: fixture.projectInfo },
      version: 500,
    });
    expect(value.object_table).toMatchObject({
      total_objects: 3,
      project_name: { text: "DemoProject" },
    });
    expect(value.coverage).toEqual({
      status: "complete",
      stop_reason: null,
      declared_objects: 3,
      examined_objects: 3,
      examined_controls: 2,
      examined_methods: 3,
      issues: 0,
    });
  });

  it("decodes forms, modules and classes with names and controls", async () => {
    const fixture = visualBasicFixture();
    const [form, module, cls] = (await report(fixture.bytes)).objects;
    expect(form).toMatchObject({
      descriptor: { rva: fixture.objects[0]!.descriptor },
      info: { rva: fixture.objects[0]!.info },
      optional_info: { rva: fixture.objects[0]!.optional },
      name: { text: "frmMain" },
      kind: "form",
      type_flags: 0x18083,
      method_name_count: 2,
      method_names: [{ text: "cmdGo_Click" }, null],
      unresolved_method_name_slots: 0,
      method_table_count: 1,
      methods: [],
      event_count: 3,
      control_count: 2,
      controls: [
        {
          index: 0,
          place: { rva: fixture.objects[0]!.controls[0] },
          name: { text: "cmdGo" },
          type_guid: "{33AD4EF2-6699-11CF-B70C-00AA0060D393}",
          control_id: 1,
          event_handler_slots: 17,
        },
        { name: { text: "Form" }, control_id: 0xffff },
      ],
    });
    expect(module).toMatchObject({
      kind: "module",
      optional_info: null,
      method_names: [],
      controls: [],
      event_count: null,
    });
    expect(cls).toMatchObject({
      kind: "interface-object",
      method_names: [{ text: "Run" }],
    });
  });

  it("locates the GUI table's form data", async () => {
    const fixture = visualBasicFixture();
    const guiOffset = vbFixtureOffset(fixture.guiTable);
    fixture.bytes.writeUInt32LE(7, guiOffset + 0x24);
    fixture.bytes.writeUInt32LE(0x90, guiOffset + 0x28);
    fixture.bytes.writeUInt32LE(0x400, guiOffset + 0x2c);
    expect((await report(fixture.bytes)).gui_table).toEqual([
      {
        index: 0,
        place: {
          rva: fixture.guiTable,
          offset: vbFixtureOffset(fixture.guiTable),
        },
        entry_bytes: 0x50,
        form_guid: "{12345678-0000-0000-0000-000000000000}",
        object_type_raw: 0x90,
        form_data: {
          rva: fixture.formData[0],
          offset: vbFixtureOffset(fixture.formData[0]!),
          bytes: 16,
        },
      },
    ]);
  });

  it("resolves ThunRTMain imported by MSVBVM60 ordinal 100", async () => {
    const value = await report(
      visualBasicFixture({ runtimeFunction: 100 }).bytes,
    );
    expect(value.runtime).toMatchObject({ ordinal: 100 });
    expect(value.verdict.status).toBe("identified");
  });

  it("resolves ThunRTMain imported by MSVBVM50 ordinal 100", async () => {
    const value = await report(
      visualBasicFixture({ runtimeDll: "MSVBVM50.DLL", runtimeFunction: 100 })
        .bytes,
    );
    expect(value.runtime).toMatchObject({ dll: "MSVBVM50.DLL", ordinal: 100 });
    expect(value.verdict.status).toBe("identified");
  });

  it("preserves VB5 metadata without reading its runtime method pointers", async () => {
    const value = await report(
      visualBasicFixture({ runtimeDll: "MSVBVM50.DLL", pcode: true }).bytes,
    );
    expect(value.verdict.status).toBe("identified");
    expect(value.compilation).toBe("p-code");
    expect(value.objects).toHaveLength(3);
    expect(value.objects.every((object) => object.methods.length === 0)).toBe(
      true,
    );
    expect(
      value.objects.some((object) => object.method_table_count !== 0),
    ).toBe(true);
    expect(value.coverage.status).toBe("partial");
    expect(value.issues).toContainEqual(
      expect.objectContaining({
        structure: "project.p_code",
        reason: "unsupported_layout",
      }),
    );
  });

  it.each([
    [{ runtimeDll: "KERNEL32.dll" }],
    [{ runtimeFunction: "ProcCallEngine" }],
    [{ runtimeDll: "MSVBVM50.DLL", runtimeFunction: 101 }],
  ])("leaves a call to another import unresolved %#", async (options) => {
    const value = await report(visualBasicFixture(options).bytes);
    expect(value.runtime).toBe(null);
    expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(value.objects).toHaveLength(3);
  });

  it("leaves a runtime call through an unmapped import slot unresolved", async () => {
    const slot = 0x00f00000;
    const value = await report(visualBasicFixture({ iatSlotRva: slot }).bytes);
    expect(value.runtime).toBe(null);
    expect(value.verdict.status).not.toBe("identified");
    expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(value.issues).toContainEqual(
      expect.objectContaining({
        structure: "imports",
        va: `0x${va(slot).toString(16)}`,
        reason: "unmapped",
      }),
    );
    expect(value.coverage.status).toBe("partial");
  });

  it("keeps an import failure the shared reader returns when the call stays unresolved", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes.writeUInt32LE(
      0x00f00000,
      vbFixtureOffset(fixture.descriptors) + 12,
    );
    const value = await report(fixture.bytes);
    expect(value.runtime).toBe(null);
    expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(value.issues).toContainEqual(
      expect.objectContaining({
        structure: "imports",
        va: `0x${va(fixture.iat).toString(16)}`,
        reason: "imports_unreadable",
      }),
    );
    expect(value.coverage.status).toBe("partial");
  });

  it.each([
    ["another DLL", { dll: "KERNEL32.DLL", function: "ExitProcess" }],
    ["another runtime", { dll: "MSVBVM50.DLL", function: "ThunRTMain" }],
    ["another function", { dll: "MSVBVM60.DLL", function: "VarPtr" }],
  ])(
    "leaves the call unresolved when %s also claims its slot",
    async (_name, sharedSlotImport) => {
      const fixture = visualBasicFixture({ sharedSlotImport });
      const value = await report(fixture.bytes);
      expect(value.runtime).toBe(null);
      expect(value.verdict.status).not.toBe("identified");
      expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
      expect(value.issues).toContainEqual(
        expect.objectContaining({
          structure: "imports",
          va: `0x${va(fixture.iat).toString(16)}`,
          reason: "conflicting_imports",
        }),
      );
      expect(value.coverage.status).toBe("partial");
    },
  );

  it("leaves the call unresolved when an import that shares its slot cannot be read", async () => {
    const fixture = visualBasicFixture({
      sharedSlotImport: { dll: "KERNEL32.DLL", function: "ExitProcess" },
    });
    fixture.bytes.writeUInt32LE(
      0x00f00000,
      vbFixtureOffset(fixture.descriptors) + 20,
    );
    const value = await report(fixture.bytes);
    expect(value.runtime).toBe(null);
    expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(value.issues).toContainEqual(
      expect.objectContaining({
        structure: "imports",
        va: `0x${va(fixture.iat).toString(16)}`,
        reason: "imports_unreadable",
      }),
    );
    expect(value.coverage.status).toBe("partial");
  });

  it("accepts a slot that two descriptors name as the same runtime entry", async () => {
    const value = await report(
      visualBasicFixture({
        sharedSlotImport: { dll: "msvbvm60.dll", function: "ThunRTMain" },
      }).bytes,
    );
    expect(value.runtime).toMatchObject({ dll: "MSVBVM60.DLL" });
    expect(value.issues).toEqual([]);
  });

  it("accepts ThunRTMain by name from MSVBVM50", async () => {
    const value = await report(
      visualBasicFixture({ runtimeDll: "MSVBVM50.DLL" }).bytes,
    );
    expect(value.runtime).toMatchObject({ dll: "MSVBVM50.DLL" });
  });
});

describe("P-code executables", () => {
  it("locates each method's descriptor and P-code stream", async () => {
    const fixture = visualBasicFixture({ pcode: true });
    const value = await report(fixture.bytes);
    expect(value.compilation).toBe("p-code");
    expect(value.project?.native_code_va).toBe(null);
    const [form, module, cls] = value.objects;
    for (const [object, layout] of [
      [form, fixture.objects[0]!],
      [module, fixture.objects[1]!],
    ] as const) {
      const procedure = layout.procedures[0]!;
      expect(object!.methods).toEqual([
        {
          index: 0,
          entry_va: `0x${va(procedure).toString(16)}`,
          code: "p-code",
          descriptor: { rva: procedure, offset: vbFixtureOffset(procedure) },
          pcode: {
            rva: procedure - 4,
            offset: vbFixtureOffset(procedure - 4),
            bytes: 4,
          },
          frame_bytes: 0x20,
          argument_bytes: 8,
        },
      ]);
    }
    expect(cls!.methods).toMatchObject([
      {
        code: "p-code",
        descriptor: { rva: fixture.objects[2]!.procedures[0] },
      },
    ]);
  });

  it("does not claim P-code for an entry without a back-pointing descriptor", async () => {
    const fixture = visualBasicFixture({ pcode: true });
    const procedure = fixture.objects[1]!.procedures[0]!;
    fixture.bytes.writeUInt32LE(0x12345678, vbFixtureOffset(procedure));
    const table = fixture.objects[1]!.methodTable!;
    const value = await report(fixture.bytes);
    expect(value.objects[1]!.methods).toEqual([
      {
        index: 0,
        entry_va: `0x${va(procedure).toString(16)}`,
        code: "not-p-code",
        descriptor: null,
        pcode: null,
        frame_bytes: null,
        argument_bytes: null,
      },
    ]);
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(table));
    expect((await report(fixture.bytes)).objects[1]!.methods).toMatchObject([
      { code: "null", entry_va: null },
    ]);
  });

  it("does not classify a method entry or descriptor it cannot read", async () => {
    const fixture = visualBasicFixture({ pcode: true });
    const module = fixture.objects[1]!;
    fixture.bytes.writeUInt32LE(
      0x7fff0000,
      vbFixtureOffset(module.methodTable!),
    );
    const classStub = fixture.bytes.readUInt32LE(
      vbFixtureOffset(fixture.objects[2]!.methodTable!),
    );
    fixture.bytes.writeUInt32LE(
      0x7fff1000,
      vbFixtureOffset(classStub - VB_FIXTURE_IMAGE_BASE) + 1,
    );
    const value = await report(fixture.bytes);
    expect(value.objects[1]!.methods).toMatchObject([
      { code: "unknown", entry_va: "0x7fff0000", descriptor: null },
    ]);
    expect(value.objects[2]!.methods).toMatchObject([
      { code: "unknown", descriptor: null },
    ]);
    expect(value.issues).toMatchObject([
      {
        structure: "object_info.methods.entry",
        index: 1,
        va: "0x7fff0000",
        reason: "unmapped",
      },
      {
        structure: "proc_dsc_info",
        index: 2,
        va: "0x7fff1000",
        reason: "unmapped",
      },
    ]);
    expect(value.coverage.status).toBe("partial");
  });

  it("reports a P-code range that leaves the image as an issue", async () => {
    const fixture = visualBasicFixture({ pcode: true });
    const procedure = fixture.objects[1]!.procedures[0]!;
    fixture.bytes.writeUInt16LE(0xffff, vbFixtureOffset(procedure) + 8);
    const value = await report(fixture.bytes);
    expect(value.objects[1]!.methods[0]).toMatchObject({
      code: "p-code",
      pcode: null,
    });
    expect(value.issues).toMatchObject([
      { structure: "p_code", index: 1, reason: "unmapped" },
    ]);
    expect(value.coverage.status).toBe("partial");
  });
  it("anchors a P-code range that would start below address zero at its descriptor", async () => {
    const fixture = visualBasicFixture({ pcode: true, imageBase: 0 });
    const procedure = fixture.objects[1]!.procedures[0]!;
    fixture.bytes.writeUInt16LE(0xffff, vbFixtureOffset(procedure) + 8);
    const value = await report(fixture.bytes);
    expect(value.objects[1]!.methods[0]).toMatchObject({
      code: "p-code",
      pcode: null,
    });
    expect(value.issues).toMatchObject([
      {
        structure: "p_code",
        index: 1,
        va: `0x${procedure.toString(16)}`,
        reason: "unmapped",
      },
    ]);
    expect(value.coverage.status).toBe("partial");
  });
});

describe("unknown verdicts", () => {
  it("reports an image without the entry stub", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes[vbFixtureOffset(fixture.entry)] = 0x55;
    const value = await report(fixture.bytes);
    expect(value).toMatchObject({
      verdict: { status: "unknown", unknown_reason: "no_entry_stub" },
      entry: null,
      header: null,
      objects: [],
    });
  });

  it("reports entry-point bytes it cannot read as an issue", async () => {
    const fixture = visualBasicFixture();
    const entryField = fixture.bytes.readUInt32LE(60) + 24 + 16;
    fixture.bytes.writeUInt32LE(0x00f00000, entryField);
    const value = await report(fixture.bytes);
    expect(value.verdict.unknown_reason).toBe("no_entry_stub");
    expect(value.issues).toEqual([
      expect.objectContaining({
        structure: "entry",
        va: `0x${va(0x00f00000).toString(16)}`,
        reason: "unmapped",
      }),
    ]);
    expect(value.coverage.status).toBe("partial");
  });

  it("reads nothing at an entry point of zero", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes.writeUInt32LE(0, fixture.bytes.readUInt32LE(60) + 24 + 16);
    const value = await report(fixture.bytes);
    expect(value.verdict.unknown_reason).toBe("no_entry_stub");
    expect(value.issues).toEqual([]);
    expect(value.coverage.status).toBe("complete");
  });

  it("reports a call target it cannot read as an issue", async () => {
    const fixture = visualBasicFixture();
    const target = 0x00f00000;
    fixture.bytes.writeInt32LE(
      target - (fixture.entry + 10),
      vbFixtureOffset(fixture.entry) + 6,
    );
    const value = await report(fixture.bytes);
    expect(value.runtime).toBe(null);
    expect(value.verdict.unknown_reason).toBe("runtime_call_unresolved");
    expect(value.issues).toContainEqual(
      expect.objectContaining({
        structure: "entry.call_target",
        va: `0x${va(target).toString(16)}`,
        reason: "unmapped",
      }),
    );
    expect(value.coverage.status).toBe("partial");
  });

  it("does not decode a pushed structure without VB5!", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes.write("XB5!", vbFixtureOffset(fixture.header), "latin1");
    const value = await report(fixture.bytes);
    expect(value.verdict.unknown_reason).toBe("header_magic_mismatch");
    expect(value.entry?.header_magic_hex).toBe("58423521");
    expect(value.header).toBe(null);
  });

  it("reports a pushed address outside the image", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes.writeUInt32LE(0x7fff0000, vbFixtureOffset(fixture.entry) + 1);
    const value = await report(fixture.bytes);
    expect(value.verdict.unknown_reason).toBe("header_unmapped");
    expect(value.entry?.header_magic_hex).toBe(null);
  });

  it("reports a non-x86 image", async () => {
    const value = await report(visualBasicFixture({ machine: 0x1c0 }).bytes);
    expect(value).toMatchObject({
      architecture: "arm",
      verdict: { unknown_reason: "not_x86" },
    });
  });
});

describe("structures that do not validate", () => {
  it("reports an ObjectInfo whose back-pointer does not match", async () => {
    const fixture = visualBasicFixture();
    const info = fixture.objects[0]!.info;
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(info) + 0x18);
    const value = await report(fixture.bytes);
    expect(value.objects[0]).toMatchObject({
      name: { text: "frmMain" },
      info: null,
      controls: [],
    });
    expect(value.issues).toMatchObject([
      {
        structure: "object_info",
        index: 0,
        va: `0x${va(info).toString(16)}`,
        reason: "back_pointer_mismatch",
      },
    ]);
    expect(value.coverage.status).toBe("partial");
  });

  it("reports an unmapped object array, object table and project info", async () => {
    const fixture = visualBasicFixture();
    fixture.bytes.writeUInt32LE(
      0x7fff0000,
      vbFixtureOffset(fixture.objectTable) + 0x30,
    );
    const value = await report(fixture.bytes);
    expect(value.objects).toEqual([]);
    expect(value.issues.map((issue) => issue.structure)).toEqual([
      "public_object_descriptor",
      "public_object_descriptor",
      "public_object_descriptor",
    ]);
    fixture.bytes.writeUInt32LE(
      0x7fff0000,
      vbFixtureOffset(fixture.header) + 0x30,
    );
    const noProject = await report(fixture.bytes);
    expect(noProject).toMatchObject({
      project: null,
      object_table: null,
      compilation: null,
      issues: [{ structure: "project_info", reason: "unmapped" }],
    });
  });

  it("reports declared records behind a null table pointer", async () => {
    const fixture = visualBasicFixture({ pcode: true });
    const [form, module, thing] = fixture.objects;
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(form!.optional!) + 0x24);
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(fixture.header) + 0x4c);
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(module!.info) + 0x24);
    fixture.bytes.writeUInt32LE(5, vbFixtureOffset(module!.descriptor) + 0x1c);
    fixture.bytes.writeUInt32LE(0, vbFixtureOffset(module!.descriptor) + 0x20);
    fixture.bytes.writeUInt32LE(
      0xffffffff,
      vbFixtureOffset(thing!.descriptor) + 0x20,
    );
    const value = await report(fixture.bytes);
    expect(value.gui_table).toEqual([]);
    expect(value.objects[0]).toMatchObject({ control_count: 2, controls: [] });
    expect(value.objects[1]).toMatchObject({
      method_name_count: 5,
      method_names: [],
      method_table_count: 1,
      methods: [],
    });
    expect(value.objects[2]).toMatchObject({
      method_name_count: 1,
      method_names: [],
    });
    expect(
      value.issues.map(({ structure, index, va, reason }) => ({
        structure,
        index,
        va,
        reason,
      })),
    ).toEqual([
      {
        structure: "vb_header.gui_table",
        index: null,
        va: "0x0",
        reason: "null_table",
      },
      {
        structure: "optional_object_info.controls",
        index: 0,
        va: "0x0",
        reason: "null_table",
      },
      {
        structure: "object_info.methods",
        index: 1,
        va: "0x0",
        reason: "null_table",
      },
      {
        structure: "public_object_descriptor.method_names",
        index: 2,
        va: "0xffffffff",
        reason: "null_table",
      },
    ]);
    expect(value.coverage.status).toBe("partial");
  });

  it("stops the GUI table at an entry of another size", async () => {
    const fixture = visualBasicFixture({ forms: 2 });
    fixture.bytes.writeUInt32LE(0x60, vbFixtureOffset(fixture.guiTable));
    const value = await report(fixture.bytes);
    expect(value.gui_table).toEqual([]);
    expect(value.issues).toMatchObject([
      { structure: "gui_table", index: 0, reason: "size_mismatch" },
    ]);
  });

  it("counts method name slots that do not reach an identifier", async () => {
    const fixture = visualBasicFixture({
      objects: [
        { name: "clsA", flags: 0x118003, methodNames: ["Good", "@bad", "X"] },
      ],
      forms: 0,
    });
    const value = await report(fixture.bytes);
    const descriptor = fixture.objects[0]!.descriptor;
    const table = fixture.bytes.readUInt32LE(
      vbFixtureOffset(descriptor) + 0x20,
    );
    fixture.bytes.writeUInt32LE(
      0x7fff0000,
      vbFixtureOffset(table - VB_FIXTURE_IMAGE_BASE + 8),
    );
    expect(value.objects[0]).toMatchObject({
      method_names: [{ text: "Good" }, null, { text: "X" }],
      unresolved_method_name_slots: 1,
    });
    const unmapped = await report(fixture.bytes);
    expect(unmapped.objects[0]).toMatchObject({
      method_names: [{ text: "Good" }, null, null],
      unresolved_method_name_slots: 2,
    });
    expect(unmapped.coverage.status).toBe("complete");
  });
});

describe("per-call caps", () => {
  it.each([
    [{ max_objects: 1 }, "max_objects", { examined_objects: 1 }],
    [{ max_controls: 1 }, "max_controls", { examined_controls: 1 }],
    [{ max_methods: 1 }, "max_methods", { examined_methods: 1 }],
  ] as const)(
    "stops at %j with partial coverage",
    async (input, stop, counts) => {
      const value = await report(visualBasicFixture().bytes, input);
      expect(value.coverage).toMatchObject({
        status: "partial",
        stop_reason: stop,
        declared_objects: 3,
        ...counts,
      });
    },
  );
});

describe("failures", () => {
  it("refuses a file that is not a PE image", async () => {
    const result = await inspect(Buffer.from("not an executable"));
    if (result.ok) throw new Error("Expected a target failure");
    expect(result.error._tag).toBe("AnalysisTargetFailureError");
  });

  it("reports a short read of any structure as an integrity failure", async () => {
    const root = await createTestTempDirectory("rea-visual-basic-short-read-");
    const path = join(root, "sample.exe");
    await writeFile(path, visualBasicFixture({ pcode: true }).bytes);
    const read = async (shortAt?: number) => {
      const fault = artifactRangeReads(shortAt);
      const provider = new VisualBasicProvider(fault);
      try {
        const result = await provider.inspect(
          inspectVisualBasicInputSchema.parse({ path }),
        );
        return { fault, result };
      } finally {
        await provider.close();
      }
    };
    const complete = await read();
    if (!complete.result.ok) throw complete.result.error;
    expect(complete.result.value.coverage.status).toBe("complete");
    expect(complete.fault.reads.length).toBeGreaterThan(0);
    for (const [shortAt, { offset }] of complete.fault.reads.entries()) {
      const { fault, result } = await read(shortAt);
      if (result.ok)
        throw new Error(`Expected a read-coverage failure at ${offset}`);
      expect(result.error.cause, `offset ${offset}`).toMatchObject({
        reason: "integrity",
        integrityCheck: "read-coverage",
      });
      expect(fault.handles.map((file) => file.fd)).toEqual([-1]);
    }
  });

  it("stops when cancelled", async () => {
    const result = await inspect(
      visualBasicFixture().bytes,
      {},
      AbortSignal.abort(),
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
  });
});

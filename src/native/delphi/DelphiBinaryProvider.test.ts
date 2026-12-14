import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  delphiBinarySchema,
  inspectDelphiBinaryInputSchema,
} from "../../domain/native/delphiBinary.js";
import {
  delphiPeFixture,
  lazarusUnicodeDfm,
  dfmStream,
  packageInfoPayload,
  PF_DELPHI_EXE,
} from "../../domain/native/delphiBinary.fixture.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { DelphiBinaryProvider } from "./DelphiBinaryProvider.js";

/**
 * Runs `run` while counting Map and Set lookups and insertions, the steps a
 * repeated walk multiplies. Unlike elapsed time, the count does not depend on
 * how loaded the host is; past `allowed` each further step throws, so a
 * quadratic walk stops at the bound instead of running on.
 */
const lookupsDuring = async <T>(allowed: number, run: () => Promise<T>) => {
  let lookups = 0;
  const counted = (original: (...args: never[]) => unknown) =>
    function (this: unknown, ...args: never[]) {
      if (++lookups > allowed)
        throw new Error(`more than ${allowed.toString()} lookups`);
      return original.apply(this, args);
    } as never;
  const { get, has, set } = Map.prototype;
  const { has: setHas, add } = Set.prototype;
  const spies = [
    vi.spyOn(Map.prototype, "get").mockImplementation(counted(get)),
    vi.spyOn(Map.prototype, "has").mockImplementation(counted(has)),
    vi.spyOn(Map.prototype, "set").mockImplementation(counted(set)),
    vi.spyOn(Set.prototype, "has").mockImplementation(counted(setHas)),
    vi.spyOn(Set.prototype, "add").mockImplementation(counted(add)),
  ];
  try {
    const result = await run();
    return { result, lookups };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

const inspect = async (bytes: Buffer, input: Record<string, unknown> = {}) => {
  const root = await createTestTempDirectory("rea-delphi-provider-");
  const path = join(root, "app.exe");
  await writeFile(path, bytes);
  const provider = new DelphiBinaryProvider();
  try {
    return await provider.inspect(
      inspectDelphiBinaryInputSchema.parse({ path, ...input }),
    );
  } finally {
    await provider.close();
  }
};

const form = (name: string, handler: string, className = "TForm1") =>
  dfmStream({
    className,
    name,
    properties: [
      ["Caption", "Demo"],
      ["OnCreate", { ident: handler }],
    ],
    children: [
      {
        className: "TButton",
        name: "Button1",
        properties: [["OnClick", { ident: "Button1Click" }]],
      },
    ],
  });

const application = (plus = false) =>
  delphiPeFixture({
    plus,
    classes: [
      { name: "TObject", unit: "System" },
      { name: "TCustomForm", parent: "TObject", methods: ["FormCreate"] },
      {
        name: "TForm1",
        parent: "TCustomForm",
        unit: "Unit1",
        methods: ["Button1Click"],
      },
    ],
    resources: [
      { name: "DVCLAL", payload: Buffer.alloc(16, 0xa5) },
      {
        name: "PACKAGEINFO",
        payload: packageInfoPayload(
          PF_DELPHI_EXE,
          [],
          ["System", "SysInit", "Unit1"],
        ),
      },
      { name: "TFORM1", payload: form("Form1", "FormCreate") },
      { name: "README", payload: Buffer.from("not a form") },
    ],
  });

describe("Delphi binary provider", () => {
  it.each([false, true])(
    "identifies the image and binds form events to inherited published methods (PE32+ %s)",
    async (plus) => {
      const image = application(plus);
      const result = await inspect(image.bytes);
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      const report = delphiBinarySchema.parse(result.value);
      expect(report.verdict).toMatchObject({
        status: "identified",
        producer: "delphi",
        markers: [
          "packageinfo",
          "dvclal",
          "tpf0_forms",
          "vmt_tobject",
          "vmt_hierarchy",
        ],
      });
      expect(report.format).toBe(plus ? "pe32-plus" : "pe32");
      expect(report.vmt.coverage).toMatchObject({
        status: "complete",
        sections: ["CODE"],
      });
      expect(report.vmt.classes.map((entry) => entry.name)).toEqual([
        "TObject",
        "TCustomForm",
        "TForm1",
      ]);
      const [decoded] = report.forms.items;
      expect(report.forms.items).toHaveLength(1);
      expect(report.forms.resources).toEqual([
        { kind: "name", name: "TFORM1" },
      ]);
      expect(decoded).toMatchObject({
        resource_index: 0,
        status: "decoded",
        root_class: "TForm1",
        root_class_vmt_rva: image.vmtRva("TForm1"),
      });
      expect(
        decoded?.event_handlers.map((handler) => [
          handler.owner.index,
          handler.property,
          handler.method,
        ]),
      ).toEqual([
        [0, "OnCreate", "FormCreate"],
        [1, "OnClick", "Button1Click"],
      ]);
      expect(
        image.bytes
          .subarray(decoded?.offset, (decoded?.offset ?? 0) + 4)
          .toString("latin1"),
      ).toBe("TPF0");
    },
  );

  it("reports a stopped VMT scan and spent form budgets as partial coverage", async () => {
    const image = application();
    const result = await inspect(image.bytes, {
      max_classes: 1,
      max_form_objects: 1,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.vmt.coverage).toMatchObject({
      status: "partial",
      stop_reason: "max_classes",
    });
    expect(result.value.forms.coverage).toMatchObject({
      status: "partial",
      located: 1,
      decoded: 0,
      objects: 1,
    });
    expect(result.value.forms.items[0]).toMatchObject({
      status: "stopped",
      stop_reason: "max_form_objects",
      event_handlers: [],
    });
  });

  it("fails rather than reporting no forms when the RT_RCDATA branch is unreadable", async () => {
    const image = application();
    const bytes = Buffer.from(image.bytes);
    // Point the RT_RCDATA type entry (the only one, after the 16-byte root
    // header of the first section) outside the tree.
    const resourceRoot = bytes.readUInt32LE(
      bytes.readUInt32LE(60) + 24 + 224 + 20,
    );
    bytes.writeUInt32LE(0x8000fff0, resourceRoot + 16 + 4);
    const result = await inspect(bytes);
    if (result.ok) throw new Error("Expected a malformed resource tree");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_delphi_binary",
    });
  });

  it("keeps PACKAGEINFO, classes and earlier forms when a later form read fails", async () => {
    const large = dfmStream({
      className: "TForm2",
      name: "Form2",
      properties: [["Glyph.Data", { binary: Buffer.alloc(64 * 1024) }]],
    });
    const image = delphiPeFixture({
      classes: [
        { name: "TObject", unit: "System" },
        { name: "TForm1", parent: "TObject", methods: ["FormCreate"] },
      ],
      resources: [
        {
          name: "PACKAGEINFO",
          payload: packageInfoPayload(PF_DELPHI_EXE, [], ["System"]),
        },
        { name: "TFORM1", payload: form("Form1", "FormCreate") },
        { name: "TFORM2", payload: large },
      ],
    });
    // Everything but the large form fits the read allowance.
    const result = await inspect(image.bytes, {
      max_file_bytes: image.bytes.length - 32 * 1024,
    });
    if (result.ok)
      throw new Error("Expected the form read to exceed max_file_bytes");
    const partial = delphiBinarySchema.parse(result.error.partialObservation);
    expect(partial.package_info).toMatchObject({ status: "decoded" });
    expect(partial.verdict.status).toBe("identified");
    expect(partial.vmt.coverage).toMatchObject({
      status: "complete",
      stop_reason: null,
    });
    expect(partial.vmt.classes.map((entry) => entry.name)).toEqual([
      "TObject",
      "TForm1",
    ]);
    expect(
      partial.forms.items.map((item) => [item.status, item.stop_reason]),
    ).toEqual([
      ["decoded", null],
      ["not_decoded", "inspection_failed"],
    ]);
    // Handlers bind when the report is assembled, so the failure keeps them.
    expect(partial.forms.items[0]?.event_handlers).toEqual([
      expect.objectContaining({ property: "OnCreate", method: "FormCreate" }),
    ]);
    expect(partial.forms.coverage).toMatchObject({
      status: "partial",
      located: 2,
      decoded: 1,
    });
  });

  it("keeps a read-budget refusal primary when closing the file then fails", async () => {
    const large = dfmStream({
      className: "TForm2",
      name: "Form2",
      properties: [["Glyph.Data", { binary: Buffer.alloc(64 * 1024) }]],
    });
    const image = delphiPeFixture({
      classes: [{ name: "TObject", unit: "System" }],
      resources: [
        {
          name: "PACKAGEINFO",
          payload: packageInfoPayload(PF_DELPHI_EXE, [], ["System"]),
        },
        { name: "TFORM2", payload: large },
      ],
    });
    const root = await createTestTempDirectory("rea-delphi-provider-");
    const path = join(root, "app.exe");
    await writeFile(path, image.bytes);
    const originalClose = OwnedFileHandle.prototype.close;
    let failClose = true;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (failClose) throw new Error("Fixture descriptor close unavailable");
        return originalClose.call(this);
      });
    const provider = new DelphiBinaryProvider();
    try {
      const result = await provider.inspect(
        inspectDelphiBinaryInputSchema.parse({
          path,
          max_file_bytes: image.bytes.length - 32 * 1024,
        }),
      );
      if (result.ok) throw new Error("Expected the form read to be refused");
      // The close failure is reported, with the refusal as its primary error.
      expect(result.error).toMatchObject({
        cleanupIncomplete: true,
        diagnostics: {
          primary_error: {
            code: "resource_constraint",
            message: expect.stringContaining("max_file_bytes read allowance"),
          },
        },
      });
      expect(
        delphiBinarySchema.parse(result.error.partialObservation).package_info,
      ).toMatchObject({ status: "decoded" });
    } finally {
      failClose = false;
      await provider.close();
      close.mockRestore();
    }
  });

  it("keeps nothing but the file identity when cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const root = await createTestTempDirectory("rea-delphi-provider-");
    const path = join(root, "app.exe");
    await writeFile(path, application().bytes);
    const provider = new DelphiBinaryProvider();
    try {
      const result = await provider.inspect(
        inspectDelphiBinaryInputSchema.parse({ path }),
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error.partialObservation).toBeUndefined();
    } finally {
      await provider.close();
    }
  });

  it("binds forms that share a root class against one method lookup", async () => {
    const methods = Array.from(
      { length: 5_000 },
      (_, index) => `M${index.toString(36)}`,
    );
    // Forms sharing a root class bind against one lookup, not one per form:
    // rebuilding it per form makes about 15 million lookups (3,000 forms x
    // 5,000 methods); sharing it makes about 270,000 for the whole inspection.
    const handler = "M0";
    const forms = Array.from({ length: 3_000 }, (_, index) => ({
      name: `TFORM${index.toString()}`,
      payload: form(`Form${index.toString()}`, handler),
    }));
    const image = delphiPeFixture({
      classes: [
        { name: "TObject" },
        { name: "TForm1", parent: "TObject", methods },
      ],
      resources: forms,
    });
    const allowed = 100 * (methods.length + forms.length);
    const { result, lookups } = await lookupsDuring(allowed, () =>
      inspect(image.bytes),
    );
    expect(lookups).toBeLessThanOrEqual(allowed);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items).toHaveLength(3_000);
    expect(
      result.value.forms.items.every(
        (item) =>
          item.event_handlers.length === 1 &&
          item.event_handlers[0]?.method === handler,
      ),
    ).toBe(true);
  });

  it("resolves inherited handlers without copying the ancestor per form class", async () => {
    // Each form names its own subclass of one large ancestor. Copying the
    // ancestor's methods into a map per subclass makes 7 million insertions;
    // per-class maps hold each method once (about 200,000 lookups in all).
    const methods = Array.from(
      { length: 5_000 },
      (_, index) => `M${index.toString(36)}`,
    );
    const handler = "M0";
    const subclasses = Array.from(
      { length: 1_400 },
      (_, index) => `TFORM${index.toString()}`,
    );
    const image = delphiPeFixture({
      classes: [
        { name: "TObject" },
        { name: "TBase", parent: "TObject", methods },
        ...subclasses.map((name) => ({ name, parent: "TBase" })),
      ],
      resources: subclasses.map((name, index) => ({
        name,
        payload: form(`Form${index.toString()}`, handler, name),
      })),
    });
    const allowed = 100 * (methods.length + subclasses.length);
    const { result, lookups } = await lookupsDuring(allowed, () =>
      inspect(image.bytes),
    );
    expect(lookups).toBeLessThanOrEqual(allowed);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items).toHaveLength(1_400);
    expect(
      result.value.forms.items.every(
        (item) =>
          item.event_handlers.length === 1 &&
          item.event_handlers[0]?.method === handler,
      ),
    ).toBe(true);
  });

  it("looks up handler names no class declares without walking the parent chain", async () => {
    // One form whose root sits at the bottom of a long class chain names many
    // handlers no class declares. Walking the chain for each name makes 48
    // million lookups (2,400 classes x 20,000 names); the name index answers
    // each in one (about 270,000 for the whole inspection).
    const depth = 2_400;
    const chain = Array.from({ length: depth }, (_, index) => ({
      name: `TC${index.toString()}`,
      parent: index === 0 ? "TObject" : `TC${(index - 1).toString()}`,
      ...(index === 0 ? { methods: ["Handled"] } : {}),
    }));
    const root = chain.at(-1)!.name;
    const unmatched = Array.from(
      { length: 20_000 },
      (_, index) =>
        [
          `OnX${index.toString()}`,
          { ident: `Missing${index.toString()}` },
        ] as const,
    );
    const image = delphiPeFixture({
      classes: [{ name: "TObject" }, ...chain],
      resources: [
        {
          name: "TFORMDEEP",
          payload: dfmStream({
            className: root,
            name: "Deep",
            properties: [["OnCreate", { ident: "Handled" }], ...unmatched],
          }),
        },
      ],
    });
    const allowed = 100 * (depth + unmatched.length);
    const { result, lookups } = await lookupsDuring(allowed, () =>
      inspect(image.bytes),
    );
    expect(lookups).toBeLessThanOrEqual(allowed);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items[0]?.event_handlers).toEqual([
      expect.objectContaining({ property: "OnCreate", method: "Handled" }),
    ]);
  });

  it("stores a form resource's name once however many languages it has", async () => {
    // Each language of an RT_RCDATA entry is its own form; repeating the
    // entry's name in every form row let one long name multiply by the
    // language count in the report.
    const name = `TFORM_${"X".repeat(4_000)}`;
    const languages = 64;
    const image = delphiPeFixture({
      classes: [
        { name: "TObject" },
        { name: "TForm1", parent: "TObject", methods: ["FormCreate"] },
      ],
      resources: Array.from({ length: languages }, (_, language) => ({
        name,
        language: 1024 + language,
        payload: form("Form1", "FormCreate"),
      })),
    });
    const result = await inspect(image.bytes);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.resources).toEqual([{ kind: "name", name }]);
    expect(result.value.forms.items).toHaveLength(languages);
    expect(
      result.value.forms.items.every((item) => item.resource_index === 0),
    ).toBe(true);
    expect(JSON.stringify(result.value).split(name)).toHaveLength(2);
  });

  it("reads no classes from a plain PE and reports no markers", async () => {
    const result = await inspect(delphiPeFixture({}).bytes);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.verdict).toMatchObject({
      status: "unknown",
      unknown_reason: "no_markers",
      markers: [],
    });
  });

  it("names each packer section once when headers repeat it", async () => {
    const bytes = delphiPeFixture({}).bytes;
    const pe = bytes.readUInt32LE(60);
    const count = bytes.readUInt16LE(pe + 6);
    const table = pe + 24 + bytes.readUInt16LE(pe + 20);
    const names = ["UPX1", "UPX0", "UPX1", "UPX1"];
    for (const [index, name] of names.entries()) {
      const header = table + 40 * (count + index);
      expect(bytes.subarray(header, header + 40).equals(Buffer.alloc(40))).toBe(
        true,
      );
      bytes.write(name, header, "ascii");
      bytes.writeUInt32LE(0x1000, header + 8);
      bytes.writeUInt32LE(0x100000 + 0x1000 * index, header + 12);
      bytes.writeUInt32LE(0xe0000080, header + 36);
    }
    bytes.writeUInt16LE(count + names.length, pe + 6);
    const result = await inspect(bytes);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.packer_sections).toEqual(["UPX1", "UPX0"]);
    expect(result.value.verdict.basis).toContain("(UPX1, UPX0)");
  });

  it("reports no class from a code section that a zero-filled section overlaps", async () => {
    const { bytes, codeRva } = application();
    // A third section with no raw data claims the code section's addresses.
    const sections = bytes.readUInt32LE(60);
    const header = sections + 24 + bytes.readUInt16LE(sections + 20) + 80;
    expect(bytes.subarray(header, header + 40).equals(Buffer.alloc(40))).toBe(
      true,
    );
    bytes.writeUInt16LE(3, sections + 6);
    bytes.write(".bss", header, "ascii");
    bytes.writeUInt32LE(0x10000, header + 8);
    bytes.writeUInt32LE(codeRva, header + 12);
    bytes.writeUInt32LE(0xc0000080, header + 36);
    const result = await inspect(bytes);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const report = delphiBinarySchema.parse(result.value);
    expect(report.vmt.classes).toEqual([]);
    expect(report.vmt.coverage.sections).toEqual(["CODE"]);
    expect(report.verdict.markers).not.toContain("vmt_tobject");
  });
});

it("does not report an FPC Unicode value as a Delphi double", async () => {
  const image = delphiPeFixture({
    resources: [{ name: "TFORM1", payload: lazarusUnicodeDfm() }],
  });
  const result = await inspect(image.bytes);
  if (!result.ok) throw result.error;
  expect(result.value.verdict.status).toBe("unknown");
  expect(result.value.forms.coverage.status).toBe("partial");
  const [form] = result.value.forms.items;
  expect(form).toMatchObject({
    status: "stopped",
    stop_reason: "unknown_dialect",
  });
  expect(form?.objects[0]?.properties.map(({ name }) => name)).toEqual([
    "Before",
  ]);
});

it.each([false, true])(
  "keeps PACKAGEINFO when a later form probe fails (close failure %s)",
  async (failCleanup) => {
    const info = packageInfoPayload(
      PF_DELPHI_EXE,
      [],
      Array.from({ length: 600 }, (_, i) => "FixtureUnit" + String(i)),
    );
    const form = dfmStream({ className: "TForm1", name: "Form1" });
    const image = delphiPeFixture({
      resources: [
        { name: "PACKAGEINFO", payload: info },
        { name: "TFORM1", payload: form },
      ],
    });
    const root = await createTestTempDirectory("rea-delphi-early-read-");
    const path = join(root, "app.exe");
    await writeFile(path, image.bytes);
    const target = image.bytes.indexOf(form);
    expect(target).toBeGreaterThan(4096);
    const probe = await open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    const originalRead = prototype.read;
    await probe.close();
    let injected = false;
    const read = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (args[3] === target && args[2] === 4) {
        injected = true;
        throw Object.assign(new Error("Fixture form-signature read failed"), {
          code: "EIO",
        });
      }
      return Reflect.apply(originalRead, this, args);
    } as FileHandle["read"]);
    const originalClose = OwnedFileHandle.prototype.close;
    let failClose = failCleanup;
    const close = failCleanup
      ? vi
          .spyOn(OwnedFileHandle.prototype, "close")
          .mockImplementation(async function (this: OwnedFileHandle) {
            if (failClose)
              throw new Error("Fixture descriptor close unavailable");
            return originalClose.call(this);
          })
      : undefined;
    const provider = new DelphiBinaryProvider();
    try {
      const result = await provider.inspect(
        inspectDelphiBinaryInputSchema.parse({ path }),
      );
      expect(injected).toBe(true);
      if (result.ok) throw new Error("Expected the resource probe to fail");
      const partial = delphiBinarySchema.parse(result.error.partialObservation);
      expect(partial.package_info).toMatchObject({
        status: "decoded",
        units: expect.arrayContaining([{ name: "FixtureUnit0", flags: 0 }]),
      });
      expect(partial.vmt.coverage).toMatchObject({
        status: "partial",
        stop_reason: "inspection_failed",
      });
      expect(partial.vmt.classes).toEqual([]);
      expect(partial.forms.items).toEqual([]);
      expect(partial.forms.coverage.status).toBe("partial");
      if (failCleanup) {
        expect(result.error.cleanupIncomplete).toBe(true);
        expect(result.error.diagnostics).toMatchObject({
          primary_error: {
            code: "artifact_operation_failed",
            details: {
              reason: "io",
              detail: "Fixture form-signature read failed",
            },
          },
          cleanup_error: { code: "cleanup_incomplete" },
        });
      }
    } finally {
      read.mockRestore();
      failClose = false;
      try {
        await provider.close();
      } finally {
        close?.mockRestore();
      }
    }
  },
);

it("keeps form identifiers unresolved when an unread override may exist", async () => {
  const image = delphiPeFixture({
    classes: [
      { name: "TObject" },
      { name: "TBase", parent: "TObject", methods: ["FormCreate"] },
      { name: "TChild", parent: "TBase", methods: ["FormCreate"] },
    ],
    resources: [
      {
        name: "FORM",
        payload: dfmStream({
          className: "TChild",
          name: "Form",
          properties: [["OnCreate", { ident: "FormCreate" }]],
        }),
      },
    ],
  });
  const bounded = await inspect(image.bytes, { max_published_members: 1 });
  if (!bounded.ok) throw bounded.error;
  expect(
    bounded.value.vmt.classes.find((entry) => entry.name === "TChild")?.tables
      .methods,
  ).toBe("stopped");
  const retained = bounded.value.forms.items[0];
  expect(retained?.objects[0]?.properties).toEqual([
    expect.objectContaining({
      name: "OnCreate",
      value: expect.objectContaining({ type: "ident", value: "FormCreate" }),
    }),
  ]);
  expect(retained?.event_handlers).toEqual([]);
  const complete = await inspect(image.bytes);
  if (!complete.ok) throw complete.error;
  expect(complete.value.forms.items[0]?.event_handlers).toEqual([
    expect.objectContaining({ property: "OnCreate", method: "FormCreate" }),
  ]);
});

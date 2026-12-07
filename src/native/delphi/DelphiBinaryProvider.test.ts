import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  delphiBinarySchema,
  inspectDelphiBinaryInputSchema,
} from "../../domain/native/delphiBinary.js";
import {
  delphiPeFixture,
  dfmStream,
  packageInfoPayload,
  PF_DELPHI_EXE,
} from "../../domain/native/delphiBinary.fixture.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { DelphiBinaryProvider } from "./DelphiBinaryProvider.js";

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
      expect(decoded).toMatchObject({
        resource: { kind: "name", name: "TFORM1" },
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
    // rebuilding it per form took about 1.3 s here, sharing it about 0.4 s.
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
    const started = performance.now();
    const result = await inspect(image.bytes);
    const elapsed = performance.now() - started;
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items).toHaveLength(3_000);
    expect(
      result.value.forms.items.every(
        (item) =>
          item.event_handlers.length === 1 &&
          item.event_handlers[0]?.method === handler,
      ),
    ).toBe(true);
    expect(elapsed).toBeLessThan(900);
  });

  it("resolves inherited handlers without copying the ancestor per form class", async () => {
    // Each form names its own subclass of one large ancestor. Copying the
    // ancestor's methods into a map per subclass retained 7 million entries
    // and took about 0.75 s here; per-class maps hold each method once (0.3 s).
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
    const started = performance.now();
    const result = await inspect(image.bytes);
    const elapsed = performance.now() - started;
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items).toHaveLength(1_400);
    expect(
      result.value.forms.items.every(
        (item) =>
          item.event_handlers.length === 1 &&
          item.event_handlers[0]?.method === handler,
      ),
    ).toBe(true);
    expect(elapsed).toBeLessThan(600);
  });

  it("looks up handler names no class declares without walking the parent chain", async () => {
    // One form whose root sits at the bottom of a long class chain names many
    // handlers no class declares. Walking the chain for each name took about
    // 3 s here (2,400 classes x 20,000 names); the name index answers each
    // in one lookup (about 30 ms).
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
    const started = performance.now();
    const result = await inspect(image.bytes);
    const elapsed = performance.now() - started;
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.forms.items[0]?.event_handlers).toEqual([
      expect.objectContaining({ property: "OnCreate", method: "Handled" }),
    ]);
    expect(elapsed).toBeLessThan(500);
  });

  it("stops binding handlers once the lookup allowance shared by every form runs out", async () => {
    // Every form class declares the same handler names, so each name's lookup
    // inspects every declaring class. One form costs its 3-class chain plus
    // 16 names x 40 declarations = 643 units of `max_handler_lookups`.
    const names = Array.from(
      { length: 16 },
      (_, index) => `H${index.toString()}`,
    );
    const classes = Array.from({ length: 40 }, (_, index) => ({
      name: `TF${index.toString()}`,
      parent: "TBase",
      methods: names,
    }));
    const perForm = 3 + names.length * classes.length;
    const handlerForm = (className: string) =>
      dfmStream({
        className,
        name: "Form",
        properties: names.map(
          (name) => [`On${name}`, { ident: name }] as const,
        ),
      });
    const image = delphiPeFixture({
      classes: [
        { name: "TObject" },
        { name: "TBase", parent: "TObject" },
        ...classes,
      ],
      resources: [
        ...classes.slice(0, 3).map(({ name }) => ({
          name: name.toUpperCase(),
          payload: handlerForm(name),
        })),
        {
          name: "TF3",
          payload: dfmStream({
            className: "TF3",
            name: "Form",
            properties: [["OnClick", { ident: "Undeclared" }]],
          }),
        },
      ],
    });
    // Two whole forms, then the third form's chain and its first name.
    const result = await inspect(image.bytes, {
      max_handler_lookups: 2 * perForm + 3 + classes.length,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const [first, second, third, undeclared] = result.value.forms.items;
    for (const complete of [first, second]) {
      expect(complete).toMatchObject({ status: "decoded", stop_reason: null });
      expect(complete?.event_handlers).toHaveLength(names.length);
    }
    expect(third).toMatchObject({
      status: "stopped",
      stop_reason: "max_handler_lookups",
      event_handlers: [
        expect.objectContaining({ property: "OnH0", method: "H0" }),
      ],
    });
    expect(third?.objects[0]?.properties).toHaveLength(names.length);
    // A name no class declares needs no allowance, so its answer stays exact.
    expect(undeclared).toMatchObject({
      status: "decoded",
      stop_reason: null,
      event_handlers: [],
    });
    expect(result.value.forms.coverage).toMatchObject({
      status: "partial",
      decoded: 3,
    });

    const unbounded = await inspect(image.bytes);
    if (!unbounded.ok) throw new Error(JSON.stringify(unbounded.error));
    expect(
      unbounded.value.forms.items.map((item) => [
        item.stop_reason,
        item.event_handlers.length,
      ]),
    ).toEqual([
      [null, names.length],
      [null, names.length],
      [null, names.length],
      [null, 0],
    ]);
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
});

import { RokuPackageService } from "../application/roku/RokuPackageService.js";
import { runWithAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { RokuReportBudget } from "../domain/roku/RokuReportBudget.js";
import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  inspectRokuPackageInputSchema,
  rokuPackageSchema,
  type InspectRokuPackageInput,
} from "../domain/roku/rokuPackage.js";
import { indexBrightScript } from "../domain/roku/brightScriptIndex.js";
import { parseRokuManifest } from "../domain/roku/rokuManifest.js";
import { addText } from "../domain/zip/zipTextMember.fixture.js";
import { rokuPackageFixture } from "./RokuPackage.fixture.js";
import {
  ROKU_LIMITATIONS,
  parseRokuPackage,
  resolveRokuScriptUri,
  rokuExtendsCycles,
} from "./RokuPackageParser.js";
import { RokuPackageProvider } from "./RokuPackageProvider.js";

const PATH = "/artifacts/channel.zip";

const parse = async (
  bytes: Uint8Array,
  input: Partial<InspectRokuPackageInput> = {},
) =>
  rokuPackageSchema.parse(
    await parseRokuPackage(
      bytes,
      {
        path: PATH,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
      inspectRokuPackageInputSchema.parse({ path: PATH, ...input }),
    ),
  );

it("reads the manifest identity and keeps every key verbatim", async () => {
  const report = await parse(await rokuPackageFixture());
  expect(report.identity).toEqual({
    title: "Demo Channel",
    major_version: "2",
    minor_version: "1",
    build_version: "00042",
    version: "2.1.00042",
    ui_resolutions: ["fhd", "hd"],
    bs_const: [
      { name: "DEBUG", value: true, raw: "true" },
      { name: "TRACE", value: false, raw: "false" },
    ],
  });
  expect(report.manifest_entries).toContainEqual({
    key: "splash_color",
    value: "#000000",
    raw: "splash_color=#000000",
    line: 8,
  });
  expect(report.manifest?.bytes).toBeGreaterThan(0);
});

it("reports malformed and repeated manifest lines and no version for text parts", () => {
  const parsed = parseRokuManifest(
    "title=A\nnot a pair\ntitle=B\nmajor_version=1\nminor_version=x\nbuild_version=3\n",
  );
  expect(parsed.identity.title).toBe("A");
  expect(parsed.identity.version).toBeNull();
  expect(parsed.entries.map((entry) => entry.value)).toEqual([
    "A",
    "B",
    "1",
    "x",
    "3",
  ]);
  expect(parsed.limitations).toEqual([
    "Manifest line 2 is not a key=value pair and was skipped.",
    'Manifest key "title" appears more than once; identity uses the first value, line 1.',
  ]);
});

it("builds the SceneGraph component graph with resolved script includes", async () => {
  const report = await parse(await rokuPackageFixture());
  const home = report.components.find(
    (component) => component.name === "HomeScene",
  );
  expect(home).toEqual({
    name: "HomeScene",
    extends: "BaseScene",
    extends_component: true,
    path: "components/HomeScene.xml",
    line: 2,
    interface_fields: [
      {
        id: "selected",
        type: "string",
        on_change: "onSelected",
        always_notify: "true",
        alias: null,
      },
    ],
    interface_functions: ["reload"],
    scripts: [
      {
        uri: "pkg:/components/HomeScene.brs",
        path: "components/HomeScene.brs",
        present: true,
      },
      { uri: "Missing.brs", path: "components/Missing.brs", present: false },
      { uri: "libpkg:/shared.brs", path: null, present: false },
    ],
    inline_scripts: 0,
  });
  const base = report.components.find(
    (component) => component.name === "BaseScene",
  );
  expect(base).toMatchObject({
    extends: "Scene",
    extends_component: false,
    inline_scripts: 1,
  });
  expect(report.limitations).toContain(
    ROKU_LIMITATIONS.inlineScripts("components/BaseScene.xml"),
  );
});

it("indexes BrightScript functions, calls, observers and network objects", async () => {
  const report = await parse(await rokuPackageFixture());
  const main = report.source_files.find(
    (file) => file.path === "source/main.brs",
  );
  expect(main?.functions).toEqual([
    {
      name: "Main",
      kind: "sub",
      line: 2,
      end_line: 12,
      calls: ["CreateObject", "LogStart", "wait"],
    },
    {
      name: "LogStart",
      kind: "function",
      line: 14,
      end_line: 18,
      calls: [],
    },
  ]);
  const scene = report.source_files.find(
    (file) => file.path === "components/HomeScene.brs",
  );
  // The anonymous function's `end function` does not close init.
  expect(scene?.functions.map((fn) => [fn.name, fn.line, fn.end_line])).toEqual(
    [
      ["init", 1, 11],
      ["onSelected", 13, 15],
    ],
  );
  expect(scene?.functions[0]?.calls).toEqual(["CreateObject", "loadFeed"]);
  expect(scene?.observe_field).toEqual([
    { line: 2, field: "selected", handler: "onSelected" },
    { line: 4, field: null, handler: "onItem" },
  ]);
  expect(scene?.network_uses).toEqual([
    { line: 6, object: "roUrlTransfer" },
    { line: 14, object: "roStreamSocket" },
  ]);
  expect(report.entry_points).toEqual([
    { name: "Main", path: "source/main.brs", line: 2 },
  ]);
});

it("keeps strings and comments out of the BrightScript index", () => {
  const file = indexBrightScript(
    "source/a.brs",
    [
      "function A()",
      '  x = "B()" + """C()"""',
      "  ' D()",
      "  rem E()",
      '  y = 1 \' CreateObject("roUrlTransfer")',
      "  m.obj.F()",
      "  return G(1)",
      "end function",
    ].join("\r\n"),
    10,
  );
  expect(file.functions[0]?.calls).toEqual(["G"]);
  expect(file.network_uses).toEqual([]);
});

it("reports duplicate component names and extends cycles", async () => {
  const component = (name: string, parent: string) =>
    `<component name="${name}" extends="${parent}" />`;
  const report = await parse(
    await rokuPackageFixture({
      "components/A.xml": component("A", "B"),
      "components/B.xml": component("B", "C"),
      "components/C.xml": component("C", "A"),
      "components/again/HomeScene.xml": component("HomeScene", "Group"),
    }),
  );
  expect(report.extends_cycles).toEqual([["A", "B", "C"]]);
  expect(report.duplicate_component_names).toEqual(["HomeScene"]);
  expect(report.limitations).toContain(
    ROKU_LIMITATIONS.extendsCycle(["A", "B", "C", "A"]),
  );
  expect(report.limitations).toContain(
    ROKU_LIMITATIONS.duplicateComponent("HomeScene", [
      "components/HomeScene.xml",
      "components/again/HomeScene.xml",
    ]),
  );
  expect(rokuExtendsCycles([{ name: "S", extends: "S" }])).toEqual([["S"]]);
});

it("lists unreadable members with a reason instead of failing", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "components/Broken.xml": "<component name='Broken'>",
      "components/Other.xml": "<interface />",
      "source/big.brs": `sub Big()\n${"' pad\n".repeat(200)}end sub\n`,
      "source/nested.zip": "PK",
    }),
    { max_source_bytes: 1000 },
  );
  expect(report.unparsed_members).toEqual(
    expect.arrayContaining([
      {
        path: "components/Broken.xml",
        kind: "scenegraph_xml",
        reason: "malformed_xml",
      },
      { path: "source/big.brs", kind: "brightscript", reason: "oversized" },
      {
        path: "source/nested.zip",
        kind: "nested_archive",
        reason: "nested_archive",
      },
    ]),
  );
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      ROKU_LIMITATIONS.notComponent("components/Other.xml", "interface"),
      ROKU_LIMITATIONS.oversized("source/big.brs", 1000),
      ROKU_LIMITATIONS.nestedArchive("source/nested.zip"),
    ]),
  );
  expect(report.member_kind_counts.nested_archive).toBe(1);
});

it("does not parse traversing or duplicated members", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await addText(writer, "manifest", "title=One\n");
  await addText(writer, "./manifest", "title=Two\n");
  await addText(writer, "../escape.brs", "sub Main()\nend sub\n");
  const report = await parse(await writer.close());
  expect(report.identity).toBeNull();
  expect(report.manifest).toEqual({ path: "manifest", bytes: null });
  expect(report.duplicate_paths).toEqual(["manifest"]);
  expect(report.entry_points).toEqual([]);
  expect(report.unparsed_members).toEqual([
    { path: "manifest", kind: "manifest", reason: "duplicate" },
    { path: "../escape.brs", kind: "brightscript", reason: "traverses" },
  ]);
});

it("succeeds without a manifest and says so", async () => {
  const report = await parse(await rokuPackageFixture({ manifest: null }));
  expect(report.manifest).toBeNull();
  expect(report.identity).toBeNull();
  expect(report.limitations).toContain(ROKU_LIMITATIONS.noManifest);
});

it("resolves script URIs against the package root and the XML folder", () => {
  expect(resolveRokuScriptUri("pkg:/source/a.brs", "components/x/A.xml")).toBe(
    "source/a.brs",
  );
  expect(resolveRokuScriptUri("../util.brs", "components/x/A.xml")).toBe(
    "components/util.brs",
  );
  expect(
    resolveRokuScriptUri("../../../up.brs", "components/A.xml"),
  ).toBeNull();
  expect(
    resolveRokuScriptUri("common:/lib.brs", "components/A.xml"),
  ).toBeNull();
});

it("refuses a signed .pkg or other non-ZIP input as unrecognized", async () => {
  const root = await createTestTempDirectory("rea-roku-pkg-");
  const path = join(root, "channel.pkg");
  await writeFile(path, Buffer.alloc(64, 0x41));
  const provider = new RokuPackageProvider();
  try {
    const result = await provider.inspect(
      inspectRokuPackageInputSchema.parse({ path }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error).message).toContain(
      "A signed .pkg is encrypted and is not decoded",
    );
  } finally {
    await provider.close();
  }
});

it("fails without partial success when the manifest exceeds its budget", async () => {
  const root = await createTestTempDirectory("rea-roku-manifest-");
  const path = join(root, "channel.zip");
  await writeFile(
    path,
    await rokuPackageFixture({ manifest: `title=${"x".repeat(200)}\n` }),
  );
  const provider = new RokuPackageProvider();
  try {
    const result = await provider.inspect(
      inspectRokuPackageInputSchema.parse({ path, max_manifest_bytes: 64 }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error).details).toMatchObject({
      limit: { parameter: "max_manifest_bytes" },
    });
  } finally {
    await provider.close();
  }
});

it("refuses a package whose declarations outgrow the report budget", async () => {
  const root = await createTestTempDirectory("rea-roku-report-");
  const path = join(root, "channel.zip");
  // 16 decoded bytes become one function row each.
  await writeFile(
    path,
    await rokuPackageFixture({
      "source/many.brs": "sub F()\nend sub\n".repeat(60_000),
    }),
  );
  const provider = new RokuPackageProvider();
  try {
    const result = await provider.inspect(
      inspectRokuPackageInputSchema.parse({
        path,
        max_report_bytes: 1024 * 1024,
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error).details).toMatchObject({
      limit: { parameter: "max_report_bytes", effective_value: 1024 * 1024 },
    });
  } finally {
    await provider.close();
  }
});

it("keeps every declaration that fits the report budget", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "source/many.brs": "sub F()\nend sub\n".repeat(60_000),
    }),
  );
  expect(
    report.source_files.find((file) => file.path === "source/many.brs")
      ?.functions,
  ).toHaveLength(60_000);
});

it("keeps each manifest line's original text", () => {
  const parsed = parseRokuManifest("  title =  Demo  \n");
  expect(parsed.entries).toEqual([
    { key: "title", value: "Demo", raw: "  title =  Demo  ", line: 1 },
  ]);
});

it("treats rem after a statement separator as a comment", () => {
  const file = indexBrightScript(
    "source/a.brs",
    [
      "sub A()",
      '  x = 1 : rem CreateObject("roUrlTransfer") end sub',
      "  B()",
      "end sub",
    ].join("\n"),
    10,
  );
  expect(file.network_uses).toEqual([]);
  expect(file.functions).toMatchObject([
    { name: "A", end_line: 4, calls: ["B"] },
  ]);
});

it("indexes a line of many unclosed calls without inventing network uses", () => {
  const line = `sub A()\n  ${'CreateObject("roUrlTransfer"'.repeat(40_000)}\nend sub\n`;
  const file = indexBrightScript("source/a.brs", line, line.length);
  expect(file.functions).toHaveLength(1);
  expect(file.network_uses).toEqual([]);
});

it("finds the exact cycle at the end of a long extends chain", () => {
  const length = 50_000;
  const components = Array.from({ length }, (_, at) => ({
    name: `C${String(at)}`,
    extends: `C${String(at === length - 1 ? length - 3 : at + 1)}`,
  }));
  expect(rokuExtendsCycles(components)).toEqual([
    [
      `C${String(length - 3)}`,
      `C${String(length - 2)}`,
      `C${String(length - 1)}`,
    ],
  ]);
});

it("locates the component tag past comments that mention it", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "components/HomeScene.xml": null,
      "components/BaseScene.xml":
        '<?xml version="1.0"?>\n<!-- <component name="Old"> -->\n\n<component name="BaseScene" extends="Scene" />\n',
    }),
  );
  expect(report.components).toMatchObject([{ name: "BaseScene", line: 4 }]);
});

it("reports traversing inventory-only members and a non-UTF-8 manifest", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "manifest",
    new Uint8ArrayReader(new Uint8Array([0xff, 0xfe, 0x41])),
    { level: 0 },
  );
  await addText(writer, "../images/icon.png", "png");
  const report = await parse(await writer.close());
  expect(report.manifest?.bytes).toBe(3);
  expect(report.unparsed_members).toEqual([
    { path: "manifest", kind: "manifest", reason: "not_utf8" },
    { path: "../images/icon.png", kind: "image", reason: "traverses" },
  ]);
});

it("returns every warning of a manifest with hundreds of thousands of malformed lines", async () => {
  const manifest = "x\n".repeat(300_000);
  const report = await parse(await rokuPackageFixture({ manifest }), {
    max_manifest_bytes: 1024 * 1024,
  });
  expect(report.manifest?.bytes).toBe(manifest.length);
  expect(
    report.limitations.filter((line) => line.startsWith("Manifest line ")),
  ).toHaveLength(300_000);
});

it("names the first line of a repeated manifest key", () => {
  const parsed = parseRokuManifest("title=A\nother=1\ntitle=B\ntitle=C\n");
  expect(parsed.identity.title).toBe("A");
  expect(parsed.limitations).toEqual([
    'Manifest key "title" appears more than once; identity uses the first value, line 1.',
    'Manifest key "title" appears more than once; identity uses the first value, line 1.',
  ]);
});

it("keeps every distinct call of a function", () => {
  const calls = Array.from({ length: 300 }, (_, index) => `F${String(index)}`);
  const text = `sub A()\n${calls.map((name) => `  ${name}()`).join("\n")}\nend sub\n`;
  const file = indexBrightScript("source/a.brs", text, text.length);
  expect(file.functions[0]?.calls).toEqual(calls);
});

it("reads call arguments that close far along the line", () => {
  const blanks = " ".repeat(1_000);
  const text = [
    "sub A()",
    `  t = CreateObject(${blanks}"roUrlTransfer"${blanks})`,
    `  m.top.observeField(${blanks}"state",${blanks}"onState"${blanks})`,
    '  m.top.observeField("a" + b, "onB")',
    '  u = CreateObject(CreateObject("roUrlTransfer"))',
    '  v = CreateObject("roUrl""Transfer")',
    "end sub",
  ].join("\n");
  const file = indexBrightScript("source/a.brs", text, text.length);
  expect(file.network_uses).toEqual([
    { line: 2, object: "roUrlTransfer" },
    { line: 5, object: "roUrlTransfer" },
  ]);
  expect(file.observe_field).toEqual([
    { line: 3, field: "state", handler: "onState" },
    { line: 4, field: null, handler: "onB" },
  ]);
});

it("finds the inner network call in deeply nested calls", () => {
  const depth = 40_000;
  const line = `sub A()\n  x = ${"CreateObject(".repeat(depth)}"roUrlTransfer"${")".repeat(depth)}\nend sub\n`;
  const file = indexBrightScript("source/a.brs", line, line.length);
  expect(file.network_uses).toEqual([{ line: 2, object: "roUrlTransfer" }]);
});

it.each(["plain", "😀"])(
  "uses the XML owner's component line after a %s comment",
  async (prefix) => {
    const report = await parse(
      await rokuPackageFixture({
        "components/HomeScene.xml": null,
        "components/BaseScene.xml":
          '<?xml version="1.0"?>\n<!-- ' +
          prefix +
          ' <component name="Old"> -->\n\n<component name="BaseScene" extends="Scene" />\n',
      }),
    );
    expect(report.components).toMatchObject([{ name: "BaseScene", line: 4 }]);
  },
);

it("keeps component Main functions without declaring them application entry points", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "components/Local.brs": "sub Main()\nend sub\n",
    }),
  );
  expect(
    report.source_files.find(({ path }) => path === "components/Local.brs")
      ?.functions,
  ).toMatchObject([{ name: "Main" }]);
  expect(report.entry_points.map(({ path }) => path)).toEqual([
    "source/main.brs",
  ]);
});

it("counts malformed manifest warnings in the report budget", async () => {
  const bytes = await rokuPackageFixture({
    manifest: "bad line\n".repeat(100),
  });
  await expect(parse(bytes, { max_report_bytes: 4096 })).rejects.toMatchObject({
    failure: {
      kind: "limit",
      limit: { name: "max_report_bytes", maximum: 4096 },
    },
  });
  const report = await parse(bytes, { max_report_bytes: 64 * 1024 });
  expect(
    report.limitations.filter((line) => line.startsWith("Manifest line ")),
  ).toHaveLength(100);
});

it("counts derived component facts and admits the exact complete JSON size", async () => {
  const bytes = await rokuPackageFixture({
    "components/BaseScene.xml":
      '<component name="BaseScene" extends="HomeScene"/>',
    "components/Duplicate.xml":
      '<component name="HomeScene" extends="BaseScene"/>',
  });
  const report = await parse(bytes);
  expect(report.duplicate_component_names).toEqual(["HomeScene"]);
  expect(report.extends_cycles).toHaveLength(1);
  const size = Buffer.byteLength(JSON.stringify(report));
  expect(await parse(bytes, { max_report_bytes: size })).toEqual(report);
  await expect(
    parse(bytes, { max_report_bytes: size - 1 }),
  ).rejects.toMatchObject({
    failure: { kind: "limit", limit: { name: "max_report_bytes" } },
  });
});

it.each([false, true])(
  "admits the final size of acyclic components with reversed order %s",
  async (reversed) => {
    const members: [string, string][] = [
      ["manifest", "title=Minimal\n"],
      ["components/Child.xml", '<component name="Child" extends="Base"/>'],
      ["components/Base.xml", '<component name="Base" extends="Scene"/>'],
    ];
    if (reversed) members.reverse();
    const writer = new ZipWriter(new Uint8ArrayWriter());
    for (const [path, text] of members) await addText(writer, path, text);
    const bytes = await writer.close();
    const report = await parse(bytes);
    expect(
      report.components.find((item) => item.name === "Child")
        ?.extends_component,
    ).toBe(true);
    expect(
      report.components.find((item) => item.name === "Base")?.extends_component,
    ).toBe(false);
    const size = Buffer.byteLength(JSON.stringify(report));
    expect(await parse(bytes, { max_report_bytes: size })).toEqual(report);
    await expect(
      parse(bytes, { max_report_bytes: size - 1 }),
    ).rejects.toMatchObject({
      failure: { kind: "limit", limit: { name: "max_report_bytes" } },
    });
  },
);

it("stops indexing declarations when the report cannot retain the next row", () => {
  class CountingBudget extends RokuReportBudget {
    rows = 0;
    override append<T>(values: T[], value: T): void {
      super.append(values, value);
      this.rows++;
    }
  }
  const budget = new CountingBudget(1024);
  const text = "sub F()\nend sub\n".repeat(1000);
  expect(() =>
    indexBrightScript("source/many.brs", text, text.length, budget),
  ).toThrow(/report budget/u);
  expect(budget.rows).toBeGreaterThan(0);
  expect(budget.rows).toBeLessThan(20);
});

it("keeps irrelevant parentheses out of the retained report", () => {
  const text = [
    "sub A()",
    "(".repeat(1000) + "1" + ")".repeat(1000),
    "end sub",
  ].join("\n");
  const file = indexBrightScript("source/a.brs", text, text.length);
  expect(
    indexBrightScript(
      "source/a.brs",
      text,
      text.length,
      new RokuReportBudget(256),
    ),
  ).toEqual(file);
  expect(file.observe_field).toEqual([]);
  expect(file.network_uses).toEqual([]);
});

it("uses the XML owner's line positions for CRLF comments", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "components/HomeScene.xml": null,
      "components/BaseScene.xml": [
        '<?xml version="1.0"?>',
        "<!-- emoji: 🦊 -->",
        "",
        '<component name="BaseScene" extends="Scene" />',
      ].join("\r\n"),
    }),
  );
  expect(report.components).toMatchObject([{ name: "BaseScene", line: 4 }]);
});

import { optionalZip64Archive } from "../../tests/fixtures/optionalZip64.js";

it.each([75, 76, 77])(
  "reads optional ZIP64 tails at first-record length %s",
  async (firstRecordBytes) => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await addText(writer, "manifest", "title=ZIP64 Channel\n");
    await addText(writer, "source/main.brs", "sub Main()\nend sub\n");
    const bytes = await writer.close();
    for (const extensionBytes of [0, 6]) {
      const wrapped = optionalZip64Archive(bytes, {
        firstRecordBytes,
        extensionBytes,
        comment: Buffer.from("channel"),
      });
      const report = await parse(wrapped.bytes);
      expect(report.identity?.title).toBe("ZIP64 Channel");
      expect(report.unparsed_members).toEqual([]);
    }
  },
);

it("preserves unsupported XML separately from malformed XML", async () => {
  const report = await parse(
    await rokuPackageFixture({
      "components/Unsupported.xml":
        '<!DOCTYPE component><component name="Unsupported"/>',
      "components/Broken.xml": "<component",
    }),
  );
  expect(report.unparsed_members).toContainEqual({
    path: "components/Unsupported.xml",
    kind: "scenegraph_xml",
    reason: "unsupported_xml",
    detail: "XML document types are unsupported",
  });
  expect(report.unparsed_members).toContainEqual({
    path: "components/Broken.xml",
    kind: "scenegraph_xml",
    reason: "malformed_xml",
  });
  expect(report.limitations).toContain(
    ROKU_LIMITATIONS.unsupportedXml(
      "components/Unsupported.xml",
      "XML document types are unsupported",
    ),
  );
  expect(report.limitations).not.toContain(
    ROKU_LIMITATIONS.malformedXml("components/Unsupported.xml"),
  );
});

it("names the inherited setting when entry or report admission stops a real package", async () => {
  const root = await createTestTempDirectory("rea-roku-settings-");
  const path = join(root, "channel.zip");
  await writeFile(
    path,
    await rokuPackageFixture({
      manifest: "title=" + "Channel".repeat(300) + "\n",
      "source/main.brs": "sub Main()\nend sub\n",
    }),
  );
  const service = new RokuPackageService(new RokuPackageProvider());
  try {
    for (const [overrides, setting, parameter, effectiveValue] of [
      [
        { "artifact.member_count": 1 },
        "artifact.member_count",
        "max_entries",
        1,
      ],
      [
        { "producer.output_bytes": 1024 },
        "producer.output_bytes",
        "max_report_bytes",
        1024,
      ],
    ] as const) {
      const result = await runWithAnalysisOperationSnapshot(
        { revision: 1, overrides },
        () => service.inspect({ path }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(projectAnalysisError(result.error)).toMatchObject({
          remediation: { action: expect.stringContaining(setting) },
          details: {
            limit: {
              setting,
              parameter,
              source: "runtime",
              effective_value: effectiveValue,
            },
          },
        });
    }
    const explicit = await runWithAnalysisOperationSnapshot(
      {
        revision: 1,
        overrides: {
          "artifact.member_count": 1,
          "producer.output_bytes": 1024,
        },
      },
      () =>
        service.inspect({
          path,
          max_entries: 4096,
          max_report_bytes: 67108864,
        }),
    );
    expect(explicit.ok).toBe(true);
  } finally {
    await service.close();
  }
});

it.each([
  [
    "completed",
    "sub Helper()\nend sub\n",
    [{ name: "Helper", end_line: 2, calls: [] }],
  ],
  [
    "unterminated",
    "sub Helper()\n",
    [{ name: "Helper", end_line: null, calls: [] }],
  ],
  [
    "replaced unfinished",
    "sub First()\nsub Second()\nend sub\n",
    [
      { name: "First", end_line: null, calls: [] },
      { name: "Second", end_line: 3, calls: [] },
    ],
  ],
  [
    "multiple calls",
    "sub First()\n  Work()\nend sub\nsub Second()\n  Other()\nend sub\n",
    [
      { name: "First", end_line: 3, calls: ["Work"] },
      { name: "Second", end_line: 6, calls: ["Other"] },
    ],
  ],
  [
    "multi-digit end",
    "sub Helper()\n" + "\n".repeat(9) + "end sub\n",
    [{ name: "Helper", end_line: 11, calls: [] }],
  ],
] as const)(
  "admits the exact finalized function report size (%s)",
  async (_name, text, functions) => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await addText(writer, "manifest", "title=Minimal\n");
    await addText(writer, "source/helper.brs", text);
    const bytes = await writer.close();
    const report = await parse(bytes);
    expect(report.entry_points).toEqual([]);
    expect(report.source_files[0]?.functions).toMatchObject(functions);
    const size = Buffer.byteLength(JSON.stringify(report));
    expect(await parse(bytes, { max_report_bytes: size })).toEqual(report);
    await expect(
      parse(bytes, { max_report_bytes: size - 1 }),
    ).rejects.toMatchObject({
      failure: { kind: "limit", limit: { name: "max_report_bytes" } },
    });
  },
);

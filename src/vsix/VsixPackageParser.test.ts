import { expectZipPackageShortfall } from "../../tests/support/expectZipPackageShortfall.js";
import { expectZipEnumerationEntryLimit } from "../../tests/support/expectZipEnumerationEntryLimit.js";
import { expectXmlElementDepthRefusal } from "../../tests/support/expectXmlElementDepthRefusal.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../domain/xmlDocument.js";
import { expect, it, vi } from "vitest";
import { sha256 as digestOf } from "../../tests/support/sha256.js";
import { fixtureArtifact } from "../../tests/fixtures/artifactEvidence.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { VsixPackageProvider } from "./VsixPackageProvider.js";
import { ZipReader } from "@zip.js/zip.js";

import {
  inspectVsixPackageInputSchema,
  MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
  MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES,
  MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES,
  MAX_INSPECT_VSIX_PACKAGE_MEMBER_BYTES,
  VSIX_COMMANDS_CAP,
  vsixPackageSchema,
  type VsixPackage,
} from "../domain/vsix/vsixPackage.js";
import {
  defaultPackageJson,
  defaultVsixManifest,
  vsixPackageFixture,
  vsixPackageMalformedManifestFixture,
  vsixPackageMalformedPackageJsonFixture,
  vsixPackageMissingManifestFixture,
  vsixPackageTraversalFixture,
} from "./VsixPackage.fixture.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import { VSIX_LIMITATIONS, parseVsixPackage } from "./VsixPackageParser.js";

const expansionBudget = vi.hoisted(() => ({
  override: undefined as number | undefined,
}));

vi.mock("../domain/artifactExpansionBudget.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../domain/artifactExpansionBudget.js")
    >();
  return {
    ...actual,
    artifactExpansionBudgetBytes: (archiveBytes: number): number =>
      expansionBudget.override ??
      actual.artifactExpansionBudgetBytes(archiveBytes),
  };
});

const defaults = inspectVsixPackageInputSchema.parse({
  path: "/artifacts/demo.hello-1.2.3.vsix",
});

const artifactOf = (bytes: Uint8Array) => fixtureArtifact(defaults.path, bytes);

const basePackageJsonFields = () => ({
  name: "hello",
  publisher: "demo",
  version: "1.2.3",
  engines: { vscode: "^1.74.0" },
});

const parseFixtureReport = async (bytes: Uint8Array) =>
  vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), defaults),
  );

const ELF = Uint8Array.from([
  0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
]);
const WASM = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const MZ = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const NESTED_ZIP = Uint8Array.from([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00,
]);
const SHELL = new TextEncoder().encode("#!/bin/sh\necho hi\n");

it("hashes bundled shared libraries without execute bits", async () => {
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: {
      "extension/bin/native.dll": MZ,
      "extension/lib/libnative.so": ELF,
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.interesting_members).toEqual(
    expect.arrayContaining([
      {
        path: "extension/bin/native.dll",
        kind: "executable",
        bytes: MZ.length,
        sha256: digestOf(MZ),
        classification: "observed",
      },
      {
        path: "extension/lib/libnative.so",
        kind: "executable",
        bytes: ELF.length,
        sha256: digestOf(ELF),
        classification: "observed",
      },
    ]),
  );
  expect(report.member_kind_counts.executable).toBe(2);
});

it("reads identity from both manifests, activation, contributes and hashed members", async () => {
  const bytes = await vsixPackageFixture({
    includeSignature: true,
    extraBinaryMembers: {
      "extension/native/addon.node": ELF,
      "extension/mod.wasm": WASM,
      "extension/bin/helper.exe": MZ,
      "extension/tools/run.sh": SHELL,
      "extension/vendor/payload.zip": NESTED_ZIP,
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.vsix_identity).toEqual({
    id: "demo.hello",
    version: "1.2.3",
    publisher: "demo",
    target_platform: "win32-x64",
    display_name: "Hello Demo",
    description: "A tiny fixture extension.",
  });
  expect(report.package_identity).toEqual({
    name: "hello",
    publisher: "demo",
    version: "1.2.3",
  });
  expect(report.identity_disagreements).toEqual([]);
  expect(report.engine).toEqual({
    vsixmanifest: "^1.74.0",
    package_json: "^1.74.0",
    disagreement: false,
  });
  expect(report.target_platform).toBe("win32-x64");
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/extension.js", present: true },
    browser: { path: "extension/out/web/extension.js", present: true },
  });
  expect(report.activation_events).toEqual([
    { event: "onCommand:demo.hello", eager: false },
    { event: "*", eager: true },
    { event: "onStartupFinished", eager: true },
  ]);
  expect(report.contributes.keys).toEqual(
    expect.arrayContaining([
      { name: "commands", count: 2 },
      { name: "configuration", count: 1 },
    ]),
  );
  expect(report.contributes.commands).toEqual([
    { command: "demo.hello", title: "Say Hello" },
    { command: "demo.world", title: "Say World" },
  ]);
  expect(report.extension_dependencies).toEqual({
    vsixmanifest: ["other.dep"],
    package_json: ["other.dep"],
    disagreement: false,
  });
  expect(report.extension_pack).toEqual({
    vsixmanifest: ["demo.pack-a"],
    package_json: ["demo.pack-a"],
    disagreement: false,
  });
  expect(report.extension_kind).toEqual(["workspace"]);
  expect(report.capabilities).toEqual({
    untrusted_workspaces: {
      supported: "true",
      description: "No workspace trust needed.",
    },
    virtual_workspaces: {
      supported: "limited",
      description: "Read-only on virtual FS.",
    },
  });
  expect(report.enabled_api_proposals).toEqual(["testObserver"]);
  expect(report.assets).toEqual([
    {
      type: "Microsoft.VisualStudio.Code.Manifest",
      path: "extension/package.json",
      present: true,
    },
    {
      type: "Microsoft.VisualStudio.Services.Content.Details",
      path: "extension/readme.md",
      present: true,
    },
  ]);
  expect(report.signatures).toEqual({ p7s: true, manifest: true });
  expect(report.interesting_members).toEqual(
    expect.arrayContaining([
      {
        path: "extension/native/addon.node",
        kind: "native_addon",
        bytes: ELF.length,
        sha256: digestOf(ELF),
        classification: "observed",
      },
      {
        path: "extension/mod.wasm",
        kind: "wasm",
        bytes: WASM.length,
        sha256: digestOf(WASM),
        classification: "observed",
      },
      {
        path: "extension/bin/helper.exe",
        kind: "executable",
        bytes: MZ.length,
        sha256: digestOf(MZ),
        classification: "observed",
      },
      {
        path: "extension/tools/run.sh",
        kind: "shell_script",
        bytes: SHELL.length,
        sha256: digestOf(SHELL),
        classification: "observed",
      },
      {
        path: "extension/vendor/payload.zip",
        kind: "nested_archive",
        bytes: NESTED_ZIP.length,
        sha256: digestOf(NESTED_ZIP),
        classification: "observed",
      },
    ]),
  );
  expect(report.member_kind_counts.javascript).toBeGreaterThan(0);
  expect(report.member_kind_counts.native_addon).toBe(1);
  expect(report.member_kind_counts.wasm).toBe(1);
  expect(report.coverage.status).toBe("complete");
  expect(report.limitations).toContain(VSIX_LIMITATIONS.noExecution);
  expect(report.limitations).toContain(VSIX_LIMITATIONS.signaturesUnverified);
  expect(report.limitations).not.toContain(VSIX_LIMITATIONS.noVsixmanifest);
});

it("reports unknown coverage for bytes appended after the EOCD", async () => {
  const packed = Buffer.from(await vsixPackageFixture());
  const bytes = Buffer.concat([packed, Buffer.alloc(64, 0xaa)]);
  const report = await parseFixtureReport(bytes);
  expect(report.coverage.status).toBe("unknown");
  expect(
    report.limitations.some((line) =>
      line.includes(
        `does not account for 64 byte(s) in 1 range(s) after the central directory records, first at offset ${String(packed.length)}`,
      ),
    ),
  ).toBe(true);
});

it("records identity, engine and dependency disagreements", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: defaultPackageJson
      .replace('"version": "1.2.3"', '"version": "9.9.9"')
      .replace('"vscode": "^1.74.0"', '"vscode": "^1.80.0"')
      .replace('["other.dep"]', '["other.dep", "extra.dep"]'),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.identity_disagreements).toEqual([
    { field: "version", vsixmanifest: "1.2.3", package_json: "9.9.9" },
  ]);
  expect(report.engine).toEqual({
    vsixmanifest: "^1.74.0",
    package_json: "^1.80.0",
    disagreement: true,
  });
  expect(report.extension_dependencies.disagreement).toBe(true);
});

it.each([
  "Run Demo",
  { message: "Run Demo", comment: ["Command Palette label"] },
])(
  "adds default localized command titles while preserving manifest keys (%j)",
  async (translation) => {
    const bytes = await vsixPackageFixture({
      packageJson: JSON.stringify({
        ...JSON.parse(defaultPackageJson),
        contributes: {
          commands: [
            { command: "demo.run", title: "%demo.run.title%" },
            { command: "demo.missing", title: "%missing%" },
            { command: "demo.literal", title: "Run 100%" },
            { command: "demo.label", title: "  Run Demo  " },
            { command: "demo.padded", title: " %demo.run.title% " },
            { command: "demo.blank", title: "\t" },
          ],
        },
      }),
      extraMembers: {
        "extension/package.nls.json": JSON.stringify({
          "demo.run.title": translation,
        }),
        "extension/package.nls.fr.json": JSON.stringify({
          "demo.run.title": "Lancer la démo",
        }),
      },
    });
    const report = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
    expect(report.contributes.commands).toEqual([
      {
        command: "demo.run",
        title: "%demo.run.title%",
        default_title: "Run Demo",
      },
      { command: "demo.missing", title: "%missing%" },
      { command: "demo.literal", title: "Run 100%" },
      { command: "demo.label", title: "  Run Demo  " },
      { command: "demo.padded", title: " %demo.run.title% " },
      { command: "demo.blank", title: null },
    ]);
  },
);

it("ignores a malformed catalog when the only title is a padded literal", async () => {
  const row = { command: "demo.run", title: " %demo.run.title% " };
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({ contributes: { commands: [row] } }),
    extraMembers: { "extension/package.nls.json": "{" },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.limitations).not.toContainEqual(
    expect.stringContaining("package.nls.json"),
  );
  expect(report.contributes.commands).toEqual([row]);
});

it.each([
  [
    "with comments",
    '{/* translators */ "demo.run.title":"Run // Demo"}',
    "Run // Demo",
  ],
  [
    "with trailing commas",
    '{"demo.run.title":{"message":"Run","comment":["Hint",],},}',
    "Run",
  ],
  [
    "with a syntax error after a title",
    '{"demo.run.title":"Run",,}',
    undefined,
  ],
])("handles a default catalog %s", async (_label, catalog, title) => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      contributes: {
        commands: [{ command: "demo.run", title: "%demo.run.title%" }],
      },
    }),
    extraMembers: { "extension/package.nls.json": catalog },
  });
  const result = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
  expect(result.contributes.commands).toEqual([
    {
      command: "demo.run",
      title: "%demo.run.title%",
      ...(title === undefined ? {} : { default_title: title }),
    },
  ]);
  if (title === undefined)
    expect(result.limitations).toContain(
      "Could not parse default command titles from extension/package.nls.json: invalid JSONC.",
    );
});

it("enforces the catalog value budget when a comment contains a quote", async () => {
  const values = "0,".repeat(MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES);
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      contributes: {
        commands: [{ command: "demo.run", title: "%demo.run.title%" }],
      },
    }),
    extraMembers: {
      "extension/package.nls.json": `{/* " */ "demo.run.title":"Run","padding":[${values}0]}`,
    },
  });
  const result = await parseVsixPackage(bytes, artifactOf(bytes), {
    ...defaults,
    max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
  });
  expect(result.contributes.commands).toEqual([
    { command: "demo.run", title: "%demo.run.title%" },
  ]);
  expect(result.limitations.join(" ")).toContain("manifest JSON allowance");
});

it.each([null, {}, { message: 42 }, { message: "   " }])(
  "preserves the raw title when a translation has no usable message (%j)",
  async (translation) => {
    const row = { command: "demo.run", title: "%demo.run.title%" };
    const bytes = await vsixPackageFixture({
      packageJson: JSON.stringify({ contributes: { commands: [row] } }),
      extraMembers: {
        "extension/package.nls.json": JSON.stringify({
          "demo.run.title": translation,
        }),
      },
    });
    const report = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
    expect(report.contributes.commands).toEqual([row]);
  },
);

it("bounds repeated localized titles and keeps rows if the sidecar is oversized", async () => {
  const title = "%demo.title%";
  const first = { command: "demo.first", title };
  const second = { command: "demo.second", title };
  const defaultTitle = "a".repeat(3000);
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({ contributes: { commands: [first, second] } }),
    extraMembers: {
      "extension/package.nls.json": JSON.stringify({
        "demo.title": defaultTitle,
      }),
    },
  });
  const inspect = (max_manifest_bytes: number) =>
    parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes,
    });
  const bounded = await inspect(4096);
  expect(bounded.contributes.commands).toEqual([
    { ...first, default_title: defaultTitle },
    second,
  ]);
  expect(bounded.limitations).toContainEqual(
    expect.stringContaining("delivered title text"),
  );
  const oversized = await inspect(2048);
  expect(oversized.contributes.commands).toEqual([first, second]);
  expect(oversized.limitations).toContainEqual(
    expect.stringContaining("Could not read default command titles"),
  );
});

it("caps contributed commands and keeps the omitted count", async () => {
  const commands = Array.from(
    { length: VSIX_COMMANDS_CAP + 3 },
    (_, index) => ({
      command: `demo.cmd${String(index)}`,
      title: `Command ${String(index)}`,
    }),
  );
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { commands },
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.contributes.commands).toHaveLength(VSIX_COMMANDS_CAP);
  expect(report.contributes.commands_total).toBe(VSIX_COMMANDS_CAP + 3);
  expect(report.contributes.commands_omitted).toBe(3);
});

it("counts a single contributed command object as one command", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { commands: { command: "demo.run", title: "Run" } },
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.contributes.commands).toEqual([
    { command: "demo.run", title: "Run" },
  ]);
  expect(report.contributes.commands_total).toBe(1);
  expect(report.contributes.commands_omitted).toBe(0);
  expect(report.contributes.keys).toEqual([{ name: "commands", count: 1 }]);
});

it("counts a single configuration or keybinding object as one entry", async () => {
  const configuration = {
    title: "Demo",
    order: 1,
    properties: { "demo.a": { type: "string" }, "demo.b": { type: "string" } },
  };
  const keybinding = {
    command: "demo.run",
    key: "ctrl+d",
    when: "editorFocus",
  };
  const single = await parseFixtureReport(
    await vsixPackageFixture({
      packageJson: JSON.stringify({
        ...basePackageJsonFields(),
        contributes: {
          configuration,
          keybindings: keybinding,
          menus: {
            "editor/title": [{ command: "demo.run" }],
            commandPalette: [],
          },
        },
      }),
    }),
  );
  expect(single.contributes.keys).toEqual([
    { name: "configuration", count: 1 },
    { name: "keybindings", count: 1 },
    { name: "menus", count: 2 },
  ]);
  const listed = await parseFixtureReport(
    await vsixPackageFixture({
      packageJson: JSON.stringify({
        ...basePackageJsonFields(),
        contributes: {
          configuration: [configuration, configuration],
          keybindings: [keybinding],
        },
      }),
    }),
  );
  expect(listed.contributes.keys).toEqual([
    { name: "configuration", count: 2 },
    { name: "keybindings", count: 1 },
  ]);
});

it("reports an empty contributes key as a limitation and keeps the report", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { "": [], commands: [] },
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.contributes.keys).toEqual([{ name: "commands", count: 0 }]);
  expect(report.limitations).toContain(VSIX_LIMITATIONS.emptyContributesKey);
});

it(
  "stops decoding members once the package-wide decode budget is spent",
  { tags: ["long-running"] },
  async () => {
    const member = new Uint8Array(MAX_INSPECT_VSIX_PACKAGE_MEMBER_BYTES);
    const extraBinaryMembers = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [
        `extension/dist/module-${String(index).padStart(2, "0")}.wasm`,
        member,
      ]),
    );
    const bytes = await vsixPackageFixture({
      extraBinaryMembers,
      compressBinaryMembers: true,
    });
    const report = vsixPackageSchema.parse(
      await parseVsixPackage(bytes, artifactOf(bytes), {
        ...defaults,
        max_member_bytes: MAX_INSPECT_VSIX_PACKAGE_MEMBER_BYTES,
      }),
    );
    const wasm = report.interesting_members.filter((entry) =>
      entry.path.endsWith(".wasm"),
    );
    expect(wasm).toHaveLength(17);
    expect(
      wasm.filter((entry) => entry.sha256 === null).length,
    ).toBeGreaterThan(0);
    expect(
      report.limitations.some((limitation) =>
        limitation.includes("total decode budget was spent"),
      ),
    ).toBe(true);
  },
);

it("charges members that inflate past an understated size to the package budget", async () => {
  const names = Array.from(
    { length: 6 },
    (_, index) => `extension/dist/module-${String(index)}.wasm`,
  );
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: Object.fromEntries(names.map((name) => [name, WASM])),
  });
  const chunk = new Uint8Array(4 * 1024);
  let decoded = 0;
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory && names.includes(entry.filename)) {
          entry.uncompressedSize = 1;
          entry.getData = (async (writer: {
            init?: (size?: number) => Promise<void>;
            writeUint8Array: (array: Uint8Array) => Promise<void>;
          }) => {
            await writer.init?.();
            for (let index = 0; index < 16; index++) {
              await writer.writeUint8Array(chunk);
              decoded += chunk.length;
            }
            throw new Error("decoder overran its declared size");
          }) as unknown as typeof entry.getData;
        }
        yield entry;
      }
      return true;
    });
  const maximum = 48 * 1024;
  expansionBudget.override = maximum;
  try {
    const report = vsixPackageSchema.parse(
      await parseVsixPackage(bytes, artifactOf(bytes), {
        ...defaults,
        max_member_bytes: 16 * 1024,
      }),
    );
    expect(decoded).toBe(maximum);
    expect(
      report.interesting_members
        .filter((entry) => entry.path.endsWith(".wasm"))
        .every((entry) => entry.sha256 === null),
    ).toBe(true);
    for (const name of names.slice(0, 3))
      expect(report.limitations).toContain(
        VSIX_LIMITATIONS.memberOversize(name, 16 * 1024),
      );
    for (const name of names.slice(3))
      expect(report.limitations).toContain(
        VSIX_LIMITATIONS.packageExpansionSpent(name, maximum),
      );
  } finally {
    expansionBudget.override = undefined;
    enumeration.mockRestore();
  }
});

it("skips zero-declared members once the package budget is spent", async () => {
  const names = Array.from(
    { length: 6 },
    (_, index) => `extension/dist/module-${String(index)}.wasm`,
  );
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: Object.fromEntries(names.map((name) => [name, WASM])),
  });
  const chunk = new Uint8Array(4 * 1024);
  let decoded = 0;
  const started: string[] = [];
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory && names.includes(entry.filename)) {
          const name = entry.filename;
          entry.uncompressedSize = 0;
          entry.getData = (async (writer: {
            init?: (size?: number) => Promise<void>;
            writeUint8Array: (array: Uint8Array) => Promise<void>;
          }) => {
            started.push(name);
            await writer.init?.();
            for (let index = 0; index < 16; index++) {
              await writer.writeUint8Array(chunk);
              decoded += chunk.length;
            }
            throw new Error("decoder overran its declared size");
          }) as unknown as typeof entry.getData;
        }
        yield entry;
      }
      return true;
    });
  const maximum = 48 * 1024;
  expansionBudget.override = maximum;
  try {
    const report = vsixPackageSchema.parse(
      await parseVsixPackage(bytes, artifactOf(bytes), {
        ...defaults,
        max_member_bytes: 16 * 1024,
      }),
    );
    expect(started).toEqual(names.slice(0, 3));
    expect(decoded).toBe(maximum);
    for (const name of names.slice(3))
      expect(report.limitations).toContain(
        VSIX_LIMITATIONS.packageExpansionSpent(name, maximum),
      );
  } finally {
    expansionBudget.override = undefined;
    enumeration.mockRestore();
  }
});

it("inventories a package with no vsixmanifest and leaves vsix identity unknown", async () => {
  const bytes = await vsixPackageMissingManifestFixture();
  const report = await parseFixtureReport(bytes);
  expect(report.vsix_identity).toBeNull();
  expect(report.vsixmanifest).toBeNull();
  expect(report.package_identity?.name).toBe("hello");
  expect(report.contents.some((entry) => entry.kind === "package_json")).toBe(
    true,
  );
  expect(report.limitations).toContain(VSIX_LIMITATIONS.noVsixmanifest);
  expect(report.extension_dependencies).toEqual({
    vsixmanifest: null,
    package_json: ["other.dep"],
    disagreement: false,
  });
  expect(report.extension_pack.vsixmanifest).toBeNull();
  expect(report.extension_pack.disagreement).toBe(false);
});

it.each([
  [
    "<DisplayName>Demo notes</DisplayName>",
    { display_name: "Demo notes", description: null },
  ],
  [
    "<Description>Release notes</Description>",
    { display_name: null, description: "Release notes" },
  ],
  [
    "<DisplayName> </DisplayName><x:Description>Catalog notes</x:Description>",
    null,
  ],
] as const)(
  "reports %s without a VSIX Identity element",
  async (field, text) => {
    const bytes = await vsixPackageFixture({
      vsixmanifest: `<PackageManifest xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:x="urn:catalog">
      <Metadata><x:Identity Id="catalog.record"/>${field}</Metadata>
    </PackageManifest>`,
    });
    const report = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
    expect(report.vsix_identity).toEqual(
      text === null
        ? null
        : {
            id: null,
            version: null,
            publisher: null,
            target_platform: null,
            ...text,
          },
    );
    expect(report.identity_disagreements).toEqual([]);
  },
);

it("keeps custom XML elements separate from VSIX metadata and assets", async () => {
  const bytes = await vsixPackageFixture({
    vsixmanifest: `<m:PackageManifest xmlns:m="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:x="urn:catalog">
      <x:Metadata/><m:Metadata>
        <x:Identity Id="catalog.record"/><m:Identity Id="demo.hello" Version="1.2.3" Publisher="demo"/>
        <x:DisplayName>Catalog name</x:DisplayName><m:DisplayName>Hello Demo</m:DisplayName>
        <x:Description>Catalog description</x:Description>
        <x:Properties/><m:Properties>
          <x:Property Id="Microsoft.VisualStudio.Code.Engine" Value="catalog"/>
          <m:Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.74.0"/>
        </m:Properties>
      </m:Metadata>
      <x:Assets/><m:Assets><x:Asset Path="catalog.txt"/><m:Asset Path="extension/package.json"/></m:Assets>
    </m:PackageManifest>`,
  });
  const report = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
  expect(report.vsix_identity).toMatchObject({
    id: "demo.hello",
    display_name: "Hello Demo",
    description: null,
  });
  expect(report.identity_disagreements).toEqual([]);
  expect(report.engine.vsixmanifest).toBe("^1.74.0");
  expect(report.assets).toEqual([
    { type: null, path: "extension/package.json", present: true },
  ]);
});

it("inventories a package whose vsixmanifest is not well-formed XML", async () => {
  const bytes = await vsixPackageMalformedManifestFixture();
  const report = await parseFixtureReport(bytes);
  expect(report.vsix_identity).toBeNull();
  expect(report.vsixmanifest?.path).toBe("extension.vsixmanifest");
  expect(report.package_identity?.name).toBe("hello");
  expect(report.limitations).toContain(VSIX_LIMITATIONS.malformedVsixmanifest);
  expect(report.extension_dependencies.vsixmanifest).toBeNull();
  expect(report.extension_dependencies.disagreement).toBe(false);
  expect(report.extension_pack.vsixmanifest).toBeNull();
  expect(report.extension_pack.disagreement).toBe(false);
});

it("inventories a package whose package.json is not well-formed JSON", async () => {
  const bytes = await vsixPackageMalformedPackageJsonFixture();
  const report = await parseFixtureReport(bytes);
  expect(report.package_identity).toBeNull();
  expect(report.package_json?.path).toBe("extension/package.json");
  expect(report.vsix_identity?.id).toBe("demo.hello");
  expect(report.limitations).toContain(VSIX_LIMITATIONS.malformedPackageJson);
  expect(report.extension_dependencies.package_json).toBeNull();
  expect(report.extension_dependencies.disagreement).toBe(false);
  expect(report.extension_pack.package_json).toBeNull();
  expect(report.extension_pack.disagreement).toBe(false);
});

it("counts selected manifest bytes even when text decoding fails", async () => {
  const bytes = await vsixPackageFixture({
    includeManifest: false,
    packageJson: null,
    extraBinaryMembers: {
      "extension.vsixmanifest": Uint8Array.of(0xff),
      "extension/package.json": Uint8Array.of(0xff, 0x41),
    },
  });
  expect(
    await parseVsixPackage(bytes, artifactOf(bytes), defaults),
  ).toMatchObject({
    vsixmanifest: { path: "extension.vsixmanifest", bytes: 1 },
    package_json: { path: "extension/package.json", bytes: 2 },
    coverage: { examined_manifest_bytes: 3 },
  });
});

it("records a path-traversal member without extracting it", async () => {
  const bytes = await vsixPackageTraversalFixture();
  const report = await parseFixtureReport(bytes);
  expect(
    report.contents.find((entry) => entry.name === "../outside.js"),
  ).toMatchObject({
    path: "../outside.js",
    traverses: true,
    kind: "javascript",
  });
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.traverses("../outside.js"),
  );
});

it("does not decode duplicate vsixmanifest members as identity", async () => {
  const bytes = await vsixPackageFixture({
    extraMembers: { "./extension.vsixmanifest": defaultVsixManifest },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.vsix_identity).toBeNull();
  expect(report.vsixmanifest).toBeNull();
  expect(report.duplicate_paths).toContain("extension.vsixmanifest");
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.duplicatePath("extension.vsixmanifest"),
  );
  expect(report.limitations).toContain(VSIX_LIMITATIONS.noVsixmanifest);
});

it("rejects a vsixmanifest document type without decoding identity", async () => {
  const bytes = await vsixPackageFixture({
    vsixmanifest: `<?xml version="1.0"?><!DOCTYPE PackageManifest><PackageManifest Version="2.0.0"><Metadata><Identity Id="demo.hello" Version="1.2.3" Publisher="demo" /></Metadata></PackageManifest>`,
  });
  const report = await parseFixtureReport(bytes);
  expect(report.vsix_identity).toBeNull();
  expect(report.limitations).toContain(
    "The selected extension.vsixmanifest declares a document type, which is unsupported.",
  );
});

it("refuses a non-ZIP file without claiming a package inventory", async () => {
  const bytes = Buffer.from("not a zip");
  const parsed = parseVsixPackage(bytes, artifactOf(bytes), defaults);
  await expect(parsed).rejects.toBeInstanceOf(ParseFailureError);
  await expect(parsed).rejects.toSatisfy(
    (error: ParseFailureError) =>
      Object.keys(error).sort().join(",") === "_tag,failure,name",
  );
  await expect(parsed).rejects.toMatchObject({
    failure: {
      kind: "unrecognized",
      format: "vsix-package",
      detail: "Selected file is not a ZIP archive (VS Code .vsix).",
    },
  });
});

it("distinguishes incomplete ZIP records from a missing directory at an entry boundary", async () => {
  await expectZipPackageShortfall("vsix-package", parseFixtureReport);
});

it.each(["P", "PK", "PK\x03", "PK\x05"])(
  "reports a VS Code extension cut inside %j as a truncated ZIP signature header",
  async (signature) => {
    const bytes = Buffer.from(signature, "latin1");
    const failure: unknown = await parseVsixPackage(
      bytes,
      artifactOf(bytes),
      defaults,
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      constructor: ParseFailureError,
      failure: {
        kind: "truncated",
        format: "vsix-package",
        detail: "VS Code extension ends inside its four-byte ZIP signature.",
        offset: 0,
        field: "header",
        extent: { availableBytes: bytes.length, requiredBytes: 4 },
      },
    });
  },
);

it("keeps a longer file beginning with a ZIP signature prefix unrecognized as a VSIX package", async () => {
  const bytes = Buffer.from("PK example");
  const failure: unknown = await parseVsixPackage(
    bytes,
    artifactOf(bytes),
    defaults,
  ).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    constructor: ParseFailureError,
    failure: { kind: "unrecognized", format: "vsix-package" },
  });
});

it.each([
  new Error("controlled opaque decoder failure"),
  { failure: "opaque" },
])(
  "preserves an unclassified ZIP failure without claiming malformed bytes: %j",
  async (cause) => {
    const bytes = await vsixPackageFixture();
    const enumeration = vi
      .spyOn(ZipReader.prototype, "getEntriesGenerator")
      .mockImplementation(async function* () {
        throw cause;
      });
    try {
      await expect(
        parseVsixPackage(bytes, artifactOf(bytes), defaults),
      ).rejects.toBe(cause);
    } finally {
      enumeration.mockRestore();
    }
  },
);

it("stops ZIP enumeration at the entry budget and reports the declared total", async () => {
  const bytes = await vsixPackageFixture({
    extraMembers: Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `extension/extra${String(index)}.txt`,
        "x",
      ]),
    ),
  });
  await expectZipEnumerationEntryLimit(bytes, (maximum) =>
    parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_entries: maximum,
    }),
  );
});

it("refuses a vsixmanifest larger than the metadata budget before reading it", async () => {
  const bytes = await vsixPackageFixture();
  await expect(
    parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes: 64,
    }),
  ).rejects.toMatchObject({
    constructor: ParseFailureError,
    failure: {
      kind: "limit",
      limit: { name: "max_manifest_bytes", maximum: 64 },
    },
  });
});

it("refuses a vsixmanifest with more XML nodes than its tree allowance", async () => {
  const bytes = await vsixPackageFixture({
    vsixmanifest: `<PackageManifest>${"<x/>".repeat(MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES)}</PackageManifest>`,
  });
  await expect(
    parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
    }),
  ).rejects.toMatchObject({
    constructor: ParseFailureError,
    failure: {
      kind: "limit",
      limit: {
        name: "xml_nodes",
        maximum: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES,
        required: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES + 1,
      },
    },
  });
});

const missingOutEntryPoint = () => ({ path: "extension/out", present: false });

const expectResolvedMain = (report: VsixPackage, path: string): void => {
  expect(report.entry_points.main).toEqual({ path, present: true });
};

const packageJsonWithMain = (main: string): string =>
  JSON.stringify({
    ...basePackageJsonFields(),
    main,
  });

const manyValuesPackageJson = (main: string): string =>
  `{"name":"hello","publisher":"demo","version":"1.2.3","engines":{"vscode":"^1.74.0"},"main":${JSON.stringify(main)},"padding":[${"0,".repeat(MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES)}0]}`;

it("refuses a package.json with more JSON values than its parse allowance", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: manyValuesPackageJson("./out/extension.js"),
  });
  await expect(
    parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
    }),
  ).rejects.toMatchObject({
    constructor: ParseFailureError,
    failure: {
      kind: "limit",
      limit: {
        name: "json_values",
        maximum: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES,
        required: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES + 1,
      },
    },
  });
});

it("reports the package.json value refusal as a fixed parser allowance", async () => {
  const root = await createTestTempDirectory("rea-vsix-json-values-");
  const path = join(root, "demo.hello-1.2.3.vsix");
  await writeFile(
    path,
    await vsixPackageFixture({
      packageJson: manyValuesPackageJson("./out/extension.js"),
    }),
  );
  const provider = new VsixPackageProvider();
  try {
    const result = await provider.inspect(
      inspectVsixPackageInputSchema.parse({
        path,
        max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      retryable: false,
      fixedAllowance: {
        kind: "parser",
        limit: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES,
        unit: "values",
      },
    });
    expect(JSON.stringify(projectAnalysisError(result.error))).not.toMatch(
      /more memory|Raise /,
    );
  } finally {
    await provider.close();
  }
});

it("reports a deep vsixmanifest as the XML element-depth ceiling", async () => {
  const root = await createTestTempDirectory("rea-vsix-depth-");
  const path = join(root, "demo.hello-1.2.3.vsix");
  const nested = XML_ELEMENT_DEPTH_LIMIT;
  await writeFile(
    path,
    await vsixPackageFixture({
      vsixmanifest: `<PackageManifest>${"<a>".repeat(nested)}x${"</a>".repeat(nested)}</PackageManifest>`,
    }),
  );
  const provider = new VsixPackageProvider();
  try {
    const result = await provider.inspect(
      inspectVsixPackageInputSchema.parse({ path }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expectXmlElementDepthRefusal(result.error);
  } finally {
    await provider.close();
  }
});

it("does not parse or use index files when the directory package.json exceeds the value allowance", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": manyValuesPackageJson("./start.js"),
      "extension/out/start.js": "exports.activate = () => {};",
      "extension/out/index.js": "exports.activate = () => {};",
    },
  });
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
    }),
  );
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.overgrownMainDirectoryPackageJson(
      "extension/out/package.json",
      MAX_INSPECT_VSIX_PACKAGE_MANIFEST_JSON_VALUES,
    ),
  );
});

it("reports the vsixmanifest node refusal as a fixed parser allowance", async () => {
  const root = await createTestTempDirectory("rea-vsix-xml-nodes-");
  const path = join(root, "demo.hello-1.2.3.vsix");
  await writeFile(
    path,
    await vsixPackageFixture({
      vsixmanifest: `<PackageManifest>${"<x/>".repeat(MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES)}</PackageManifest>`,
    }),
  );
  const provider = new VsixPackageProvider();
  try {
    const result = await provider.inspect(
      inspectVsixPackageInputSchema.parse({
        path,
        max_manifest_bytes: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      retryable: false,
      fixedAllowance: {
        kind: "parser",
        limit: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES,
        unit: "nodes",
      },
    });
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      remediation: {
        action: expect.stringContaining(
          `${String(MAX_INSPECT_VSIX_PACKAGE_MANIFEST_XML_NODES)}-node allowance`,
        ),
      },
    });
    expect(JSON.stringify(projected)).not.toMatch(/more memory|Raise /);
  } finally {
    await provider.close();
  }
});

it("lists an oversize interesting member without a digest", async () => {
  const oversized = new Uint8Array(2048);
  oversized.set(WASM);
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: { "extension/mod.wasm": oversized },
  });
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_member_bytes: 16,
    }),
  );
  expect(report.interesting_members).toContainEqual({
    path: "extension/mod.wasm",
    kind: "wasm",
    bytes: oversized.length,
    sha256: null,
    classification: "inferred",
  });
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.memberOversize("extension/mod.wasm", 16),
  );
});

it("keeps an oversize mode-executable member in the executable inventory", async () => {
  const helper = new Uint8Array(2048);
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: { "extension/bin/server": helper },
    binaryMemberModes: { "extension/bin/server": 0o100755 },
  });
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_member_bytes: 16,
    }),
  );
  expect(report.interesting_members).toContainEqual({
    path: "extension/bin/server",
    kind: "executable",
    bytes: helper.length,
    sha256: null,
    classification: "inferred",
  });
  expect(
    report.contents.find((member) => member.path === "extension/bin/server")
      ?.kind,
  ).toBe("executable");
  expect(report.member_kind_counts.executable).toBe(1);
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.memberOversize("extension/bin/server", 16),
  );
});

it("keeps a read mode-executable member with no known magic in the executable inventory", async () => {
  const helper = new Uint8Array(2048);
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: { "extension/bin/server": helper },
    binaryMemberModes: { "extension/bin/server": 0o100755 },
  });
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_member_bytes: 4096,
    }),
  );
  expect(report.interesting_members).toContainEqual({
    path: "extension/bin/server",
    kind: "executable",
    bytes: helper.length,
    sha256: digestOf(helper),
    classification: "inferred",
  });
  expect(
    report.contents.find((member) => member.path === "extension/bin/server")
      ?.kind,
  ).toBe("executable");
  expect(report.member_kind_counts.executable).toBe(1);
});

it("does not infer an executable from an unread symlink's mode", async () => {
  const target = new Uint8Array(2048);
  const bytes = await vsixPackageFixture({
    extraBinaryMembers: { "extension/bin/link": target },
    binaryMemberModes: { "extension/bin/link": 0o120777 },
  });
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_member_bytes: 16,
    }),
  );
  expect(
    report.interesting_members.some(
      (member) => member.path === "extension/bin/link",
    ),
  ).toBe(false);
  expect(
    report.contents.find((member) => member.path === "extension/bin/link")
      ?.kind,
  ).toBe("unknown");
  expect(report.member_kind_counts.executable).toBe(0);
});

it("reports cancellation during a member read with the caller's reason", async () => {
  const bytes = await vsixPackageFixture();
  const controller = new AbortController();
  const reason = { source: "caller-request", operation: "cancel" };
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      yield* original.call(this, options);
      controller.abort(reason);
      return true;
    });
  try {
    const failure: unknown = await parseVsixPackage(
      bytes,
      artifactOf(bytes),
      defaults,
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ArtifactReaderFailure);
    expect(failure).toMatchObject({ reason: "cancelled" });
    expect((failure as ArtifactReaderFailure).cancellation?.reason).toBe(
      reason,
    );
  } finally {
    enumeration.mockRestore();
  }
});

it("keeps a Zstandard dictionary refusal as an unsupported layout instead of a malformed package", async () => {
  const bytes = await vsixPackageFixture();
  const refusal = Object.assign(new Error("Dictionary mismatch"), {
    code: "ZSTD_error_dictionary_wrong",
  });
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (entry.filename === "extension.vsixmanifest" && !entry.directory) {
          entry.compressionMethod = 93;
          entry.getData = () => Promise.reject(refusal);
        }
        yield entry;
      }
      return true;
    });
  try {
    const failure: unknown = await parseVsixPackage(
      bytes,
      artifactOf(bytes),
      defaults,
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ParseFailureError);
    expect(failure).toMatchObject({ failure: { kind: "unsupported" } });
    expect((failure as Error).message).toContain("Zstandard dictionary");
    expect(((failure as Error).cause as ArtifactReaderFailure).cause).toBe(
      refusal,
    );
  } finally {
    enumeration.mockRestore();
  }
});

it("keeps a Zstandard decoder window refusal as a memory limit instead of a malformed package", async () => {
  const bytes = await vsixPackageFixture();
  const refusal = Object.assign(new Error("Frame requires too much memory"), {
    code: "ZSTD_error_frameParameter_windowTooLarge",
  });
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (entry.filename === "extension.vsixmanifest" && !entry.directory) {
          entry.compressionMethod = 93;
          entry.getData = () => Promise.reject(refusal);
        }
        yield entry;
      }
      return true;
    });
  try {
    const failure: unknown = await parseVsixPackage(
      bytes,
      artifactOf(bytes),
      defaults,
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ArtifactReaderFailure);
    expect(failure).toMatchObject({ reason: "limit", boundary: "memory" });
    expect((failure as ArtifactReaderFailure).cause).toBe(refusal);
  } finally {
    enumeration.mockRestore();
  }
});

it("retains command declarations when the optional titles need a larger Zstandard window", async () => {
  const command = { command: "demo.run", title: "%demo.title%" };
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...JSON.parse(defaultPackageJson),
      contributes: { commands: [command] },
    }),
    extraMembers: { "extension/package.nls.json": '{"demo.title":"Run Demo"}' },
  });
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (
          entry.filename === "extension/package.nls.json" &&
          !entry.directory
        ) {
          entry.compressionMethod = 93;
          entry.getData = () =>
            Promise.reject(
              Object.assign(new Error("Frame requires too much memory"), {
                code: "ZSTD_error_frameParameter_windowTooLarge",
              }),
            );
        }
        yield entry;
      }
      return true;
    });
  try {
    const result = await parseVsixPackage(bytes, artifactOf(bytes), defaults);
    expect(result.contributes.commands).toEqual([command]);
    expect(result.limitations).toContainEqual(
      expect.stringMatching(
        /package\.nls\.json: ZIP Zstandard member requires a decoder window/u,
      ),
    );
  } finally {
    enumeration.mockRestore();
  }
});

it("keeps activation events literal before classifying them as eager", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      activationEvents: ["* ", "onStartupFinished ", "*", "onStartupFinished"],
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.activation_events).toEqual([
    { event: "* ", eager: false },
    { event: "onStartupFinished ", eager: false },
    { event: "*", eager: true },
    { event: "onStartupFinished", eager: true },
  ]);
});

it("keeps contributed command identifiers literal next to their activation events", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      activationEvents: ["onCommand:demo.run "],
      contributes: {
        commands: [
          { command: "demo.run ", title: "Run" },
          { command: "", title: "Empty" },
        ],
      },
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.contributes.commands).toEqual([
    { command: "demo.run ", title: "Run" },
    { command: null, title: "Empty" },
  ]);
  expect(report.activation_events).toEqual([
    { event: "onCommand:demo.run ", eager: false },
  ]);
});

it("keeps declared API proposal names literal", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      enabledApiProposals: [
        "terminalDataWriteEvent ",
        "terminalDataWriteEvent",
        "a,b",
        "",
        "terminalDataWriteEvent",
      ],
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.enabled_api_proposals).toEqual([
    "terminalDataWriteEvent ",
    "terminalDataWriteEvent",
    "a,b",
  ]);
});

it("does not select a package.json whose path differs only in case", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: null,
    extraMembers: { "extension/Package.json": defaultPackageJson },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.package_json).toBeNull();
  expect(report.package_identity).toBeNull();
  expect(report.duplicate_paths).toEqual([]);
  expect(report.limitations).toContain(VSIX_LIMITATIONS.noPackageJson);
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.manifestCaseOnlyMatch(
      "extension/package.json",
      "extension/Package.json",
    ),
  );
});

it("selects the exact package.json beside a case-only variant", async () => {
  const bytes = await vsixPackageFixture({
    extraMembers: {
      "extension/Package.json": JSON.stringify({
        name: "impostor",
        publisher: "other",
        version: "9.9.9",
      }),
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.package_json?.path).toBe("extension/package.json");
  expect(report.package_identity?.name).toBe("hello");
  expect(report.enabled_api_proposals).toEqual(["testObserver"]);
  expect(report.duplicate_paths).toEqual([]);
  expect(report.limitations).not.toContain(
    VSIX_LIMITATIONS.duplicatePath("extension/package.json"),
  );
  expect(report.limitations).not.toContain(VSIX_LIMITATIONS.noPackageJson);
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.caseOnlyPaths([
      "extension/package.json",
      "extension/Package.json",
    ]),
  );
});

it("resolves dot segments in entry points under extension/", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/./lib/../extension.js",
      browser: "../outside/web.js",
    }),
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/extension.js");
  expect(report.entry_points.browser).toEqual({
    path: "extension/../outside/web.js",
    present: false,
  });
});

it("keeps an escaped entry point unresolved when a traversal member has its path", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "../outside.js",
      browser: "../outside",
    }),
    extraMembers: {
      "extension/../outside.js": "exports.x = 1;",
      "extension/../OUTSIDE": "exports.y = 1;",
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(
    report.contents.find((entry) => entry.name === "extension/../outside.js"),
  ).toMatchObject({ path: "extension/../outside.js", traverses: true });
  expect(report.entry_points.main).toEqual({
    path: "extension/../outside.js",
    present: false,
  });
  expect(report.entry_points.browser).toEqual({
    path: "extension/../outside",
    present: false,
  });
  expect(report.limitations).not.toContain(
    VSIX_LIMITATIONS.entryPointCaseOnlyMatch(
      "extension/../outside",
      "extension/../OUTSIDE",
    ),
  );
});

it("resolves an extension-less CommonJS main the way Node does", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/extension",
      browser: "./out/web/extension",
    }),
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/extension.js", present: true },
    browser: { path: "extension/out/web/extension.js", present: true },
  });
});

it("resolves a directory main through that directory's package.json", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": JSON.stringify({ main: "./start.js" }),
      "extension/out/start.js": "exports.activate = () => {};",
      "extension/out/index.js": "exports.activate = () => {};",
    },
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/start.js");
});

it("falls back to the directory index when its package.json main is missing", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": JSON.stringify({ main: "./gone.js" }),
      "extension/out/index.js": "exports.activate = () => {};",
    },
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/index.js");
});

it.each([
  ["/missing/start.js", "extension/out/index.js", true],
  ["/out/start.js", "extension/out/index.js", true],
])(
  "treats an absolute directory package.json main (%s) as outside the package",
  async (nestedMain, path, present) => {
    const bytes = await vsixPackageFixture({
      packageJson: packageJsonWithMain("./out"),
      extraMembers: {
        "extension/out/package.json": JSON.stringify({ main: nestedMain }),
        "extension/out/missing/start.js": "exports.activate = () => {};",
        "extension/out/out/start.js": "exports.activate = () => {};",
        "extension/out/index.js": "exports.activate = () => {};",
      },
    });
    const report = await parseFixtureReport(bytes);
    expect(report.entry_points.main).toEqual({ path, present });
  },
);

it.each([
  ["../../outside.js", "extension/out/index.js", true],
  ["../../extension/out/start.js", "extension/out/index.js", true],
])(
  "keeps a directory package.json main (%s) inside the extension root",
  async (nestedMain, path, present) => {
    const bytes = await vsixPackageFixture({
      packageJson: packageJsonWithMain("./out"),
      extraMembers: {
        "extension/out/package.json": JSON.stringify({ main: nestedMain }),
        "outside.js": "exports.activate = () => {};",
        "extension/out/start.js": "exports.activate = () => {};",
        "extension/out/index.js": "exports.activate = () => {};",
      },
    });
    const report = await parseFixtureReport(bytes);
    expect(report.entry_points.main).toEqual({ path, present });
  },
);

it("keeps a directory package.json main targeting the extension root from matching archive-root files", async () => {
  const withIndex = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": JSON.stringify({ main: ".." }),
      "extension.js": "exports.activate = () => {};",
      "extension/index.js": "exports.activate = () => {};",
    },
  });
  const withIndexReport = await parseFixtureReport(withIndex);
  expectResolvedMain(withIndexReport, "extension/index.js");

  const withoutIndex = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": JSON.stringify({ main: ".." }),
      "extension.js": "exports.activate = () => {};",
    },
  });
  const withoutIndexReport = await parseFixtureReport(withoutIndex);
  expect(withoutIndexReport.entry_points.main).toEqual(missingOutEntryPoint());
});

it("reports an absolute directory package.json main absent without an index", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/package.json": JSON.stringify({
        main: "/missing/start.js",
      }),
      "extension/out/missing/start.js": "exports.activate = () => {};",
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
});

it.each(["{not json", "[]", "null"])(
  "reports a malformed directory package.json instead of using its index (%s)",
  async (manifest) => {
    const bytes = await vsixPackageFixture({
      packageJson: packageJsonWithMain("./out"),
      extraMembers: {
        "extension/out/package.json": manifest,
        "extension/out/index.js": "exports.activate = () => {};",
      },
    });
    const report = await parseFixtureReport(bytes);
    expect(report.entry_points.main).toEqual(missingOutEntryPoint());
    expect(report.limitations).toContain(
      VSIX_LIMITATIONS.malformedMainDirectoryPackageJson(
        "extension/out/package.json",
      ),
    );
  },
);

const utf16Manifest = (text: string, bigEndian: boolean): Uint8Array => {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]);
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    const high = unit >> 8;
    const low = unit & 0xff;
    bytes[2 + index * 2] = bigEndian ? high : low;
    bytes[3 + index * 2] = bigEndian ? low : high;
  }
  return bytes;
};

it.each([
  ["UTF-16LE", utf16Manifest('{"main":"./start.js"}', false)],
  ["UTF-16BE", utf16Manifest('{"main":"./start.js"}', true)],
  [
    "invalid UTF-8",
    Uint8Array.from([
      ...new TextEncoder().encode('{"main":"./start.js","x":"'),
      0xff,
      ...new TextEncoder().encode('"}'),
    ]),
  ],
])(
  "reports a %s directory package.json malformed as Node does",
  async (_encoding, manifest) => {
    const bytes = await vsixPackageFixture({
      packageJson: packageJsonWithMain("./out"),
      extraMembers: {
        "extension/out/start.js": "exports.activate = () => {};",
        "extension/out/index.js": "exports.activate = () => {};",
      },
      extraBinaryMembers: { "extension/out/package.json": manifest },
    });
    const report = await parseFixtureReport(bytes);
    expect(report.entry_points.main).toEqual(missingOutEntryPoint());
    expect(report.limitations).toContain(
      VSIX_LIMITATIONS.malformedMainDirectoryPackageJson(
        "extension/out/package.json",
      ),
    );
  },
);

it("reads a UTF-8 BOM directory package.json main as Node does", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    extraMembers: {
      "extension/out/start.js": "exports.activate = () => {};",
    },
    extraBinaryMembers: {
      "extension/out/package.json": Uint8Array.from([
        0xef,
        0xbb,
        0xbf,
        ...new TextEncoder().encode('{"main":"./start.js"}'),
      ]),
    },
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/start.js");
});

it("does not use index files when the directory package.json is duplicated", async () => {
  const packageJson = packageJsonWithMain("./out");
  const directoryManifest = JSON.stringify({ main: "./start.js" });
  const bytes = await vsixPackageFixture({
    packageJson,
    extraMembers: {
      "extension/out/package.json": directoryManifest,
      "./extension/out/package.json": directoryManifest,
      "extension/out/start.js": "exports.activate = () => {};",
      "extension/out/index.js": "exports.activate = () => {};",
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.unreadMainDirectoryPackageJson(
      "extension/out/package.json",
    ),
  );
});

it("does not use index files when the directory package.json exceeds the manifest budget", async () => {
  const packageJson = packageJsonWithMain("./out");
  const directoryManifest = JSON.stringify({
    main: "./start.js",
    padding: "x".repeat(packageJson.length + defaultVsixManifest.length),
  });
  const bytes = await vsixPackageFixture({
    packageJson,
    extraMembers: {
      "extension/out/package.json": directoryManifest,
      "extension/out/start.js": "exports.activate = () => {};",
      "extension/out/index.js": "exports.activate = () => {};",
      "extension/out/Index.json": "{}",
    },
  });
  const maxManifestBytes = directoryManifest.length - 1;
  const report = vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      max_manifest_bytes: maxManifestBytes,
    }),
  );
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.oversizedMainDirectoryPackageJson(
      "extension/out/package.json",
      maxManifestBytes,
    ),
  );
  expect(
    report.limitations.filter((line) => line.startsWith("Entry point ")),
  ).toEqual([]);
});

const vsixWithMainFiles = (
  packageJson: string,
  extraMembers: Readonly<Record<string, string>>,
) => vsixPackageFixture({ includeMain: false, packageJson, extraMembers });

it("treats a trailing-slash main as directory-only and skips a sibling file", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out/"), {
    "extension/out.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
});

it("resolves a trailing-slash main to the directory index over a sibling file", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out/"), {
    "extension/out.js": "exports.activate = () => {};",
    "extension/out/index.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/index.js");
});

it("resolves a trailing-slash main through the directory package.json", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out/"), {
    "extension/out.js": "exports.activate = () => {};",
    "extension/out/package.json": JSON.stringify({ main: "./start.js" }),
    "extension/out/start.js": "exports.activate = () => {};",
    "extension/out/index.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/start.js");
});

it("looks up a main with trailing whitespace by its literal name", async () => {
  const bytes = await vsixWithMainFiles(
    packageJsonWithMain("./out/start.js "),
    {
      "extension/out/start.js": "exports.activate = () => {};",
      "extension/out/start.js ": "exports.activate = () => {};",
    },
  );
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/start.js ");
});

it("does not trim whitespace from a directory package.json main", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out/"), {
    "extension/out/package.json": JSON.stringify({ main: " start.js" }),
    "extension/out/start.js": "exports.activate = () => {};",
    "extension/out/index.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/index.js");
});

it("keeps a main whose trailing separator is followed by whitespace a file path", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out/ "), {
    "extension/out/ .js": "exports.activate = () => {};",
    "extension/out/index.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expectResolvedMain(report, "extension/out/ .js");
});

it.each(["./out/.", "./out/sub/.."])(
  "keeps directory-only intent for main %s",
  async (main) => {
    const bytes = await vsixWithMainFiles(packageJsonWithMain(main), {
      "extension/out.js": "exports.activate = () => {};",
      "extension/out/index.js": "exports.activate = () => {};",
    });
    const report = await parseFixtureReport(bytes);
    expectResolvedMain(report, "extension/out/index.js");
  },
);

it.each([".", "./", "./out/.."])(
  "resolves main %s at the package root to its index file",
  async (main) => {
    const bytes = await vsixWithMainFiles(packageJsonWithMain(main), {
      "extension/index.js": "exports.activate = () => {};",
    });
    const report = await parseFixtureReport(bytes);
    expectResolvedMain(report, "extension/index.js");
  },
);

it("matches entry points by exact member case, reporting a case-only match", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/Extension.js",
      browser: "./out/Web",
    }),
    extraMembers: { "extension/out/web.js": "exports.activate = () => {};" },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/Extension.js", present: false },
    browser: { path: "extension/out/Web", present: false },
  });
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointCaseOnlyMatch(
      "extension/out/Extension.js",
      "extension/out/extension.js",
    ),
  );
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointCaseOnlyMatch(
      "extension/out/Web",
      "extension/out/web.js",
    ),
  );
});

it("reports a case-only match for a directory's declared main before its index", async () => {
  const files = {
    "extension/out/package.json": JSON.stringify({ main: "./Start" }),
    "extension/out/start.js": "exports.activate = () => {};",
    "extension/out/Index.js": "exports.activate = () => {};",
  };
  const entry = packageJsonWithMain("./out/");
  const missing = await parseFixtureReport(
    await vsixWithMainFiles(entry, files),
  );
  expect(missing.entry_points.main).toEqual(missingOutEntryPoint());
  expect(
    missing.limitations.filter((line) => line.startsWith("Entry point ")),
  ).toEqual([
    VSIX_LIMITATIONS.entryPointCaseOnlyMatch(
      "extension/out/Start",
      "extension/out/start.js",
    ),
  ]);
  const fallback = await parseFixtureReport(
    await vsixWithMainFiles(entry, {
      ...files,
      "extension/out/index.js": "exports.activate = () => {};",
    }),
  );
  expectResolvedMain(fallback, "extension/out/index.js");
  expect(
    fallback.limitations.filter((line) => line.startsWith("Entry point ")),
  ).toEqual([]);
});

it("does not blame case when a malformed directory package.json stops main", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: packageJsonWithMain("./out"),
    includeMain: false,
    extraMembers: {
      "extension/out/package.json": "[",
      "extension/out/index.js": "exports.activate = () => {};",
      "extension/out/Index.json": "{}",
    },
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.malformedMainDirectoryPackageJson(
      "extension/out/package.json",
    ),
  );
  expect(
    report.limitations.filter((line) => line.startsWith("Entry point ")),
  ).toEqual([]);
});

it("marks a missing main entry as absent without treating it as a format error", async () => {
  const bytes = await vsixPackageFixture({ includeMain: false });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual({
    path: "extension/out/extension.js",
    present: false,
  });
  expect(report.entry_points.browser?.present).toBe(true);
});

it("keeps backslashes literal in package.json entry points instead of matching slash-separated members", async () => {
  const bytes = await vsixWithMainFiles(
    JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out\\start.js",
      browser: "./out\\web\\extension.js",
    }),
    {
      "extension/out/start.js": "exports.activate = () => {};",
    },
  );
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points).toEqual({
    main: { path: "extension/out\\start.js", present: false },
    browser: { path: "extension/out\\web\\extension.js", present: false },
  });
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointBackslash("extension/out\\start.js"),
  );
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointBackslash("extension/out\\web\\extension.js"),
  );
});

it("does not treat a trailing backslash in main as a POSIX directory marker", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out\\"), {
    "extension/out.js": "exports.activate = () => {};",
    "extension/out/index.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual({
    path: "extension/out\\",
    present: false,
  });
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointBackslash("extension/out\\"),
  );
});

it("keeps backslashes literal in a directory main's nested package.json", async () => {
  const bytes = await vsixWithMainFiles(packageJsonWithMain("./out"), {
    "extension/out/package.json": JSON.stringify({
      main: "./sub\\start.js",
    }),
    "extension/out/sub/start.js": "exports.activate = () => {};",
  });
  const report = await parseFixtureReport(bytes);
  expect(report.entry_points.main).toEqual(missingOutEntryPoint());
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.entryPointBackslash("extension/out/sub\\start.js"),
  );
});

it("still resolves slash-separated and extensionless entry points, including backslash-named ZIP members", async () => {
  const slashAndExtensionless = await vsixWithMainFiles(
    JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/start",
      browser: "./out/web/extension.js",
    }),
    {
      "extension\\out\\start.js": "exports.activate = () => {};",
    },
  );
  const report = await parseFixtureReport(slashAndExtensionless);
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/start.js", present: true },
    browser: { path: "extension/out/web/extension.js", present: true },
  });

  const nestedSlash = await vsixWithMainFiles(packageJsonWithMain("./out"), {
    "extension/out/package.json": JSON.stringify({ main: "./sub/start" }),
    "extension/out/sub/start.js": "exports.activate = () => {};",
  });
  const nestedReport = await parseFixtureReport(nestedSlash);
  expectResolvedMain(nestedReport, "extension/out/sub/start.js");
});

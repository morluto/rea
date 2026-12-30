import { expectZipPackageShortfall } from "../../tests/support/expectZipPackageShortfall.js";
import {
  CPU,
  fatImage,
  machoImage,
} from "../artifacts/apple/MachoImage.fixture.js";
import { javaClassFile } from "../../tests/fixtures/javaClassFile.js";
import { expectZipEnumerationEntryLimit } from "../../tests/support/expectZipEnumerationEntryLimit.js";
import { expectXmlElementDepthRefusal } from "../../tests/support/expectXmlElementDepthRefusal.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../domain/xmlDocument.js";
import { expect, it, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { sha256 as digestOf } from "../../tests/support/sha256.js";
import { fixtureArtifact } from "../../tests/fixtures/artifactMetadata.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { VsixPackageProvider } from "./VsixPackageProvider.js";
import { ZipReader, type Entry } from "@zip.js/zip.js";

import {
  inspectVsixPackageInputSchema,
  MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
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

const parseReport = async (
  bytes: Uint8Array,
  overrides: Partial<typeof defaults> = {},
) =>
  vsixPackageSchema.parse(
    await parseVsixPackage(bytes, artifactOf(bytes), {
      ...defaults,
      ...overrides,
    }),
  );

const inspect = async (
  contents: Parameters<typeof vsixPackageFixture>[0] = {},
  overrides?: Partial<typeof defaults>,
) => parseReport(await vsixPackageFixture(contents), overrides);

type ZipEntry = Entry & { compressionMethod: number };

const patchZipEntries = (
  patch: (entry: ZipEntry) => void,
  afterLast: () => void = () => undefined,
): void => {
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        patch(entry);
        yield entry;
      }
      afterLast();
      return true;
    });
  onTestFinished(() => {
    enumeration.mockRestore();
  });
};

const rejectZstandardMember = (
  name: string,
  code: string,
): Error & { readonly code: string } => {
  const refusal = Object.assign(new Error(code), { code });
  patchZipEntries((entry) => {
    if (entry.filename !== name || entry.directory) return;
    entry.compressionMethod = 93;
    entry.getData = () => Promise.reject(refusal);
  });
  return refusal;
};

const limitExpansion = (maximum: number): void => {
  expansionBudget.override = maximum;
  onTestFinished(() => {
    expansionBudget.override = undefined;
  });
};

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
  const report = await inspect({
    extraBinaryMembers: {
      "extension/bin/native.dll": MZ,
      "extension/lib/libnative.so": ELF,
    },
  });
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

it("distinguishes JVM bytecode from universal Mach-O members", async () => {
  const slices = [CPU.arm64, CPU.x86_64].map((cpu) => ({
    cpu,
    bytes: machoImage({ cpu }),
  }));
  const report = await inspect({
    extraBinaryMembers: {
      "extension/Hello.class": javaClassFile(),
      "extension/universal.node": fatImage(slices),
      "extension/wide.node": fatImage(slices, true),
      "extension/swapped.node": fatImage(slices, true, true),
    },
    binaryMemberModes: { "extension/Hello.class": 0o100755 },
  });
  expect(
    Object.fromEntries(
      report.interesting_members.map((member) => [
        member.path,
        member.classification,
      ]),
    ),
  ).toEqual({
    "extension/Hello.class": "inferred",
    "extension/universal.node": "observed",
    "extension/wide.node": "observed",
    "extension/swapped.node": "observed",
  });
});

it("reads identity from both manifests, activation, contributes and hashed members", async () => {
  const report = await inspect({
    includeSignature: true,
    extraBinaryMembers: {
      "extension/native/addon.node": ELF,
      "extension/mod.wasm": WASM,
      "extension/bin/helper.exe": MZ,
      "extension/tools/run.sh": SHELL,
      "extension/vendor/payload.zip": NESTED_ZIP,
    },
  });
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
  const report = await parseReport(bytes);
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
  const report = await inspect({
    packageJson: defaultPackageJson
      .replace('"version": "1.2.3"', '"version": "9.9.9"')
      .replace('"vscode": "^1.74.0"', '"vscode": "^1.80.0"')
      .replace('["other.dep"]', '["other.dep", "extra.dep"]'),
  });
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
    const report = await inspect({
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
  const report = await inspect({
    packageJson: JSON.stringify({ contributes: { commands: [row] } }),
    extraMembers: { "extension/package.nls.json": "{" },
  });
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
  const result = await inspect({
    packageJson: JSON.stringify({
      contributes: {
        commands: [{ command: "demo.run", title: "%demo.run.title%" }],
      },
    }),
    extraMembers: { "extension/package.nls.json": catalog },
  });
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
  const values = "0,".repeat(16);
  const result = await inspect(
    {
      packageJson: JSON.stringify({
        contributes: {
          commands: [{ command: "demo.run", title: "%demo.run.title%" }],
        },
      }),
      extraMembers: {
        "extension/package.nls.json": `{/* " */ "demo.run.title":"Run","padding":[${values}0]}`,
      },
    },
    { max_json_values: 16 },
  );
  expect(result.contributes.commands).toEqual([
    { command: "demo.run", title: "%demo.run.title%" },
  ]);
  expect(result.limitations.join(" ")).toContain("max_json_values (16)");
});

it.each([null, {}, { message: 42 }, { message: "   " }])(
  "preserves the raw title when a translation has no usable message (%j)",
  async (translation) => {
    const row = { command: "demo.run", title: "%demo.run.title%" };
    const report = await inspect({
      packageJson: JSON.stringify({ contributes: { commands: [row] } }),
      extraMembers: {
        "extension/package.nls.json": JSON.stringify({
          "demo.run.title": translation,
        }),
      },
    });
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
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { commands },
    }),
  });
  expect(report.contributes.commands).toHaveLength(VSIX_COMMANDS_CAP);
  expect(report.contributes.commands_total).toBe(VSIX_COMMANDS_CAP + 3);
  expect(report.contributes.commands_omitted).toBe(3);
});

it("counts a single contributed command object as one command", async () => {
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { commands: { command: "demo.run", title: "Run" } },
    }),
  });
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
  const single = await parseReport(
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
  const listed = await parseReport(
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
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      contributes: { "": [], commands: [] },
    }),
  });
  expect(report.contributes.keys).toEqual([{ name: "commands", count: 0 }]);
  expect(report.limitations).toContain(VSIX_LIMITATIONS.emptyContributesKey);
});

const WASM_MODULES = Array.from(
  { length: 6 },
  (_, index) => `extension/dist/module-${String(index)}.wasm`,
);
const PACKAGE_BUDGET = 48 * 1024;
const MEMBER_BUDGET = 16 * 1024;

it("stops decoding members once the package-wide decode budget is spent", async () => {
  limitExpansion(PACKAGE_BUDGET);
  const report = await inspect(
    {
      extraBinaryMembers: Object.fromEntries(
        WASM_MODULES.map((name) => [name, new Uint8Array(MEMBER_BUDGET)]),
      ),
    },
    { max_member_bytes: MEMBER_BUDGET },
  );
  const read = report.interesting_members.filter(
    ({ path, sha256 }) => WASM_MODULES.includes(path) && sha256 !== null,
  );
  expect(read.map(({ path }) => path)).toEqual(WASM_MODULES.slice(0, 3));
  for (const name of WASM_MODULES.slice(3))
    expect(report.limitations).toContain(
      VSIX_LIMITATIONS.packageExpansionSpent(name, PACKAGE_BUDGET),
    );
});

it.each([1, 0])(
  "charges members that inflate past a declared size of %i to the package budget",
  async (declaredSize) => {
    const chunk = new Uint8Array(4 * 1024);
    const started: string[] = [];
    let decoded = 0;
    patchZipEntries((entry) => {
      if (entry.directory || !WASM_MODULES.includes(entry.filename)) return;
      entry.uncompressedSize = declaredSize;
      entry.getData = (async (writer: {
        init?: (size?: number) => Promise<void>;
        writeUint8Array: (array: Uint8Array) => Promise<void>;
      }) => {
        started.push(entry.filename);
        await writer.init?.();
        for (let index = 0; index < 16; index++) {
          await writer.writeUint8Array(chunk);
          decoded += chunk.length;
        }
        throw new Error("decoder overran its declared size");
      }) as unknown as typeof entry.getData;
    });
    limitExpansion(PACKAGE_BUDGET);
    const report = await inspect(
      {
        extraBinaryMembers: Object.fromEntries(
          WASM_MODULES.map((name) => [name, WASM]),
        ),
      },
      { max_member_bytes: MEMBER_BUDGET },
    );
    expect(started).toEqual(WASM_MODULES.slice(0, 3));
    expect(decoded).toBe(PACKAGE_BUDGET);
    expect(
      report.interesting_members.filter(({ sha256 }) => sha256 !== null),
    ).toEqual([]);
    for (const name of WASM_MODULES.slice(0, 3))
      expect(report.limitations).toContain(
        VSIX_LIMITATIONS.memberOversize(name, MEMBER_BUDGET),
      );
    for (const name of WASM_MODULES.slice(3))
      expect(report.limitations).toContain(
        VSIX_LIMITATIONS.packageExpansionSpent(name, PACKAGE_BUDGET),
      );
  },
);

it("inventories a package with no vsixmanifest and leaves vsix identity unknown", async () => {
  const bytes = await vsixPackageMissingManifestFixture();
  const report = await parseReport(bytes);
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
    const report = await inspect({
      vsixmanifest: `<PackageManifest xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:x="urn:catalog">
      <Metadata><x:Identity Id="catalog.record"/>${field}</Metadata>
    </PackageManifest>`,
    });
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
  const report = await inspect({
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

it("reports conflicting VSIX property values even when the first agrees with package.json", async () => {
  const report = await inspect({
    vsixmanifest: defaultVsixManifest.replace(
      "</Properties>",
      `<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0"/>
       <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.91.0"/>
       <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="extra.dep"/>
       <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="demo.pack-a"/>
       <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value=""/>
       </Properties>`,
    ),
  });
  expect(report.engine).toMatchObject({
    vsixmanifest: "^1.74.0",
    disagreement: false,
  });
  expect(report.extension_dependencies).toMatchObject({
    vsixmanifest: ["other.dep"],
    disagreement: false,
  });
  expect(
    report.limitations.filter((line) => line.includes("conflicting values")),
  ).toEqual([
    expect.stringContaining("Microsoft.VisualStudio.Code.Engine"),
    expect.stringContaining(
      "Microsoft.VisualStudio.Code.ExtensionDependencies",
    ),
  ]);
});

it("inventories a package whose vsixmanifest is not well-formed XML", async () => {
  const bytes = await vsixPackageMalformedManifestFixture();
  const report = await parseReport(bytes);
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
  const report = await parseReport(bytes);
  expect(report.package_identity).toBeNull();
  expect(report.package_json?.path).toBe("extension/package.json");
  expect(report.vsix_identity?.id).toBe("demo.hello");
  expect(report.limitations).toContain(VSIX_LIMITATIONS.malformedPackageJson);
  expect(report.extension_dependencies.package_json).toBeNull();
  expect(report.extension_dependencies.disagreement).toBe(false);
  expect(report.extension_pack.package_json).toBeNull();
  expect(report.extension_pack.disagreement).toBe(false);
});

it("flags the first repeated JSON key once when main points back to the extension root", async () => {
  const packageJson =
    '{"name":"📦","main":"./old.js","ma\\u0069n":".","name":"hello"}';
  const report = await inspect({
    packageJson,
    extraMembers: { "extension/index.js": "exports.activate = () => {};" },
  });
  expect(report.package_identity?.name).toBe("hello");
  expect(report.entry_points.main).toEqual({
    path: "extension/index.js",
    present: true,
  });
  expect(
    report.limitations.filter((line) => line.includes("repeated JSON key")),
  ).toEqual([
    `Member "extension/package.json" has a repeated JSON key at UTF-16 offset ${String(packageJson.indexOf('"ma\\u0069n"'))}. REA uses the last value of each repeated key.`,
  ]);
});

it("reports repeated JSON keys inside contributions and keeps the last commands", async () => {
  const packageJson =
    '{"contributes":{"commands":[{"command":"old"}],"commands":[{"command":"new"}]}}';
  const report = await inspect({ packageJson });
  expect(report.contributes.commands).toEqual([
    { command: "new", title: null },
  ]);
  expect(report.limitations).toContain(
    `Member "extension/package.json" has a repeated JSON key at UTF-16 offset ${String(packageJson.lastIndexOf('"commands"'))}. REA uses the last value of each repeated key.`,
  );
});

it("keeps equal JSON keys in separate command objects independent", async () => {
  const report = await inspect({
    packageJson:
      '{"contributes":{"commands":[{"command":"first"},{"command":"second"}]}}',
  });
  expect(report.contributes.commands_total).toBe(2);
  expect(report.limitations.join("\n")).not.toContain("repeated JSON key");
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
  const report = await parseReport(bytes);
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
  const report = await inspect({
    extraMembers: { "./extension.vsixmanifest": defaultVsixManifest },
  });
  expect(report.vsix_identity).toBeNull();
  expect(report.vsixmanifest).toBeNull();
  expect(report.duplicate_paths).toContain("extension.vsixmanifest");
  expect(report.limitations).toContain(
    VSIX_LIMITATIONS.duplicatePath("extension.vsixmanifest"),
  );
  expect(report.limitations).toContain(VSIX_LIMITATIONS.noVsixmanifest);
});

it("rejects a vsixmanifest document type without decoding identity", async () => {
  const report = await inspect({
    vsixmanifest: `<?xml version="1.0"?><!DOCTYPE PackageManifest><PackageManifest Version="2.0.0"><Metadata><Identity Id="demo.hello" Version="1.2.3" Publisher="demo" /></Metadata></PackageManifest>`,
  });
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
  await expectZipPackageShortfall("vsix-package", parseReport);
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

it("applies the metadata byte budget separately to each manifest", async () => {
  const maximum = 2048;
  const packageJson = JSON.stringify({
    ...basePackageJsonFields(),
    main: "./out",
    description: "p".repeat(1500),
  });
  const directoryManifest = JSON.stringify({
    main: "./start.js",
    padding: "q".repeat(1500),
  });
  const sizes = [defaultVsixManifest, packageJson, directoryManifest].map(
    (text) => Buffer.byteLength(text),
  );
  const total = sizes.reduce((sum, size) => sum + size, 0);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(maximum);
  expect(total).toBeGreaterThan(maximum);
  const report = await inspect(
    {
      packageJson,
      includeMain: false,
      extraMembers: {
        "extension/out/package.json": directoryManifest,
        "extension/out/start.js": "exports.activate = () => {};",
      },
    },
    { max_manifest_bytes: maximum },
  );
  expect(report.entry_points.main).toEqual({
    path: "extension/out/start.js",
    present: true,
  });
  expect(report.coverage.examined_manifest_bytes).toBe(total);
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
    vsixmanifest: `<PackageManifest>${"<x/>".repeat(defaults.max_xml_nodes)}</PackageManifest>`,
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
        maximum: defaults.max_xml_nodes,
        lowerBound: defaults.max_xml_nodes + 1,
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

const manyValuesPackageJson = (main: string, count: number): string =>
  `{"name":"hello","publisher":"demo","version":"1.2.3","engines":{"vscode":"^1.74.0"},"main":${JSON.stringify(main)},"padding":[${"0,".repeat(count)}0]}`;

it("refuses a package.json with more JSON values than its parse allowance", async () => {
  const bytes = await vsixPackageFixture({
    packageJson: manyValuesPackageJson(
      "./out/extension.js",
      defaults.max_json_values,
    ),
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
        maximum: defaults.max_json_values,
        lowerBound: defaults.max_json_values + 1,
      },
    },
  });
});

it("accepts bounded overrides without changing the default VSIX structure budgets", () => {
  for (const [parameter, maximum] of [
    ["max_xml_nodes", 1_572_864],
    ["max_json_values", 2_097_152],
  ] as const) {
    expect(defaults[parameter]).toBe(1_048_576);
    const works = (n: number) =>
      inspectVsixPackageInputSchema.safeParse({
        path: defaults.path,
        [parameter]: n,
      }).success;
    expect(works(0)).toBe(false);
    expect(works(1)).toBe(true);
    expect(works(maximum)).toBe(true);
    expect(works(maximum + 1)).toBe(false);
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
  const provider = closedAfterTest(new VsixPackageProvider());
  const result = await provider.inspect(
    inspectVsixPackageInputSchema.parse({ path }),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expectXmlElementDepthRefusal(result.error);
});

it("lists an oversize interesting member without a digest", async () => {
  const oversized = new Uint8Array(2048);
  oversized.set(WASM);
  const report = await inspect(
    {
      extraBinaryMembers: { "extension/mod.wasm": oversized },
    },
    { max_member_bytes: 16 },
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

it.each([
  ["an oversize", 16],
  ["a read", 4096],
])(
  "keeps %s mode-executable member with no known magic in the executable inventory",
  async (_name, limit) => {
    const helper = new Uint8Array(2048);
    const report = await inspect(
      {
        extraBinaryMembers: { "extension/bin/server": helper },
        binaryMemberModes: { "extension/bin/server": 0o100755 },
      },
      { max_member_bytes: limit },
    );
    expect(report.interesting_members).toContainEqual({
      path: "extension/bin/server",
      kind: "executable",
      bytes: helper.length,
      sha256: limit < helper.length ? null : digestOf(helper),
      classification: "inferred",
    });
    expect(
      report.contents.find((member) => member.path === "extension/bin/server")
        ?.kind,
    ).toBe("executable");
    expect(report.member_kind_counts.executable).toBe(1);
    expect(
      report.limitations.includes(
        VSIX_LIMITATIONS.memberOversize("extension/bin/server", limit),
      ),
    ).toBe(limit < helper.length);
  },
);

it("does not infer an executable from an unread symlink's mode", async () => {
  const target = new Uint8Array(2048);
  const report = await inspect(
    {
      extraBinaryMembers: { "extension/bin/link": target },
      binaryMemberModes: { "extension/bin/link": 0o120777 },
    },
    { max_member_bytes: 16 },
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
  patchZipEntries(
    () => undefined,
    () => controller.abort(reason),
  );
  const failure: unknown = await parseVsixPackage(
    bytes,
    artifactOf(bytes),
    defaults,
    controller.signal,
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  expect(failure).toMatchObject({ reason: "cancelled" });
  expect((failure as ArtifactReaderFailure).cancellation?.reason).toBe(reason);
});

it("keeps a Zstandard dictionary refusal as an unsupported layout instead of a malformed package", async () => {
  const refusal = rejectZstandardMember(
    "extension.vsixmanifest",
    "ZSTD_error_dictionary_wrong",
  );
  const failure: unknown = await inspect().catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({
    failure: { kind: "unsupported" },
    message: expect.stringContaining("Zstandard dictionary"),
  });
  expect(((failure as Error).cause as Error).cause).toBe(refusal);
});

it("keeps a Zstandard decoder window refusal as a memory limit instead of a malformed package", async () => {
  const refusal = rejectZstandardMember(
    "extension.vsixmanifest",
    "ZSTD_error_frameParameter_windowTooLarge",
  );
  const failure: unknown = await inspect().catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  expect(failure).toMatchObject({ reason: "limit", boundary: "memory" });
  expect((failure as Error).cause).toBe(refusal);
});

it("retains command declarations when the optional titles need a larger Zstandard window", async () => {
  const command = { command: "demo.run", title: "%demo.title%" };
  rejectZstandardMember(
    "extension/package.nls.json",
    "ZSTD_error_frameParameter_windowTooLarge",
  );
  const report = await inspect({
    packageJson: JSON.stringify({
      ...JSON.parse(defaultPackageJson),
      contributes: { commands: [command] },
    }),
    extraMembers: { "extension/package.nls.json": '{"demo.title":"Run Demo"}' },
  });
  expect(report.contributes.commands).toEqual([command]);
  expect(report.limitations).toContainEqual(
    expect.stringMatching(
      /package\.nls\.json: ZIP Zstandard member requires a decoder window/u,
    ),
  );
});

it("keeps activation events literal before classifying them as eager", async () => {
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      activationEvents: ["* ", "onStartupFinished ", "*", "onStartupFinished"],
    }),
  });
  expect(report.activation_events).toEqual([
    { event: "* ", eager: false },
    { event: "onStartupFinished ", eager: false },
    { event: "*", eager: true },
    { event: "onStartupFinished", eager: true },
  ]);
});

it("keeps contributed command identifiers literal next to their activation events", async () => {
  const report = await inspect({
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
  expect(report.contributes.commands).toEqual([
    { command: "demo.run ", title: "Run" },
    { command: null, title: "Empty" },
  ]);
  expect(report.activation_events).toEqual([
    { event: "onCommand:demo.run ", eager: false },
  ]);
});

it("keeps declared API proposal names literal", async () => {
  const report = await inspect({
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
  expect(report.enabled_api_proposals).toEqual([
    "terminalDataWriteEvent ",
    "terminalDataWriteEvent",
    "a,b",
  ]);
});

it("does not select a package.json whose path differs only in case", async () => {
  const report = await inspect({
    packageJson: null,
    extraMembers: { "extension/Package.json": defaultPackageJson },
  });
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
  const report = await inspect({
    extraMembers: {
      "extension/Package.json": JSON.stringify({
        name: "impostor",
        publisher: "other",
        version: "9.9.9",
      }),
    },
  });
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
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/./lib/../extension.js",
      browser: "../outside/web.js",
    }),
  });
  expectResolvedMain(report, "extension/out/extension.js");
  expect(report.entry_points.browser).toEqual({
    path: "extension/../outside/web.js",
    present: false,
  });
});

it("keeps an escaped entry point unresolved when a traversal member has its path", async () => {
  const report = await inspect({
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
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/extension",
      browser: "./out/web/extension",
    }),
  });
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/extension.js", present: true },
    browser: { path: "extension/out/web/extension.js", present: true },
  });
});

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

const SCRIPT = "exports.activate = () => {};";
const DIRECTORY_MANIFEST = "extension/out/package.json";
const mainOf = (main: string): string => JSON.stringify({ main });

interface MainCase {
  readonly name: string;
  readonly main?: string;
  readonly manifest?: string | Uint8Array;
  readonly scripts: readonly string[];
  readonly extra?: Readonly<Record<string, string>>;
  readonly overrides?: Partial<typeof defaults>;
  readonly resolved?: string;
  readonly absent?: string;
  readonly limitation?: string;
}

const mainCases: readonly MainCase[] = [
  {
    name: "the last main in a directory package with a repeated JSON key",
    manifest: '{"main":"./old.js","main":"./start.js"}',
    scripts: ["out/old.js", "out/start.js", "out/index.js"],
    resolved: "out/start.js",
    limitation: `Member "${DIRECTORY_MANIFEST}" has a repeated JSON key at UTF-16 offset 19. REA uses the last value of each repeated key.`,
  },
  {
    name: "a directory through its package.json",
    manifest: mainOf("./start.js"),
    scripts: ["out/start.js", "out/index.js"],
    resolved: "out/start.js",
  },
  {
    name: "a directory index when its package.json main is missing",
    manifest: mainOf("./gone.js"),
    scripts: ["out/index.js"],
    resolved: "out/index.js",
  },
  ...["/missing/start.js", "/out/start.js"].map((main) => ({
    name: `the index when a directory main is absolute (${main})`,
    manifest: mainOf(main),
    scripts: ["out/missing/start.js", "out/out/start.js", "out/index.js"],
    resolved: "out/index.js",
  })),
  ...["../../outside.js", "../../extension/out/start.js"].map((main) => ({
    name: `the index when a directory main leaves the extension (${main})`,
    manifest: mainOf(main),
    scripts: ["out/start.js", "out/index.js"],
    extra: { "outside.js": SCRIPT },
    resolved: "out/index.js",
  })),
  {
    name: "the extension index when a directory main is the extension root",
    manifest: mainOf(".."),
    scripts: ["index.js"],
    extra: { "extension.js": SCRIPT },
    resolved: "index.js",
  },
  {
    name: "nothing when only the archive root matches a directory main",
    manifest: mainOf(".."),
    scripts: [],
    extra: { "extension.js": SCRIPT },
  },
  {
    name: "nothing for an absolute directory main without an index",
    manifest: mainOf("/missing/start.js"),
    scripts: ["out/missing/start.js"],
  },
  ...[
    ["{not json", "text"],
    ["[]", "an array"],
    ["null", "null"],
    [utf16Manifest(mainOf("./start.js"), false), "UTF-16LE"],
    [utf16Manifest(mainOf("./start.js"), true), "UTF-16BE"],
    [
      Uint8Array.from([
        ...new TextEncoder().encode('{"main":"./start.js","x":"'),
        0xff,
        ...new TextEncoder().encode('"}'),
      ]),
      "invalid UTF-8",
    ],
  ].map(([manifest, encoding]) => ({
    name: `nothing when the directory package.json is ${String(encoding)}`,
    manifest: manifest!,
    scripts: ["out/start.js", "out/index.js"],
    extra: { "extension/out/Index.json": "{}" },
    limitation:
      VSIX_LIMITATIONS.malformedMainDirectoryPackageJson(DIRECTORY_MANIFEST),
  })),
  {
    name: "a directory main behind a UTF-8 BOM",
    manifest: new TextEncoder().encode(`\u{feff}${mainOf("./start.js")}`),
    scripts: ["out/start.js"],
    resolved: "out/start.js",
  },
  {
    name: "nothing when the directory package.json is duplicated",
    manifest: mainOf("./start.js"),
    scripts: ["out/start.js", "out/index.js"],
    extra: { [`./${DIRECTORY_MANIFEST}`]: mainOf("./start.js") },
    limitation:
      VSIX_LIMITATIONS.unreadMainDirectoryPackageJson(DIRECTORY_MANIFEST),
  },
  {
    name: "nothing when the directory package.json exceeds the value allowance",
    manifest: manyValuesPackageJson("./start.js", 64),
    scripts: ["out/start.js", "out/index.js"],
    overrides: { max_json_values: 64 },
    limitation: VSIX_LIMITATIONS.overgrownMainDirectoryPackageJson(
      DIRECTORY_MANIFEST,
      64,
    ),
  },
  {
    name: "nothing for a trailing-slash main beside a file of that name",
    main: "./out/",
    scripts: ["out.js"],
  },
  ...["./out/", "./out/.", "./out/sub/.."].map((main) => ({
    name: `the directory index over a sibling file for ${main}`,
    main,
    scripts: ["out.js", "out/index.js"],
    resolved: "out/index.js",
  })),
  {
    name: "a trailing-slash main through the directory package.json",
    main: "./out/",
    manifest: mainOf("./start.js"),
    scripts: ["out.js", "out/start.js", "out/index.js"],
    resolved: "out/start.js",
  },
  {
    name: "a main with trailing whitespace by its literal name",
    main: "./out/start.js ",
    scripts: ["out/start.js", "out/start.js "],
    resolved: "out/start.js ",
  },
  {
    name: "the index when a directory main has leading whitespace",
    main: "./out/",
    manifest: mainOf(" start.js"),
    scripts: ["out/start.js", "out/index.js"],
    resolved: "out/index.js",
  },
  {
    name: "a file path when whitespace follows the trailing slash",
    main: "./out/ ",
    scripts: ["out/ .js", "out/index.js"],
    resolved: "out/ .js",
  },
  ...[".", "./", "./out/.."].map((main) => ({
    name: `the package root index for ${main}`,
    main,
    scripts: ["index.js"],
    resolved: "index.js",
  })),
  {
    name: "nothing for a trailing backslash",
    main: "./out\\",
    scripts: ["out.js", "out/index.js"],
    absent: "out\\",
    limitation: VSIX_LIMITATIONS.entryPointBackslash("extension/out\\"),
  },
  {
    name: "nothing for a backslash in a directory main",
    manifest: mainOf("./sub\\start.js"),
    scripts: ["out/sub/start.js"],
    limitation: VSIX_LIMITATIONS.entryPointBackslash(
      "extension/out/sub\\start.js",
    ),
  },
  {
    name: "an extensionless directory main",
    manifest: mainOf("./sub/start"),
    scripts: ["out/sub/start.js"],
    resolved: "out/sub/start.js",
  },
];

it.each(mainCases)(
  "resolves main to $name",
  async ({
    main = "./out",
    manifest,
    scripts,
    extra,
    overrides,
    resolved,
    absent = "out",
    limitation,
  }) => {
    const report = await inspect(
      {
        includeMain: false,
        packageJson: packageJsonWithMain(main),
        extraMembers: {
          ...Object.fromEntries(
            scripts.map((path) => [`extension/${path}`, SCRIPT]),
          ),
          ...extra,
        },
        ...(manifest === undefined
          ? {}
          : {
              extraBinaryMembers: {
                [DIRECTORY_MANIFEST]:
                  typeof manifest === "string"
                    ? new TextEncoder().encode(manifest)
                    : manifest,
              },
            }),
      },
      overrides,
    );
    expect(report.entry_points.main).toEqual({
      path: `extension/${resolved ?? absent}`,
      present: resolved !== undefined,
    });
    if (limitation !== undefined)
      expect(report.limitations).toContain(limitation);
    if (limitation?.startsWith("Entry point ") !== true)
      expect(
        report.limitations.filter((line) => line.startsWith("Entry point ")),
      ).toEqual([]);
  },
);

it.each([
  { browser: "web", members: ["web", "web.js"], selected: "web.js" },
  { browser: "web", members: ["web"], selected: null },
  { browser: "web/", members: ["web.js"], selected: null },
  { browser: "web/", members: ["web.js", "web/.js"], selected: "web/.js" },
  { browser: "web.mjs/", members: ["web.mjs"], selected: null },
  { browser: "web.mjs", members: ["web.mjs.js"], selected: null },
  { browser: "web.mjs", members: ["web.mjs"], selected: "web.mjs" },
])(
  "selects the exact web extension host entry point for $browser among $members",
  async ({ browser, members, selected }) => {
    const report = await inspect({
      packageJson: JSON.stringify({
        ...basePackageJsonFields(),
        browser: `./out/${browser}`,
      }),
      extraMembers: Object.fromEntries(
        members.map((member) => [`extension/out/${member}`, "/* fixture */"]),
      ),
    });
    expect(report.entry_points.browser).toEqual({
      path: `extension/out/${selected ?? browser}`,
      present: selected !== null,
    });
  },
);

it.each([
  { browser: ".", path: "extension", present: false },
  { browser: "./out/..", path: "extension", present: false },
  { browser: "./", path: "extension/.js", present: true },
])(
  "resolves browser $browser within the extension directory",
  async ({ browser, path, present }) => {
    const report = await inspect({
      packageJson: JSON.stringify({ ...basePackageJsonFields(), browser }),
      extraMembers: {
        "extension.js": "/* fixture */",
        "extension/.js": "/* fixture */",
      },
    });
    expect(report.entry_points.browser).toEqual({
      path,
      present,
    });
  },
);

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

it("matches entry points by exact member case, reporting a case-only match", async () => {
  const report = await inspect({
    packageJson: JSON.stringify({
      ...basePackageJsonFields(),
      main: "./out/Extension.js",
      browser: "./out/Web",
    }),
    extraMembers: { "extension/out/web.js": "exports.activate = () => {};" },
  });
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
  const missing = await parseReport(await vsixWithMainFiles(entry, files));
  expect(missing.entry_points.main).toEqual(missingOutEntryPoint());
  expect(
    missing.limitations.filter((line) => line.startsWith("Entry point ")),
  ).toEqual([
    VSIX_LIMITATIONS.entryPointCaseOnlyMatch(
      "extension/out/Start",
      "extension/out/start.js",
    ),
  ]);
  const fallback = await parseReport(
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

it("marks a missing main entry as absent without treating it as a format error", async () => {
  const report = await inspect({ includeMain: false });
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
  const report = await parseReport(bytes);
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
  const report = await parseReport(slashAndExtensionless);
  expect(report.entry_points).toEqual({
    main: { path: "extension/out/start.js", present: true },
    browser: { path: "extension/out/web/extension.js", present: true },
  });
});

it("requires a complete archive signature to confirm a nested member", async () => {
  const report = await inspect({
    extraBinaryMembers: {
      "extension/prefix.zip": Uint8Array.of(0x50, 0x4b, 0x03, 0x06),
      "extension/zip64.zip": Uint8Array.of(0x50, 0x4b, 0x06, 0x06),
      "extension/empty.zip": Uint8Array.of(0x50, 0x4b, 0x05, 0x06),
      "extension/split.zip": Uint8Array.of(0x50, 0x4b, 0x07, 0x08),
      "extension/prefix.7z": Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf),
      "extension/truncated.7z": Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf, 0x27),
      "extension/other.7z": Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1d),
      "extension/prefix.gz": Uint8Array.of(0x1f, 0x8b, 0, 0),
      "extension/valid.gz": Uint8Array.of(0x1f, 0x8b, 8, 0),
      "extension/full.7z": Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c),
    },
  });
  expect(
    Object.fromEntries(
      report.interesting_members.map(({ path, classification }) => [
        path,
        classification,
      ]),
    ),
  ).toEqual({
    "extension/prefix.zip": "inferred",
    "extension/zip64.zip": "observed",
    "extension/empty.zip": "observed",
    "extension/split.zip": "observed",
    "extension/prefix.7z": "inferred",
    "extension/truncated.7z": "inferred",
    "extension/other.7z": "inferred",
    "extension/prefix.gz": "inferred",
    "extension/valid.gz": "observed",
    "extension/full.7z": "observed",
  });
});

it("observes complete RAR signatures on nested archive members", async () => {
  const rar4 = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00);
  const rar5 = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00);
  const prefix = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07);
  const truncated = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01);
  const other = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x02);
  const report = await inspect({
    extraBinaryMembers: {
      "extension/vendor/payload.rar": rar4,
      "extension/vendor/nested.rar": rar5,
      "extension/vendor/prefix.rar": prefix,
      "extension/vendor/truncated.rar": truncated,
      "extension/vendor/other.rar": other,
    },
  });
  expect(
    Object.fromEntries(
      report.interesting_members.map(
        ({ path, kind, classification, sha256 }) => [
          path,
          { kind, classification, sha256 },
        ],
      ),
    ),
  ).toEqual({
    "extension/vendor/payload.rar": {
      kind: "nested_archive",
      classification: "observed",
      sha256: digestOf(rar4),
    },
    "extension/vendor/nested.rar": {
      kind: "nested_archive",
      classification: "observed",
      sha256: digestOf(rar5),
    },
    "extension/vendor/prefix.rar": {
      kind: "nested_archive",
      classification: "inferred",
      sha256: digestOf(prefix),
    },
    "extension/vendor/truncated.rar": {
      kind: "nested_archive",
      classification: "inferred",
      sha256: digestOf(truncated),
    },
    "extension/vendor/other.rar": {
      kind: "nested_archive",
      classification: "inferred",
      sha256: digestOf(other),
    },
  });
});

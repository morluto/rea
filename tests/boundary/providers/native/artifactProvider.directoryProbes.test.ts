import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPackageWithOptions } from "@electron/asar";
import { describe, expect, it } from "vitest";

import { evtxLog } from "../../../fixtures/evtxLog.js";
import { hermesBytecodeFixture } from "../../../fixtures/hermesBytecode.js";
import { debPackageFixture } from "../../../../src/deb/DebPackage.fixture.js";
import { windowsShortcutBytes } from "../../../fixtures/binaryDiagnostics/windowsShortcut.js";
import { javaClassFile } from "../../../fixtures/javaClassFile.js";
import { pythonPycEqualityGolden } from "../../../fixtures/python-pyc-equality/golden.js";
import { writeDatabaseFixture } from "../../../fixtures/sqlite/writeDatabase.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../../support/workspace/writeFixtureFiles.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const MACH_O_64 = Buffer.alloc(32);
MACH_O_64.writeUInt32LE(0xfeedfacf, 0);
MACH_O_64.writeUInt32LE(0x0100000c, 4);
MACH_O_64.writeUInt32LE(2, 12);
const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>
`;

const MACH_O_STATIC_READERS = [
  "inspect_macho",
  "inspect_signature",
  "inspect_binary_hardening",
  "audit_release_exposure",
];

const inspectDirectory = async (path: string) => {
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  expect(inspection.subject.root_format).toBe("directory");
  expect(
    inspection.unexplored_branches.map(({ next_probe }) => next_probe),
  ).toEqual(inspection.next_probes);
  return inspection;
};

const nextProbes = async (path: string) =>
  (await inspectDirectory(path)).next_probes;

const probeOperations = async (path: string): Promise<string[]> =>
  (await nextProbes(path)).map(({ operation }) => operation);

describe("directory inspection probes", () => {
  it.each([
    {
      name: "Hello.class",
      format: "jvm-class",
      operation: "inspect_jvm_members",
      write: (path: string) => writeFile(path, javaClassFile()),
    },
    {
      name: "notes.db",
      format: "sqlite",
      operation: "inspect_sqlite_database",
      write: (path: string) =>
        writeDatabaseFixture(
          path,
          "CREATE TABLE notes (id INTEGER PRIMARY KEY)",
        ),
    },
    {
      name: "events.evtx",
      format: "evtx",
      operation: "inspect_evtx_archive",
      write: (path: string) => writeFile(path, evtxLog(1)),
    },
    {
      name: "example.pyc",
      format: "python-pyc",
      operation: "inspect_python_pyc",
      write: (path: string) =>
        writeFile(
          path,
          Buffer.from(pythonPycEqualityGolden.pyc_base64, "base64"),
        ),
    },
  ])(
    "proposes $operation for the recognized directory member $name",
    async ({ name, format, operation, write }) => {
      const root = await createTestTempDirectory("rea-artifact-directory-");
      await write(join(root, name));

      const inspection = await inspectDirectory(root);
      expect(
        inspection.substeps[0]?.evidence.normalized_result.occurrences,
      ).toContainEqual(
        expect.objectContaining({
          logical_path: name,
          artifact_format: format,
        }),
      );
      expect(inspection.next_probes.map((probe) => probe.operation)).toEqual([
        operation,
      ]);
    },
  );

  it("suggests one static check for .wasm files without claiming a format", async () => {
    const root = await createTestTempDirectory("rea-artifact-wasm-");
    const module = Buffer.from("0061736d01000000", "hex");
    await writeFixtureFiles(root, {
      "bin/game.wasm": module,
      "lib/math.wasm": module,
      "main.js": "export const ok = true;",
    });

    const inspection = await inspectDirectory(root);
    expect(
      inspection.substeps[0]?.evidence.normalized_result.occurrences,
    ).toContainEqual(
      expect.objectContaining({
        logical_path: "bin/game.wasm",
        entry_kind: "file",
        artifact_format: "file",
      }),
    );
    expect(inspection.next_probes).toMatchObject([
      { operation: "analyze_javascript_application" },
      { operation: "inspect_wasm_artifact", authority: "artifact-bytes" },
    ]);
  });

  it("finds document readers past the first block and ignores misleading names", async () => {
    const root = await createTestTempDirectory("rea-artifact-documents-");
    const padding = " ".repeat(16 * 1024);
    await writeFixtureFiles(root, {
      "pom.xml": "<project><name>Other</name></project>",
      "openapi.json": '{"info":{"openapi":"3.0.0"}}',
    });
    expect(await probeOperations(root)).toEqual([]);
    await writeFixtureFiles(root, {
      "build.data": `<project><!--${padding}--><artifactId>demo</artifactId></project>`,
      "api.data": `{"paths":{},${padding}"openapi":"3.2.0"}`,
    });
    expect(await probeOperations(root)).toEqual([
      "inspect_maven_gradle_metadata",
      "inspect_api_contract",
    ]);
  });

  it("suggests inspection when the only WebAssembly candidate uses uppercase .WASM", async () => {
    const root = await createTestTempDirectory("rea-artifact-wasm-");
    await writeFile(
      join(root, "math.WASM"),
      Buffer.from("0061736d01000000", "hex"),
    );
    expect(await probeOperations(root)).toEqual(["inspect_wasm_artifact"]);
  });

  it("skips directories, lookalike extensions and files identified as another format", async () => {
    const root = await createTestTempDirectory("rea-artifact-wasm-");
    await writeFixtureFiles(root, {
      "empty.wasm/notes.txt": "notes",
      "renamed.wasm": javaClassFile(),
      "app.wasm.map": "{}",
      "app.wa\u017fm": "not a wasm extension",
    });
    expect(await probeOperations(root)).toEqual(["inspect_jvm_members"]);
  });

  it("proposes native and plist probes for an application bundle without JavaScript", async () => {
    const root = await createTestTempDirectory("rea-artifact-bundle-");
    const bundle = join(root, "Fixture.app");
    await writeFixtureFiles(bundle, {
      "Contents/MacOS/Fixture": MACH_O_64,
      "Contents/Info.plist": INFO_PLIST,
    });

    expect(await probeOperations(bundle)).toEqual([
      ...MACH_O_STATIC_READERS,
      "inspect_plist",
      "open_binary",
    ]);
  });

  it("keeps JavaScript analysis first for an Electron-style bundle", async () => {
    const root = await createTestTempDirectory("rea-artifact-electron-");
    const source = join(root, "source");
    const bundle = join(root, "Fixture.app");
    await writeFixtureFiles(source, { "main.js": "console.log('ok');\n" });
    await writeFixtureFiles(bundle, {
      "Contents/MacOS/Fixture": MACH_O_64,
      "Contents/Info.plist": INFO_PLIST,
    });
    await createPackageWithOptions(
      source,
      join(bundle, "Contents/Resources/app.asar"),
      {},
    );

    expect(await probeOperations(bundle)).toEqual([
      "analyze_javascript_application",
      ...MACH_O_STATIC_READERS,
      "inspect_plist",
      "open_binary",
    ]);
  });

  it("proposes JavaScript analysis for an application that ships only Hermes bytecode", async () => {
    const root = await createTestTempDirectory("rea-artifact-hermes-");
    const bundle = join(root, "Fixture.app");
    await writeFixtureFiles(bundle, {
      "Contents/MacOS/Fixture": MACH_O_64,
      "Contents/Info.plist": INFO_PLIST,
      "Contents/Resources/main.jsbundle": hermesBytecodeFixture(),
    });

    const probes = await nextProbes(bundle);
    expect(probes.map(({ operation }) => operation)).toEqual([
      "analyze_javascript_application",
      ...MACH_O_STATIC_READERS,
      "inspect_plist",
      "open_binary",
    ]);
    expect(probes[0]?.rationale).toContain("Hermes bytecode");
  });

  it.each(["cjs", "cts", "mjs", "mts", "js", "jsx", "ts", "tsx"])(
    "proposes JavaScript analysis for .%s sources the analyzer reads",
    async (extension) => {
      const root = await createTestTempDirectory("rea-artifact-typescript-");
      const bundle = join(root, "Fixture.app");
      await writeFixtureFiles(bundle, {
        "Contents/MacOS/Fixture": MACH_O_64,
        "Contents/Info.plist": INFO_PLIST,
        [`Contents/Resources/app/main.${extension}`]:
          "export const ok = true;\n",
      });

      expect(await probeOperations(bundle)).toEqual([
        "analyze_javascript_application",
        ...MACH_O_STATIC_READERS,
        "inspect_plist",
        "open_binary",
      ]);
    },
  );

  it("preserves plist inspection for a readable Info.plist symlink", async () => {
    const root = await createTestTempDirectory("rea-artifact-plist-link-");
    const bundle = join(root, "Fixture.app");
    await writeFixtureFiles(bundle, { "Contents/MacOS/Fixture": MACH_O_64 });
    await writeFile(join(root, "bundle-metadata"), INFO_PLIST);
    await symlink(
      join(root, "bundle-metadata"),
      join(bundle, "Contents/Info.plist"),
    );
    expect(await probeOperations(bundle)).toEqual([
      ...MACH_O_STATIC_READERS,
      "inspect_plist",
      "open_binary",
    ]);
  });

  it("proposes Windows shortcut inspection for a directory member", async () => {
    const root = await createTestTempDirectory("rea-artifact-shortcut-");
    const directory = join(root, "Fixture");
    await writeFixtureFiles(directory, {
      "launch.lnk": windowsShortcutBytes(),
    });

    expect(await probeOperations(directory)).toEqual([
      "inspect_windows_shortcut",
    ]);
  });

  it("does not propose JavaScript analysis for a symlink the analyzers never follow", async () => {
    const root = await createTestTempDirectory("rea-artifact-symlink-");
    const bundle = join(root, "Fixture.app");
    await writeFixtureFiles(bundle, {
      "Contents/MacOS/Fixture": MACH_O_64,
      "Contents/Info.plist": INFO_PLIST,
    });
    await writeFixtureFiles(root, {
      "outside.js": "console.log('outside');\n",
    });
    await mkdir(join(bundle, "Contents/Resources"));
    await symlink(
      join(root, "outside.js"),
      join(bundle, "Contents/Resources/main.js"),
    );

    expect(await probeOperations(bundle)).toEqual([
      ...MACH_O_STATIC_READERS,
      "inspect_plist",
      "open_binary",
    ]);
  });
  it("proposes Debian package inspection for a directory member", async () => {
    const root = await createTestTempDirectory("rea-artifact-deb-member-");
    const bundle = join(root, "bundle");
    await mkdir(bundle);
    await writeFile(join(bundle, "hello.deb"), debPackageFixture());

    expect((await nextProbes(bundle)).map(({ operation }) => operation)).toEqual([
      "inspect_deb_package",
    ]);
  });

});

import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPackageWithOptions } from "@electron/asar";
import { describe, expect, it } from "vitest";

import { hermesBytecodeFixture } from "../../../fixtures/hermesBytecode.js";
import { createSqliteDatabaseFixture } from "../../../fixtures/sqlite/database.js";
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

const nextProbes = async (path: string) => {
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
  return inspection.next_probes;
};

const probeOperations = async (path: string): Promise<string[]> =>
  (await nextProbes(path)).map(({ operation }) => operation);

describe("directory inspection probes", () => {
  it("proposes offline SQLite inspection only for recognized database members", async () => {
    const root = await createTestTempDirectory("rea-artifact-sqlite-");
    await writeFile(join(root, "notes.db"), "ordinary text\n");
    expect(await nextProbes(root)).toEqual([]);

    const fixture = createSqliteDatabaseFixture(root);
    fixture.close();

    expect(await nextProbes(root)).toEqual([
      expect.objectContaining({
        operation: "inspect_sqlite_database",
        authority: "artifact-bytes",
      }),
    ]);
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
});

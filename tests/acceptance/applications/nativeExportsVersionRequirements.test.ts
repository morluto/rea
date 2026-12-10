import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { elfExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { readNativeExports } from "../../support/cli/nativeExports.js";

cliTest(
  "retains export rows when their ELF version metadata is unavailable",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-version-coverage-");
    const path = join(root, "versioned.so");
    await writeFile(
      path,
      elfExportImage({
        symbols: [{ name: "a" }, { name: "b", version: 2 }],
        versionDefinitions: ["lib.so", "V1"],
        versionsOutsideFile: true,
      }),
    );
    const report = await readNativeExports(cli, path);
    expect(report.exports.map(({ name }) => name)).toEqual(["a", "b"]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      exports: 2,
      reason: expect.stringMatching(
        /1 export table issue.*reported rows or metadata/iu,
      ),
    });
    expect(report.issues).toMatchObject([{ code: "version_unresolved" }]);
  },
);

cliTest(
  "reports defined ELF symbols named by the version-requirement table",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-version-requirements-");
    const path = join(root, "copy-relocated-exports");
    const bytes = elfExportImage({
      symbols: [{ name: "stdout", type: 1, value: 0x28268n, version: 3 }],
      versionRequirements: [{ index: 3, name: "GLIBC_2.2.5" }],
    });
    await writeFile(path, bytes);

    const report = await readNativeExports(cli, path);
    expect(report).toMatchObject({
      format: "elf",
      coverage: { status: "complete", exports: 1 },
      issues: [],
      exports: [
        {
          name: "stdout",
          value: "0x28268",
          version: { index: 3, name: "GLIBC_2.2.5", hidden: false },
        },
      ],
    });
  },
);

cliTest(
  "preserves UTF-8 GNU version names and their exact bytes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-version-utf8-");
    const path = join(root, "versioned.so");
    await writeFile(
      path,
      elfExportImage({
        symbols: [{ name: "plain", version: 2 }],
        versionDefinitions: ["libfixture.so", "libcafÃ©.so"],
      }),
    );

    const report = await readNativeExports(cli, path);
    expect(report).toMatchObject({
      format: "elf",
      coverage: { status: "complete", exports: 1 },
      issues: [],
      exports: [
        {
          name: "plain",
          version: {
            index: 2,
            name: "libcafé.so",
            name_bytes_base64: "bGliY2Fmw6kuc28=",
            name_utf8_decodable: true,
            hidden: false,
          },
        },
      ],
    });
  },
);

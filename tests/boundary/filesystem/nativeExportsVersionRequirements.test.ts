import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { elfExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { readNativeExports } from "../../support/nativeExports.js";

it("retains export rows when their ELF version metadata is unavailable", async () => {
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
  const report = await readNativeExports(path);
  expect(report.exports.map(({ name }) => name)).toEqual(["a", "b"]);
  expect(report.coverage).toMatchObject({
    status: "partial",
    exports: 2,
    reason: expect.stringMatching(
      /1 export table issue.*reported rows or metadata/iu,
    ),
  });
  expect(report.issues).toMatchObject([{ code: "version_unresolved" }]);
});

it("preserves UTF-8 GNU version names and their exact bytes", async () => {
  const root = await createTestTempDirectory("rea-elf-version-utf8-");
  const path = join(root, "versioned.so");
  await writeFile(
    path,
    elfExportImage({
      symbols: [{ name: "plain", version: 2 }],
      versionDefinitions: ["libfixture.so", "libcafÃ©.so"],
    }),
  );

  const report = await readNativeExports(path);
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
});

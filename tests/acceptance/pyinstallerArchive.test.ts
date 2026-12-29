import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect } from "vitest";

import {
  PYTHON_39_MAGIC,
  cArchiveExecutable,
  pyzArchive,
} from "../../src/artifacts/pyinstaller/CArchive.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { expectCarrierProbes } from "../fixtures/nativeCarrierProbes.js";
import { cliTest } from "../support/cli/cliFixture.js";

const onefile = async (): Promise<string> => {
  const directory = await createTestTempDirectory("rea-pyinstaller-cli-");
  const path = join(directory, "hello");
  await writeFile(
    path,
    cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 314,
      pythonLibrary: "libpython3.14.dylib",
      members: [
        {
          name: "pyi-contents-directory _internal",
          typeCode: "o",
          payload: Buffer.alloc(0),
          compress: false,
        },
        {
          name: "../shared/app:assets/data.bin",
          typeCode: "d",
          payload: Buffer.alloc(0),
          compress: false,
        },
        {
          name: "hello",
          typeCode: "s",
          payload: Buffer.from("print('hi')"),
          compress: true,
        },
        {
          name: "healthy.txt",
          typeCode: "x",
          payload: Buffer.from("healthy sibling"),
          compress: false,
        },
        {
          name: "PYZ.pyz",
          typeCode: "z",
          payload: pyzArchive({
            magic: PYTHON_39_MAGIC,
            modules: [
              { name: "app", typeCode: 0, body: Buffer.from("app-body") },
              {
                name: Buffer.concat([
                  Buffer.from("node_"),
                  Buffer.from("edb3bf", "hex"),
                ]),
                typeCode: 3,
                body: Buffer.alloc(0),
              },
            ],
          }),
          compress: false,
        },
      ],
    }),
  );
  return path;
};

cliTest(
  "inventories CArchive declarations and extracts only verified files",
  async ({ cli: driver }) => {
    const path = await onefile();
    const result = await driver.run({
      arguments: ["inspect-artifact", path, "--json"],
      environment: process.env,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(JSON.parse(result.stdout)).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("pyinstaller");
    expectCarrierProbes(inspection.next_probes, "elf");
    const inventory = inspection.substeps[0]?.evidence.normalized_result;
    expect(inventory?.manifest.root_format).toBe("pyinstaller");
    const root = inventory?.occurrences.find(
      (occurrence) => occurrence.logical_path === ".",
    );
    expect(root?.format_metadata).toMatchObject({
      kind: "pyinstaller",
      python_version_raw: 314,
      python_major: 3,
      python_minor: 14,
      runtime_option_count: 1,
      external_dependency_count: 1,
    });
    expect(
      inventory?.occurrences.find(
        (item) =>
          item.entry_kind === "metadata" &&
          item.format_metadata?.kind === "pyinstaller-entry" &&
          item.format_metadata.type_code === "o",
      ),
    ).toMatchObject({
      artifact_id: null,
      source_path: "pyi-contents-directory _internal",
      format_metadata: {
        source_name: "pyi-contents-directory _internal",
        type_code: "o",
      },
    });
    expect(
      inventory?.occurrences.map((occurrence) => occurrence.logical_path),
    ).toEqual(expect.arrayContaining(["hello", "PYZ.pyz", "PYZ.pyz/app.pyc"]));
    expect(
      inventory?.occurrences.find(
        (row) =>
          row.format_metadata?.kind === "pyinstaller-entry" &&
          row.format_metadata.type_code === "d",
      ),
    ).toMatchObject({
      entry_kind: "metadata",
      artifact_id: null,
      format_metadata: {
        dependency_archive: "../shared/app",
        dependency_member: "assets/data.bin",
        dependency_status: "unresolved",
      },
    });
    expect(inventory?.coverage.status).toBe("complete");
    const pyz = inventory?.occurrences.find(
      ({ logical_path }) => logical_path === "PYZ.pyz",
    );
    expect(pyz?.format_metadata).toMatchObject({
      pyz_status: "decoded",
      pyz_python_magic: "610d0d0a",
      pyz_python_version: "3.9",
    });
    expect(
      inventory?.occurrences.find(
        ({ logical_path }) => logical_path === "PYZ.pyz/node_\udcff",
      ),
    ).toMatchObject({
      entry_kind: "metadata",
      artifact_id: null,
      source_path: "node_\udcff",
      format_metadata: { source_name: "node_\udcff", type_code: 3 },
    });

    const output = join(dirname(path), "extracted");
    const extraction = await driver.run({
      arguments: ["extract-artifact", path, "--output-root", output, "--json"],
    });
    expect(extraction.exitCode, extraction.stderr).toBe(0);
    const extracted = artifactExtractionResultSchema.parse(
      parseEvidence(extraction.json).normalized_result,
    );
    expect(extracted.output_root).toBe(output);
    expect(extracted.coverage).toEqual({
      scope: "container-entries",
      status: "complete",
    });
    expect(
      extracted.artifacts.find(
        ({ relative_path }) => relative_path === "PYZ.pyz/app.pyc",
      )?.limitations,
    ).toContainEqual(
      expect.stringMatching(
        /header.*reconstructed.*archive.*magic.*digest.*derived file/iu,
      ),
    );
    const expected = new Map([
      [
        "PYZ.pyz/app.pyc",
        Buffer.concat([
          Buffer.from("610d0d0a000000000000000000000000", "hex"),
          Buffer.from("app-body"),
        ]),
      ],
      ["healthy.txt", Buffer.from("healthy sibling")],
      ["hello", Buffer.from("print('hi')")],
    ]);
    expect(
      extracted.artifacts.map(({ relative_path }) => relative_path).sort(),
    ).toEqual([...expected.keys()]);
    for (const [name, bytes] of expected) {
      expect(
        extracted.artifacts.find(({ relative_path }) => relative_path === name),
      ).toMatchObject({
        bytes_written: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      expect((await readFile(join(output, name))).equals(bytes)).toBe(true);
    }
    expect((await readdir(output)).sort()).toEqual([
      "PYZ.pyz",
      "healthy.txt",
      "hello",
    ]);
    expect(await readdir(join(output, "PYZ.pyz"))).toEqual(["app.pyc"]);
  },
);

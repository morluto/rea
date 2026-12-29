import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { elf } from "../../src/domain/binaryTarget.fixture.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  buildQtTables,
  buildRcc,
  embedQtTables,
} from "../fixtures/qtResources.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { readArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { cliTest } from "../support/cli/cliFixture.js";

const files = [
  {
    path: "app/Main.qml",
    data: "Item {}\n",
    compression: "zstd" as const,
    modifiedMs: -1n,
  },
  { path: "app/qmldir", data: "module App\n" },
];

cliTest.for(["resource file", "program"] as const)(
  "lists and extracts the Qt resources of a %s",
  async (kind, { cli }) => {
    const root = await createTestTempDirectory("rea-qt-cli-");
    const source = join(root, "app");
    await writeFile(
      source,
      kind === "program"
        ? embedQtTables(elf(2, 1, 62), buildQtTables(files), {
            order: "tree-first",
            alignment: 32,
          })
        : buildRcc(files),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const graph = artifactInventoryResultSchema.parse(
      artifactInspectionResultSchema.parse(
        parseEvidence(inspected.json).normalized_result,
      ).substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe("qt-rcc");
    expect(
      graph.nodes.find(
        ({ artifact_id: id }) => id === graph.manifest.root_artifact_id,
      )?.format,
    ).toBe(kind === "program" ? "elf" : "qt-rcc");
    expect(
      graph.occurrences.map(({ logical_path: path }) => path).sort(),
    ).toEqual([".", "app/Main.qml", "app/qmldir"]);
    expect(
      graph.occurrences.find(
        ({ logical_path }) => logical_path === "app/Main.qml",
      )?.format_metadata,
    ).toMatchObject({ kind: "qt-rcc-entry", modified_ms: -1 });

    const extracted = readArtifactExtraction(
      await cli.run({
        arguments: [
          "extract-artifact",
          source,
          "--output-root",
          join(root, "out"),
          "--json",
        ],
      }),
    );
    for (const { path, data } of files)
      expect(await readFile(join(extracted.output_root, path), "utf8")).toBe(
        data,
      );
  },
);

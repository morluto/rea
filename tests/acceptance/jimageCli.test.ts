import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { buildJimage } from "../fixtures/jimage.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { readArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";

const image = () =>
  buildJimage(
    [
      { module: "app", path: "Main.class", data: "main class" },
      {
        module: "app",
        path: "Big.class",
        data: "class body ".repeat(20_000),
        decompressor: "zip",
      },
      {
        module: "app",
        path: "Staged.class",
        data: "intermediate bytes",
        decompressor: "zip",
        terminal: false,
      },
      {
        module: "java.base",
        path: "Shared.class",
        data: "shared",
        decompressor: "compact-cp",
      },
    ],
    { tree: true },
  );

cliTest(
  "inspects a Java runtime image, extracts what it can decode and refuses the rest",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jimage-cli-");
    const source = join(root, "modules");
    await writeFile(source, image());
    const { graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", source, "--json"] }),
    );
    expect(graph.manifest.root_format).toBe("jimage");
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations.join(" ")).toContain('"compact-cp" decompressor');
    const rows = new Map(
      graph.occurrences.map((row) => [row.logical_path, row]),
    );
    expect(rows.get("app/Main.class")?.hash_status).toBe("verified");
    expect(rows.get("app/Big.class")?.hash_status).toBe("verified");
    const unavailable = ["app/Staged.class", "java.base/Shared.class"];
    for (const path of unavailable)
      expect(rows.get(path)).toMatchObject({
        artifact_id: null,
        hash_status: "unavailable",
      });
    const extract = (output: string, paths: readonly string[]) =>
      cli.run({
        arguments: [
          "extract-artifact",
          source,
          "--output-root",
          output,
          ...paths.flatMap((path) => [
            "--occurrence-id",
            rows.get(path)!.occurrence_id,
          ]),
          "--json",
        ],
      });
    const { output_root: output } = readArtifactExtraction(
      await extract(join(root, "out"), ["app/Main.class", "app/Big.class"]),
    );
    expect(await readFile(join(output, "app/Main.class"), "utf8")).toBe(
      "main class",
    );
    expect(await readFile(join(output, "app/Big.class"), "utf8")).toBe(
      "class body ".repeat(20_000),
    );
    for (const path of unavailable) {
      const refused = await extract(join(root, "refused"), [path]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain(path);
      expect(await readdir(root)).not.toContain("refused");
    }
  },
);

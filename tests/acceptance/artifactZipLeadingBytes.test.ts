import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "selects ZIP for a script-prefixed Zip64 archive when inspecting and extracting",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-script-stub-");
    const archivePath = join(root, "installer.sh");
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      zip64: true,
      supportZip64SplitFile: false,
    });
    await writer.add("a.txt", new TextReader("hello world\n"));
    await writer.add("d/b.txt", new TextReader("x\n"));
    const original = Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0\n"),
      await writer.close(),
    ]);
    await writeFile(archivePath, original);
    const digest = createHash("sha256").update(original).digest("hex");
    const inspected = await cli.run({
      arguments: ["inspect-artifact", archivePath, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    expect(
      artifactInspectionResultSchema.parse(
        parseEvidence(inspected.json).normalized_result,
      ).subject,
    ).toMatchObject({ root_format: "zip", root_sha256: digest });
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        archivePath,
        "--output-root",
        join(root, "output"),
        "--json",
      ],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const extraction = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(extraction.manifest).toMatchObject({
      root_format: "zip",
      root_sha256: digest,
    });
    expect(
      await Promise.all(
        extraction.artifacts.map(async ({ relative_path }) => [
          relative_path,
          await readFile(join(extraction.output_root, relative_path), "utf8"),
        ]),
      ),
    ).toEqual([
      ["a.txt", "hello world\n"],
      ["d/b.txt", "x\n"],
    ]);
    expect((await readFile(archivePath)).equals(original)).toBe(true);
  },
);

import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  createTestTempDirectory,
  fixturePathExists,
} from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "reports case collisions or keeps the limitations on each extracted file",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-case-extraction-");
    await writeFile(join(root, "case-probe"), "");
    const insensitive = await fixturePathExists(join(root, "CASE-PROBE"));
    const archivePath = join(root, "case.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    for (let index = 0; index < 50; index += 1)
      for (const name of [
        `res/-A${String(index)}.xml`,
        `res/-a${String(index)}.xml`,
      ])
        await writer.add(name, new TextReader(name));
    await writeFile(archivePath, await writer.close());
    const output = join(root, "out");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        archivePath,
        "--output-root",
        output,
        "--json",
      ],
    });
    if (insensitive) {
      expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(1);
      expect(extracted.json).toMatchObject({
        code: "artifact_operation_failed",
        retryable: false,
        details: {
          operation: "extract_artifact",
          reason: "path",
          detail: expect.stringContaining("res/-a0.xml and res/-A0.xml"),
        },
      });
      await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const extraction = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(extraction.artifacts).toHaveLength(100);
    expect(
      extraction.artifacts.find(
        ({ relative_path }) => relative_path === "res/-A0.xml",
      )?.limitations,
    ).toEqual([
      expect.stringContaining(
        "Logical path res/-A0.xml collides under English (en-US) Unicode case folding with res/-a0.xml",
      ),
    ]);
    expect(extraction.limitations).toContain(
      "100 extracted file(s) carry their inventory occurrence's limitations in artifacts[].limitations.",
    );
    expect(extraction.limitations.length).toBeLessThan(10);
  },
);

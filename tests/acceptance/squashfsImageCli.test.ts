import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import {
  buildSquashfsImage,
  sampleSquashfsTree,
  squashfsSampleBinary,
} from "../../src/domain/firmware/squashfsImage.fixture.js";

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

cliTest(
  "inspects and extracts a SquashFS image through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-squashfs-image-cli-");
    const source = join(root, "rootfs.sqfs");
    await writeFile(
      source,
      buildSquashfsImage(sampleSquashfsTree(), { compressor: "zstd" }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(graph.manifest.root_format).toBe("squashfs");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "squashfs-image",
      compressor: "zstd",
      inventory: "available",
      file_count: 5,
    });
    expect(graph.occurrences.map((row) => row.logical_path)).toEqual(
      expect.arrayContaining(["bin/busybox", "bin/sh", "etc/config/network"]),
    );
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(result.containment_verified).toBe(true);
    expect(
      sha256(await readFile(join(result.output_root, "bin/busybox"))),
    ).toBe(sha256(squashfsSampleBinary()));
  },
);

import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";

import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  cpioArchive,
  gzipCpioArchive,
  INITRAMFS_MEMBERS,
  MICROCODE_MEMBERS,
} from "../../src/artifacts/cpio/cpio.fixture.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";

cliTest.for([
  {
    name: "rootfs.cpio",
    bytes: cpioArchive(INITRAMFS_MEMBERS),
    compressions: ["none"],
  },
  {
    name: "initrd.img",
    bytes: gzipCpioArchive(INITRAMFS_MEMBERS),
    compressions: ["gzip"],
  },
  {
    // dracut and mkinitramfs prepend an uncompressed early-microcode archive.
    name: "initramfs-6.12.img",
    bytes: Buffer.concat([
      cpioArchive(MICROCODE_MEMBERS),
      gzipCpioArchive(INITRAMFS_MEMBERS),
    ]),
    compressions: ["none", "gzip"],
  },
] as const)(
  "inventories and extracts $name through the compiled CLI",
  async ({ name, bytes, compressions }, { cli }) => {
    const directory = await createTestTempDirectory("rea-cpio-cli-");
    const source = join(directory, name);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe("cpio");
    const root = graph.occurrences.find((row) => row.logical_path === ".");
    expect(root?.format_metadata).toMatchObject({
      kind: "cpio",
      segments: compressions.map((compression) => ({
        compression,
        end_state: "trailer",
      })),
    });
    expect(
      graph.occurrences.find((row) => row.logical_path === "bin/sh"),
    ).toMatchObject({
      entry_kind: "symlink",
      link_target: { text: "busybox" },
    });
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    onTestFinished(() =>
      rm(result.output_root, { recursive: true, force: true }),
    );
    expect(result.containment_verified).toBe(true);
    expect(await readFile(join(result.output_root, "init"), "utf8")).toBe(
      "#!/bin/sh\nexec /bin/sh\n",
    );
  },
);

cliTest(
  "refuses a file whose first cpio header is malformed",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-cpio-cli-bad-");
    const source = join(directory, "broken.cpio");
    const bytes = cpioArchive(INITRAMFS_MEMBERS);
    bytes.write("Z", 10, "latin1");
    await writeFile(source, bytes);
    const result = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(
      "cpio first newc header field inode is not hexadecimal",
    );
  },
);

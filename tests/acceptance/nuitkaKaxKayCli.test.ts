/** Public CLI acceptance for the Nuitka KAX/KAY onefile workflow:
 * summary delivery without loading the full inventory, selected extraction
 * with source offset/size/digest provenance, non-ASCII safe logical paths,
 * POSIX/Windows dialect flag differences, CRC visibility, and legacy-format
 * controls.
 *
 * Synthetic carriers prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import {
  buildDenoSection,
  denoMachO,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import {
  fixtureCrc32,
  kayGlobalPayload,
  kaxPayload,
  peRdataCarrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInventorySummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const digest = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const artifactInventorySummaryOf = (reply: {
  readonly json: unknown;
}): z.output<typeof artifactInventorySummaryViewResultSchema>["summary"] =>
  artifactInventorySummaryViewResultSchema.parse(
    (
      reply.json as {
        summary: { normalized_result: unknown };
      }
    ).summary.normalized_result,
  ).summary;

const occurrence = (
  inventory: {
    readonly occurrences: readonly {
      readonly logical_path: string;
      readonly occurrence_id: string;
    }[];
  },
  path: string,
): string => {
  const found = inventory.occurrences.find(
    (entry) => entry.logical_path === path,
  );
  if (found === undefined) throw new Error(`Missing occurrence: ${path}`);
  return found.occurrence_id;
};

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { reply, inspection, inventory };
};

/** POSIX KAX carrier: executable, non-ASCII nested member, symlink. */
const posixKaxCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      checksums: true,
      members: [
        { name: "hello.txt", flags: 1, content: Buffer.from("hello") },
        {
          name: "数据/目录/文件.bin",
          flags: 0,
          content: Buffer.from("non-ascii"),
        },
        { name: "link", flags: 2, linkTarget: "hello.txt" },
      ],
    }),
  ).bytes;

/** POSIX KAY global-frame carrier without CRC fields (default build). */
const posixKayCarrier = (): Buffer =>
  peRdataCarrier(
    kayGlobalPayload({
      dialect: "posix",
      members: [{ name: "plain.bin", content: Buffer.from("no crc") }],
    }),
  ).bytes;

/** Windows KAX carrier: UTF-16LE names, no flags byte, CRC fields. */
const windowsKaxCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "windows",
      checksums: true,
      members: [{ name: "win.txt", content: Buffer.from("win") }],
    }),
  ).bytes;

cliTest(
  "delivers the nuitka summary counts without loading the full inventory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-summary-");
    const path = join(root, "app");
    await writeFile(path, posixKaxCarrier());

    const reply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        join(root, "bundle.json"),
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const summary = artifactInventorySummaryOf(reply);
    expect(summary.manifest.root_format).toBe("nuitka");
    expect(summary.nuitka).toEqual({
      archive_mode: "none",
      carrier: "pe-section",
      checksum_layout: "with-crc32",
      compile_mode: "onefile",
      constant_count: 0,
      constant_decoding_status: "undecoded",
      entry_module: null,
      layout_family: "kax-kay-stream",
      limitation_count: 1,
      member_count: 3,
      module_count: 0,
      module_listing_status: "unknown",
      nuitka_version: null,
      payload_size: 95,
      protection: null,
      python_version: null,
      scope: "root",
      subject_count: 1,
      unattributed_blob_count: 0,
    });
    // Summary delivery carries counts and provenance, not the full graph.
    expect(Object.keys(summary)).not.toContain("occurrences");
    expect(Object.keys(summary)).not.toContain("nodes");
  },
);

cliTest(
  "extracts the selected KAX member with provenance and keeps unselected members declared",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-extract-");
    const path = join(root, "app");
    await writeFile(path, posixKaxCarrier());

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const rootMetadata = inventory.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(rootMetadata).toMatchObject({
      kind: "nuitka",
      layout_family: "kax-kay-stream",
      carrier: "pe-section",
      payload_checksum_layout: "with-crc32",
    });

    const selected = occurrence(inventory, "hello.txt");
    const unselected = occurrence(inventory, "数据/目录/文件.bin");
    const output = join(root, "out");
    const reply = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        output,
        "--occurrence-id",
        selected,
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    expect(result.containment_verified).toBe(true);
    expect(result.extraction_manifest.selected_occurrence_ids).toEqual([
      selected,
    ]);
    expect(result.artifacts).toEqual([
      {
        artifact_id: expect.any(String),
        relative_path: "hello.txt",
        sha256: digest(Buffer.from("hello")),
        bytes_written: 5,
        created: true,
      },
    ]);

    // Source provenance stays traceable through the retained inventory.
    const member = inventory.occurrences.find(
      (row) => row.logical_path === "hello.txt",
    );
    expect(member?.format_metadata).toMatchObject({
      kind: "nuitka-entry",
      entry_index: 0,
      source_name: "hello.txt",
      executable: true,
      symlink: false,
      checksum_declared: true,
      crc32: fixtureCrc32(Buffer.from("hello")),
    });
    if (member?.format_metadata?.kind !== "nuitka-entry")
      throw new Error("Missing nuitka-entry metadata for hello.txt");
    expect(member.format_metadata.relative_offset).toBeGreaterThan(0);

    // Unselected members are declared unselected, not absent.
    expect(
      inventory.occurrences.some((row) => row.occurrence_id === unselected),
    ).toBe(true);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "unselected entries and nested archive members were not extracted",
        ),
      ]),
    );
    expect(await readFile(join(output, "hello.txt"), "utf8")).toBe("hello");
  },
);

cliTest(
  "extracts the non-ASCII member through its safe logical path",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-nonascii-");
    const path = join(root, "app");
    await writeFile(path, posixKaxCarrier());

    const { inventory } = await inspectInventory(cli, path);
    const selected = occurrence(inventory, "数据/目录/文件.bin");
    const output = join(root, "out");
    const reply = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        output,
        "--occurrence-id",
        selected,
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    expect(result.artifacts.map((row) => row.relative_path)).toEqual([
      "数据/目录/文件.bin",
    ]);
    expect(
      await readFile(join(output, "数据", "目录", "文件.bin"), "utf8"),
    ).toBe("non-ascii");
  },
);

cliTest(
  "refuses symlink and directory selections with a typed input error",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-link-");
    const path = join(root, "app");
    await writeFile(path, posixKaxCarrier());

    const { inventory } = await inspectInventory(cli, path);
    const link = inventory.occurrences.find(
      (row) => row.logical_path === "link",
    );
    expect(link).toMatchObject({
      entry_kind: "symlink",
      format_metadata: expect.objectContaining({
        symlink: true,
        link_target: "hello.txt",
      }),
    });
    for (const refusal of [
      link?.occurrence_id,
      occurrence(inventory, "数据"),
    ]) {
      const reply = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--output-root",
          join(root, "out"),
          "--occurrence-id",
          refusal as string,
          "--json",
        ],
      });
      expect(reply.exitCode).toBe(1);
      expect(reply.json).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["occurrenceId"],
              reason: "invalid_value",
            },
          ],
        },
      });
    }
  },
);

cliTest(
  "reports the Windows dialect without flags and the no-CRC KAY layout",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-windows-");
    const path = join(root, "app");
    await writeFile(path, windowsKaxCarrier());

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const member = inventory.occurrences.find(
      (row) => row.logical_path === "win.txt",
    );
    // The Windows layout declares no flags byte; exec and symlink facts
    // stay undeclared instead of inferred from the name.
    expect(member?.format_metadata).toMatchObject({
      kind: "nuitka-entry",
      source_name: "win.txt",
      encoding: "windows-utf16le",
      executable: null,
      symlink: null,
      link_target: null,
      checksum_declared: true,
      crc32: fixtureCrc32(Buffer.from("win")),
    });
    // The undeclared-flags limitation rides on the member, not the container.
    expect(member?.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("carries no flags byte"),
      ]),
    );

    const kayPath = join(root, "kay-app");
    await writeFile(kayPath, posixKayCarrier());
    const kay = await inspectInventory(cli, kayPath);
    const kayRoot = kay.inventory.occurrences.find(
      (row) => row.logical_path === ".",
    );
    expect(kayRoot?.format_metadata).toMatchObject({
      payload_checksum_layout: "without-crc32",
      payload_compression: "zstd",
    });
    const kayMember = kay.inventory.occurrences.find(
      (row) => row.logical_path === "plain.bin",
    );
    expect(kayMember?.format_metadata).toMatchObject({
      checksum_declared: false,
      crc32: null,
    });
  },
);

cliTest(
  "keeps the deno-standalone conclusion unchanged beside the nuitka workflow",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-kax-control-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const { reply, inventory } = await inspectInventory(cli, path);
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    expect(inventory.manifest.root_format).toBe("deno-standalone");
    expect(
      inventory.occurrences.some((row) => row.artifact_format === "nuitka"),
    ).toBe(false);
    expect("nuitka" in inventory).toBe(false);
  },
);

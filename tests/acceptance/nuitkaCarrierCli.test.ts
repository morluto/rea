/** Public CLI acceptance for the Nuitka carrier locators:
 * ELF `.rodata` in-section offsets for the
 * arm64/x64 layouts, the Mach-O `__const` carrier, a fat Mach-O container
 * with independent slices, the PE certificate-table overlay boundary, the
 * invalid-certificate-table fallback, appended-tail rejection, and summary
 * counts without the full inventory.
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
  appendedTailCarrier,
  elfRoDataCarrier,
  fatMachoCarrier,
  machoConstCarrier,
  peCertificateCarrier,
  tocPayload,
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

const rootMetadata = (
  inventory: Awaited<ReturnType<typeof inspectInventory>>["inventory"],
): Extract<
  z.infer<
    typeof artifactInventoryResultSchema
  >["occurrences"][number]["format_metadata"],
  { kind: "nuitka" }
> => {
  const row = inventory.occurrences.find((entry) => entry.logical_path === ".");
  if (row?.format_metadata?.kind !== "nuitka")
    throw new Error("Missing nuitka root metadata");
  return row.format_metadata;
};

const tocMembers = [
  { name: "main.bin", executable: true, content: Buffer.from("hello world") },
  { name: "data.bin", content: Buffer.from("0123456789") },
];

const tocPayloadOf = () => tocPayload({ entries: tocMembers });

cliTest(
  "locates the payload behind the ELF .rodata section prefix for both layouts",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-elf-");
    for (const architecture of ["arm64", "x64"] as const) {
      const built = elfRoDataCarrier(tocPayloadOf(), architecture);
      const path = join(root, `app-${architecture}`);
      await writeFile(path, built.bytes);

      const { inventory } = await inspectInventory(cli, path);
      const metadata = rootMetadata(inventory);
      expect(metadata).toMatchObject({
        layout_family: "toc",
        carrier: "elf-section",
        evidence_source: "named-section",
        payload_offset: built.payloadOffset,
      });
      // arm64 places the payload 8 bytes behind the section start and x64
      // 16 bytes; the fixture offset proves the in-section arithmetic.
      const otherArchitecture = architecture === "arm64" ? "x64" : "arm64";
      const other = elfRoDataCarrier(tocPayloadOf(), otherArchitecture);
      expect(built.payloadOffset - other.payloadOffset).toBe(
        architecture === "x64" ? 8 : -8,
      );

      const output = join(root, `out-${architecture}`);
      const member = inventory.occurrences.find(
        (row) => row.logical_path === "main.bin",
      );
      const reply = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--output-root",
          output,
          "--occurrence-id",
          member?.occurrence_id as string,
          "--json",
        ],
      });
      expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
      const result = artifactExtractionResultSchema.parse(
        parseEvidence(reply.json).normalized_result,
      );
      expect(result.artifacts.map((row) => row.sha256)).toEqual([
        digest(Buffer.from("hello world")),
      ]);
      expect(await readFile(join(output, "main.bin"), "utf8")).toBe(
        "hello world",
      );
    }
  },
);

cliTest(
  "locates the payload inside the Mach-O __const carrier section",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-macho-");
    const built = machoConstCarrier(tocPayloadOf());
    const path = join(root, "app");
    await writeFile(path, built.bytes);

    const { inventory } = await inspectInventory(cli, path);
    expect(rootMetadata(inventory)).toMatchObject({
      layout_family: "toc",
      carrier: "macho-section",
      evidence_source: "named-section",
      payload_offset: built.payloadOffset,
      certificate_table_offset: null,
    });
  },
);

cliTest(
  "reads every independent slice of a fat Mach-O container",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-fat-");
    const thin = machoConstCarrier(tocPayloadOf());
    const built = fatMachoCarrier([
      {
        cpuType: 0x1000007,
        image: machoConstCarrier(tocPayloadOf(), 0x1000007).bytes,
      },
      {
        cpuType: 0x100000c,
        image: machoConstCarrier(tocPayloadOf(), 0x100000c).bytes,
      },
    ]);
    const path = join(root, "app");
    await writeFile(path, built.bytes);

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const metadata = rootMetadata(inventory);
    // The root names the first slice's payload at its page-aligned base.
    expect(metadata).toMatchObject({
      layout_family: "toc",
      carrier: "macho-section",
      payload_offset: built.sliceOffsets[0]! + thin.payloadOffset,
    });
    // Slices stay independent: each one is inventoried under its own
    // occurrence, so neither slice's members are dropped or merged.
    const members = inventory.occurrences.filter(
      (row) => row.format_metadata?.kind === "nuitka-entry",
    );
    for (const slice of ["x86_64", "arm64"])
      expect(
        members.filter((row) =>
          row.logical_path.startsWith(`slices/${slice}/`),
        ),
      ).toHaveLength(tocMembers.length);
  },
);

cliTest(
  "bounds the payload strictly before the PE certificate table",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-cert-");
    const built = peCertificateCarrier(tocPayloadOf());
    const path = join(root, "app");
    await writeFile(path, built.bytes);

    const { inventory } = await inspectInventory(cli, path);
    const metadata = rootMetadata(inventory);
    expect(metadata).toMatchObject({
      layout_family: "toc",
      carrier: "pe-certificate-overlay",
      certificate_table_offset: built.certificateOffset,
      // The PE COFF machine value joins the recorded carrier facts.
      machine: 0x8664,
      // The certificate bytes are not payload.
      payload_end: expect.any(Number),
    });
    expect(metadata.payload_end).toBeLessThan(built.certificateOffset);
    expect(metadata.payload_end).toBeGreaterThan(built.payloadOffset);
  },
);

cliTest(
  "falls back to the physical file end when the certificate table is invalid",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-cert-invalid-");
    const built = peCertificateCarrier(tocPayloadOf(), {
      // A misaligned security-directory address is a declared but invalid
      // table: the payload end falls back and the fact is reported.
      securityOffsetOverride: 3,
    });
    const path = join(root, "app");
    await writeFile(path, built.bytes);

    const reply = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    expect(inspection.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("certificate table but its range is invalid"),
      ]),
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps.find(
        (step) => step.operation === "inventory_artifact",
      )?.evidence.normalized_result,
    );
    // The overlay carrier claim is gone; the TOC still admits through the
    // plain section carrier with the body accounting intact.
    const metadata = rootMetadata(inventory);
    expect(metadata.carrier).toBe("pe-section");
    expect(metadata.layout_family).toBe("toc");
    expect(metadata.certificate_table_offset).toBeNull();
  },
);

cliTest(
  "rejects a bare tail-appended carrier as an unsupported target",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-tail-");
    const path = join(root, "app");
    await writeFile(path, appendedTailCarrier(tocPayloadOf()).bytes);

    const reply = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(reply.exitCode).toBe(1);
    expect(reply.json).toMatchObject({
      code: "target_unavailable",
      category: "unsupported_target",
      details: { constraint: "file_format_rejected" },
    });
  },
);

cliTest(
  "delivers the TOC summary counts without loading the full inventory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-toc-summary-");
    const path = join(root, "app");
    await writeFile(path, peCertificateCarrier(tocPayloadOf()).bytes);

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
      carrier: "pe-certificate-overlay",
      checksum_layout: "without-crc32",
      compile_mode: "onefile",
      constant_count: 0,
      constant_decoding_status: "undecoded",
      entry_module: null,
      layout_family: "toc",
      limitation_count: 1,
      member_count: 2,
      module_count: 0,
      module_listing_status: "unknown",
      nuitka_version: null,
      payload_size: 79,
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

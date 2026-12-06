/** Public CLI acceptance for Nuitka protection and admission refusals:
 * a commercial-protected constants blob publishes only protection/unknown
 * facts and limitations, never module or constant content; a metadata-only
 * module target refuses extraction instead of producing an empty success;
 * and a lowered admission limit refuses extraction with a structured
 * reader limit and succeeds again once the limit is raised.
 *
 * The commercial marker is synthetic (no real sample available); it
 * proves the refuse-closed path only, and nothing is decrypted (0.5).
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  commercialProtectedConstantsBlob,
  kaxPayload,
  peRdataCarrier,
  peResource3Carrier,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const PE_COFF_DLL_CHARACTERISTIC = 0x2000;

/** ≤4.0.8 Windows module shape carrying the commercial protection marker. */
const protectedModuleCarrier = (): Buffer => {
  const bytes = peResource3Carrier(commercialProtectedConstantsBlob());
  const peOffset = bytes.readUInt32LE(60);
  const characteristics = bytes.readUInt16LE(peOffset + 22);
  bytes.writeUInt16LE(
    characteristics | PE_COFF_DLL_CHARACTERISTIC,
    peOffset + 22,
  );
  return bytes;
};

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  return artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
};

cliTest(
  "publishes only protection and unknown facts for a commercial-protected blob without module or constant content",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-protected-");
    const path = join(root, "module.pyd");
    await writeFile(path, protectedModuleCarrier());

    const inventory = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const blob = inventory.nuitka?.constants_blob;
    expect(blob).toMatchObject({
      protection: "commercial-data-hiding",
      crc_status: "mismatch",
      chunk_name: null,
      bytecode_chunk: null,
    });
    // No content facts: modules and constants stay empty and the withheld
    // content is declared as a limitation instead of being decoded.
    expect(inventory.nuitka?.modules).toEqual([]);
    expect(inventory.nuitka?.constants).toEqual([]);
    expect(inventory.nuitka?.module_listing).toMatchObject({
      status: "unknown",
    });
    expect(JSON.stringify(inventory)).toContain(
      "commercial data-hiding marker",
    );
    const rendered = JSON.stringify(inventory);
    for (const forbidden of [
      "module_name",
      "value_kind",
      "text_hex",
      "bytes_value",
    ]) {
      expect(rendered).not.toContain(forbidden);
    }

    const summaryReply = await cli.run({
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
    expect(
      summaryReply.exitCode,
      summaryReply.stdout + summaryReply.stderr,
    ).toBe(0);
    expect(JSON.stringify(summaryReply.json)).not.toContain(
      "commercial-marker-payload",
    );
  },
);

cliTest(
  "refuses extraction of the metadata-only protected module without creating output",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-protected-extract-");
    const path = join(root, "module.pyd");
    await writeFile(path, protectedModuleCarrier());
    const output = join(root, "out");

    const reply = await cli.run({
      arguments: ["extract-artifact", path, "--output-root", output, "--json"],
    });
    expect(reply.exitCode).toBe(1);
    expect(JSON.stringify(reply.json)).toContain("metadata-only module");
    expect(existsSync(output)).toBe(false);
  },
);

cliTest(
  "refuses extraction beyond a lowered nuitka member_count and recovers when the limit is raised",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-protect-limits-");
    const path = join(root, "app");
    await writeFile(
      path,
      peRdataCarrier(
        kaxPayload({
          dialect: "posix",
          members: [
            { name: "one.bin", flags: 0, content: Buffer.from("one") },
            { name: "two.bin", flags: 0, content: Buffer.from("two") },
          ],
        }),
      ).bytes,
    );

    const refused = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        join(root, "out"),
        "--artifact-limits",
        JSON.stringify({ nuitka: { member_count: 1 } }),
        "--json",
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: "artifact_limits.nuitka.member_count",
          effective_value: 1,
          required_value: 2,
          can_increase: true,
          update_mode: "parameter",
          pending_restart: false,
        },
      },
    });
    expect(existsSync(join(root, "out"))).toBe(false);

    const recovered = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        join(root, "out"),
        "--artifact-limits",
        JSON.stringify({ nuitka: { member_count: 2 } }),
        "--json",
      ],
    });
    expect(recovered.exitCode, recovered.stdout + recovered.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(recovered.json).normalized_result,
    );
    expect(result.artifacts.map((row) => row.relative_path).sort()).toEqual([
      "one.bin",
      "two.bin",
    ]);
  },
);

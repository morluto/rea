import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import {
  androidSuperFixture,
  rehashSuperMetadata,
} from "../fixtures/androidSuperImage.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
// distinct-adapter: CLI checks compiled-CLI raw super image inventory, record-limit retention, corrupted-table refusals and payload extent. MCP checks inline record-limit errors under a default MCP frame, backup geometry/provenance retention and typed slot copy failures.

cliTest(
  "keeps the slot whose metadata lists a Virtual A/B COW partition",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-super-cow-");
    const path = join(root, "super.img");
    const bytes = androidSuperFixture("raw");
    for (const copy of [16384, 24576]) {
      const name = copy + 128 + 52;
      expect(bytes.subarray(name, name + 8).toString("ascii")).toBe("vendor_a");
      bytes.write("vendor_a-cow", name, "ascii");
      rehashSuperMetadata(bytes, copy);
    }
    await writeFile(path, bytes);

    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.coverage.status).toBe("complete");
    expect(
      inventory.occurrences
        .filter((row) => row.entry_kind === "metadata")
        .map((row) => row.logical_path)
        .sort(),
    ).toEqual([
      "slot-0/system_a",
      "slot-0/vendor_a",
      "slot-1/system_a",
      "slot-1/vendor_a-cow",
    ]);
  },
);

cliTest(
  "inventories a raw Android super image through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-super-cli-");
    const path = `${root}/./firmware.bin`;
    const bytes = androidSuperFixture("raw");
    await writeFile(path, bytes);

    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const evidence = parseEvidence(inspected.json);
    expect(evidence.caller_input_path).toBe(path);
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.manifest).toMatchObject({
      root_format: "android-super-image",
      root_sha256: sha256Hex(bytes),
    });
    expect(inventory.coverage.status).toBe("complete");
    expect(
      inventory.occurrences.find(
        (row) => row.logical_path === "slot-0/system_a",
      ),
    ).toMatchObject({
      entry_kind: "metadata",
      source_path: "system_a",
      source_location: { offset: 12416, length: 52 },
      artifact_id: null,
      format_metadata: {
        kind: "android-super-partition",
        group_name: "main",
        extents: [
          { record_offset: 12520, image_offset: 32768, length_bytes: "8192" },
        ],
      },
    });

    const output = join(root, "extracted");
    const extracted = await cli.run({
      arguments: ["extract-artifact", path, "--output-root", output, "--json"],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(1);
    expect(extracted.json).toMatchObject({ code: "unsupported_target" });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "retains verified Android super partitions in the record limit failure",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-super-limit-cli-");
    const path = join(root, "super.img");
    const bytes = androidSuperFixture("raw");
    await writeFile(path, bytes);

    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--artifact-limits",
        JSON.stringify({ android_super_image: { record_count: 11 } }),
        "--json",
      ],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(1);
    expect(inspected.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: { effective_value: 11, required_value: 12 },
      },
    });
    const { details } = z
      .object({ details: z.object({ partial_observation: z.unknown() }) })
      .parse(inspected.json);
    const partial = parseEvidence(details.partial_observation);
    expect(partial.operation).toBe("inventory_artifact");
    expect(
      artifactInventoryResultSchema.parse(partial.normalized_result),
    ).toMatchObject({
      manifest: { root_sha256: sha256Hex(bytes) },
      coverage: { scope: "container-entries", status: "unknown" },
      occurrences: [
        {
          logical_path: ".",
          format_metadata: {
            copies: [{ slot: 0, copy: "primary", metadata_offset: 12288 }],
          },
        },
        {
          logical_path: "slot-0/system_a",
          source_location: { offset: 12416, length: 52 },
        },
        { logical_path: "slot-0/vendor_a" },
      ],
    });
  },
);

cliTest(
  "reports a typed refusal for corrupted Android super tables",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-super-bad-cli-");
    const path = join(root, "super_empty.img");
    const bytes = androidSuperFixture("template");
    bytes[4352] = bytes[4352]! ^ 1;
    await writeFile(path, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(1);
    expect(inspected.json).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "malformed",
        format: "android-super-image",
        field: "tables_checksum",
      },
    });
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "keeps the primary mapping when its payload extends beyond the capture",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-android-super-capture-cli-",
    );
    const path = join(root, "super.img");
    const bytes = androidSuperFixture("raw").subarray(0, 36864);
    for (const copy of [20480, 16384]) {
      bytes.writeBigUInt64LE(8n, copy + 128 + 104);
      rehashSuperMetadata(bytes, copy);
    }
    await writeFile(path, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inventory = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    ).substeps[0]!.evidence.normalized_result;
    expect(inventory.manifest.root_sha256).toBe(sha256Hex(bytes));
    expect(inventory.coverage.status).toBe("complete");
    expect(
      inventory.occurrences.find(
        (row) => row.logical_path === "slot-0/system_a",
      ),
    ).toMatchObject({
      source_location: { offset: 12416, length: 52 },
      format_metadata: {
        logical_bytes: "8192",
        extents: [
          {
            record_offset: 12520,
            physical_offset: "32768",
            image_offset: null,
            image_range_status: "truncated",
          },
        ],
      },
    });
  },
);

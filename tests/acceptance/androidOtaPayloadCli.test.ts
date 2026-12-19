import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { expect } from "vitest";

import {
  inspectInventorySummary,
  inspectRetainedOccurrences,
} from "../fixtures/artifactInventoryMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk, evidenceResult } from "../support/mcp/toolResult.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { ANDROID_OTA_MAX_SIGNATURE_BYTES } from "../../src/domain/firmware/androidOtaPayload.js";
import {
  androidOtaSignatureBlob,
  buildAndroidOtaPayload,
  deltaAndroidOtaPayload,
  fullAndroidOtaPayload,
  v1AndroidOtaPayload,
} from "../../src/domain/firmware/androidOtaPayload.fixture.js";

cliTest.for([
  { signaturesOffset: 0, signaturesSize: null },
  {
    signaturesOffset: null,
    signaturesSize: ANDROID_OTA_MAX_SIGNATURE_BYTES + 1,
  },
])(
  "preserves one declared OTA signature field and extracts the partition ($signaturesOffset, $signaturesSize)",
  async ({ signaturesOffset, signaturesSize }, { cli }) => {
    const root = await createTestTempDirectory("rea-ota-signature-field-cli-");
    const source = join(root, "payload.bin");
    const data = Buffer.from("BOOT");
    await writeFile(
      source,
      buildAndroidOtaPayload({
        signaturesOffset,
        signaturesSize,
        payloadSignature: new Uint8Array(),
        partitions: [{ name: "boot", operations: [{ type: 0, data }] }],
      }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-ota-payload",
      signatures_offset: signaturesOffset,
      signatures_size: signaturesSize,
      payload_signature_blob_size: null,
      payload_signature_count: null,
    });
    expect(
      graph.occurrences.find((row) => row.logical_path === "boot.img")
        ?.hash_status,
    ).toBe("verified");
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(extracted.exitCode, extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(
      (await readFile(join(result.output_root, "boot.img"))).equals(data),
    ).toBe(true);
  },
);

cliTest(
  "retains verified operation data beside an incomplete oversized payload signature",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-ota-truncated-signature-cli-",
    );
    const source = join(root, "payload.bin");
    const payloadSignature = androidOtaSignatureBlob(
      Buffer.alloc(ANDROID_OTA_MAX_SIGNATURE_BYTES),
    );
    const image = buildAndroidOtaPayload({
      payloadSignature,
      partitions: [
        { name: "boot", operations: [{ type: 0, data: Buffer.from("BOOT") }] },
      ],
    });
    await writeFile(source, image);
    const complete = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(complete.exitCode).toBe(1);
    expect(complete.json).toMatchObject({
      details: { reason: "limit", boundary: "capacity" },
    });

    await writeFile(source, image.subarray(0, -1));
    const incomplete = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(incomplete.exitCode, incomplete.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(incomplete.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      blob_truncated: true,
      payload_signature_blob_size: payloadSignature.length,
      payload_signature_count: null,
    });
    expect(
      graph.occurrences.find((row) => row.logical_path === "boot.img")
        ?.hash_status,
    ).toBe("verified");
  },
);

cliTest(
  "retains split partition metadata in either order and extracts verified bytes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ota-partition-info-cli-");
    const source = join(root, "payload.bin");
    const partitions = ["boot", "vendor"].map((name, index) => {
      const data = Buffer.from(name);
      const hash = createHash("sha256").update(data).digest();
      const oldSize = data.length + 1;
      const oldHash = Buffer.alloc(32, 0xab + index);
      const previous = [{ size: oldSize }, { hash: oldHash }];
      const next = [{ size: data.length }, { hash }];
      return {
        name,
        data,
        hash,
        oldSize,
        oldHash,
        oldInfoFragments: index === 0 ? previous : previous.toReversed(),
        newInfoFragments: index === 0 ? next : next.toReversed(),
        operations: [{ type: 0, data }],
      };
    });
    const bytes = buildAndroidOtaPayload({ partitions });
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    for (const { name, data, hash, oldSize, oldHash } of partitions) {
      expect(
        graph.occurrences.find((row) => row.logical_path === `${name}.img`),
        `${name} partition metadata`,
      ).toMatchObject({
        hash_status: "verified",
        format_metadata: {
          new_partition_info: {
            size: data.length,
            hash_hex: hash.toString("hex"),
          },
          old_partition_info: {
            size: oldSize,
            hash_hex: oldHash.toString("hex"),
          },
        },
      });
    }
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    for (const { name, data } of partitions) {
      const extractedBytes = await readFile(
        join(result.output_root, `${name}.img`),
      );
      expect(extractedBytes.equals(data), `${name} extracted bytes`).toBe(true);
    }
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "enforces a split declared hash through shared integrity policies",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ota-split-hash-cli-");
    const source = join(root, "payload.bin");
    const data = Buffer.from("BOOT");
    const bytes = buildAndroidOtaPayload({
      partitions: [
        {
          name: "boot",
          newInfoFragments: [
            { hash: Buffer.alloc(32, 0xab) },
            { size: data.length },
          ],
          operations: [{ type: 0, data }],
        },
      ],
    });
    await writeFile(source, bytes);
    const output = join(root, "out");
    const observed = createHash("sha256").update(data).digest("hex");
    const contradiction = {
      logical_path: "boot.img",
      declared_sha256: "ab".repeat(32),
      observed_sha256: observed,
      trust: "observed-untrusted",
    };
    const refused = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--output-root",
        output,
        "--json",
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "artifact_integrity_mismatch",
      details: {
        logical_path: "boot.img",
        declared_sha256: "ab".repeat(32),
        calculated_sha256: observed,
      },
    });
    expect(await readdir(root)).toEqual(["payload.bin"]);
    const recorded = await cli.run({
      arguments: [
        "inspect-artifact",
        source,
        "--integrity-policy",
        "record-and-continue",
        "--json",
      ],
    });
    expect(recorded.exitCode, recorded.stdout + recorded.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(recorded.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(
      graph.occurrences.find(({ logical_path }) => logical_path === "boot.img"),
    ).toMatchObject({ hash_status: "mismatched" });
    expect(graph.integrity_contradictions).toEqual([
      expect.objectContaining(contradiction),
    ]);

    const continued = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--output-root",
        output,
        "--integrity-policy",
        "record-and-continue",
        "--json",
      ],
    });
    expect(continued.exitCode, continued.stdout + continued.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(continued.json).normalized_result,
    );
    expect(result).toMatchObject({
      containment_verified: true,
      integrity_contradictions: [contradiction],
    });
    expect((await readFile(join(output, "boot.img"))).equals(data)).toBe(true);
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

const v1Refusal = {
  code: "target_unavailable",
  details: {
    constraint: "file_format_rejected",
    reason: expect.stringContaining("Android OTA payload major version 1"),
  },
};

cliTest(
  "matches retained Android OTA metadata and extracted partitions across CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-ota-cli-");
    const source = join(root, "payload.bin");
    const bytes = fullAndroidOtaPayload();
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(graph.manifest.root_format).toBe("android-ota-payload");
    expect(graph.coverage.status).toBe("complete");
    expect(graph.limitations).toContainEqual(
      expect.stringMatching(/signatures?.*not verified/iu),
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-ota-payload",
      payload_kind: "full",
      signatures_verified: false,
      security_patch_level: "2024-01-05",
    });
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(result.containment_verified).toBe(true);

    const call = await cli.sharedMcpCall!();
    const opened = await callOk(call, "open_binary", { path: source });
    try {
      expect(opened.structuredContent).toMatchObject({
        result: {
          kind: "archive",
          format: "android-ota-payload",
          architecture: null,
        },
      });

      const { summary, parent_evidence_id } =
        await inspectInventorySummary(call);
      expect(summary).toMatchObject({
        source_coverage: { status: "complete" },
        root_format_metadata: {
          kind: "android-ota-payload-summary",
          payload_kind: "full",
          security_patch_level: "2024-01-05",
          signatures_verified: false,
          partition_count: 2,
          extractable_partition_count: 2,
          dynamic_partition_group_count: 1,
          apex_info_count: 1,
        },
      });
      for (const field of [
        "partitions",
        "dynamic_partition_groups",
        "apex_info",
        "operation_counts",
      ])
        expect(summary.root_format_metadata).not.toHaveProperty(field);

      const extracted = await call("extract_artifact", {
        output_root: join(root, "out"),
      });

      const mcp = evidenceResult(extracted, artifactExtractionResultSchema);
      expect(mcp.containment_verified).toBe(true);
      for (const [file, expected] of [
        ["boot.img", Buffer.from("BOOTIMG")],
        ["system.img", Buffer.alloc(8192)],
      ] as const) {
        const fromCli = await readFile(join(result.output_root, file));
        expect(fromCli.equals(expected)).toBe(true);
        expect(
          (await readFile(join(mcp.output_root, file))).equals(fromCli),
        ).toBe(true);
      }
      expect((await readFile(source)).equals(bytes)).toBe(true);
      await unlink(source);
      const view = await inspectRetainedOccurrences(call, parent_evidence_id, {
        fields: ["logical_path", "format_metadata", "hash_status"],
      });
      expect(view).toMatchObject({
        kind: "inventory",
        items: [
          {
            logical_path: ".",
            format_metadata: {
              kind: "android-ota-payload",
              magic: "CrAU",
              major_version: 2,
              payload_kind: "full",
              signatures_verified: false,
              snapshot_enabled: true,
              vabc_enabled: true,
              partitions: [{ name: "boot" }, { name: "system" }],
              dynamic_partition_groups: [
                { name: "super", partition_names: ["system"] },
              ],
              apex_info: [{ package_name: "com.android.runtime" }],
            },
          },
          {
            logical_path: "boot.img",
            hash_status: "verified",
            format_metadata: { name: "boot", extractable: true },
          },
          { logical_path: "system.img", hash_status: "verified" },
        ],
      });

      const occurrences = graph.occurrences.map(
        ({
          occurrence_id,
          artifact_id,
          parent_occurrence_id,
          logical_path,
          format_metadata,
          hash_status,
        }) => ({
          occurrence_id,
          artifact_id,
          parent_occurrence_id,
          logical_path,
          format_metadata,
          hash_status,
        }),
      );
      if (view.kind !== "inventory")
        throw new Error("Expected retained inventory");
      expect(view.items).toEqual(occurrences);
      await writeFile(source, v1AndroidOtaPayload());
      const { error } = parseMcpToolError(
        await call("open_binary", { path: source }),
      );
      expect(error).toMatchObject(v1Refusal);
    } finally {
      await callOk(call, "close_binary");
    }
  },
);

cliTest(
  "refuses a v1 Android OTA payload through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-ota-cli-v1-");
    const source = join(root, "payload.bin");
    await writeFile(source, v1AndroidOtaPayload());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode).toBe(1);
    expect(inspected.json).toMatchObject(v1Refusal);
  },
);

cliTest(
  "inventories a delta Android OTA payload without extracting it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-ota-cli-delta-");
    const source = join(root, "payload.bin");
    await writeFile(source, deltaAndroidOtaPayload());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const graph = inspection.substeps[0]!.evidence.normalized_result;
    expect(graph.manifest.root_format).toBe("android-ota-payload");
    expect(
      graph.occurrences.find(({ logical_path }) => logical_path === "."),
    ).toMatchObject({
      format_metadata: { payload_kind: "delta", max_timestamp: null },
    });
    expect(
      graph.limitations.some((note) => note.includes("max_timestamp")),
    ).toBe(false);
    expect(
      graph.occurrences.find(
        ({ logical_path }) => logical_path === "vendor.img",
      ),
    ).toMatchObject({
      hash_status: "unavailable",
      limitations: expect.arrayContaining([
        expect.stringContaining("not applied"),
      ]),
      format_metadata: {
        kind: "android-ota-partition",
        extractable: false,
        operation_counts: [
          { type: "SOURCE_COPY", type_code: 4, count: 1 },
          { type: "BROTLI_BSDIFF", type_code: 10, count: 1 },
        ],
      },
    });
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        source,
        "--output-root",
        join(root, "out"),
        "--json",
      ],
    });
    expect(extracted.exitCode).toBe(1);
    expect(extracted.json).toMatchObject({
      code: "artifact_operation_failed",
      details: {
        operation: "extract_artifact",
        reason: "unavailable",
        detail: expect.stringContaining("vendor.img"),
      },
    });
    expect(await readdir(root)).toEqual(["payload.bin"]);
  },
);

cliTest(
  "reports truncated OTA payload headers and manifests with byte extents",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-ota-truncated-extents-");
    const headerPath = join(root, "header.bin");
    const shortHeader = Buffer.alloc(12);
    shortHeader.write("CrAU", 0, "latin1");
    shortHeader.writeBigUInt64BE(2n, 4);
    await writeFile(headerPath, shortHeader);
    const headerReply = await cli.run({
      arguments: ["inspect-artifact", headerPath, "--json"],
    });
    expect(headerReply.exitCode, headerReply.stderr).toBe(1);
    expect(headerReply.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_artifact",
        path: headerPath,
        failure_kind: "truncated",
        format: "android-ota-payload",
        offset: 0,
        field: "header",
        available_bytes: 12,
        required_bytes: 24,
      },
    });
    const manifestPath = join(root, "manifest.bin");
    const header = Buffer.alloc(24);
    header.write("CrAU", 0, "latin1");
    header.writeBigUInt64BE(2n, 4);
    header.writeBigUInt64BE(100n, 12);
    await writeFile(manifestPath, Buffer.concat([header, Buffer.alloc(10)]));
    const manifestReply = await cli.run({
      arguments: ["inspect-artifact", manifestPath, "--json"],
    });
    expect(manifestReply.exitCode, manifestReply.stderr).toBe(1);
    expect(manifestReply.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_artifact",
        path: manifestPath,
        failure_kind: "truncated",
        format: "android-ota-payload",
        offset: 24,
        field: "manifest",
        available_bytes: 10,
        required_bytes: 100,
      },
    });
  },
);

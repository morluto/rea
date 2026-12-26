import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import { androidVbmetaSummaryMetadataSchema } from "../../src/domain/analysisView/androidVbmetaSummary.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { DEFAULT_ANDROID_VBMETA_READER_LIMITS } from "../../src/domain/artifactReaderLimits.js";
import {
  ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
  SAMPLE_PUBLIC_KEY,
  SAMPLE_PUBLIC_KEY_METADATA,
  androidVbmetaDescriptorCountOverflow,
  androidVbmetaHeader,
  androidVbmetaRefusals,
  buildAndroidVbmeta,
  sampleAndroidVbmeta,
} from "../../src/domain/firmware/androidVbmeta.fixture.js";
import { sha256Hex } from "../../src/kernel/sha256Hex.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";

const summaryRootMetadata = (evidence: unknown) =>
  androidVbmetaSummaryMetadataSchema.parse(
    z
      .object({ summary: z.object({ root_format_metadata: z.unknown() }) })
      .parse(parseEvidence(evidence).normalized_result).summary
      .root_format_metadata,
  );

cliTest(
  "keeps the caller path and selected vbmeta output root through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-vbmeta-cli-");
    const source = join(root, "vbmeta.img");
    const callerPath = `${root}/./vbmeta.img`;
    const bytes = sampleAndroidVbmeta();
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", callerPath, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const evidence = parseEvidence(inspected.json);
    expect(evidence.caller_input_path).toBe(callerPath);
    const outputRoot = join(root, "extracted");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        callerPath,
        "--output-root",
        outputRoot,
        "--json",
      ],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(result.output_root).toBe(outputRoot);
    expect(
      (await readFile(join(outputRoot, "public_key_metadata"))).equals(
        SAMPLE_PUBLIC_KEY_METADATA,
      ),
    ).toBe(true);
  },
);

for (const fixture of androidVbmetaRefusals()) {
  cliTest(
    `keeps the Android vbmeta refusal for ${fixture.name} through the compiled CLI`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-android-vbmeta-cli-refusals-",
      );
      const path = join(root, `${fixture.name}.img`);
      await writeFile(path, fixture.bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(1);
      expect(result.json, fixture.name).toMatchObject({
        code: fixture.code,
        category: fixture.category,
        details: {
          operation: "inspect_artifact",
          ...(fixture.kind === "limit"
            ? { reason: "limit" }
            : { failure_kind: fixture.kind, format: "android-vbmeta" }),
        },
      });
      expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
    },
  );
}

cliTest(
  "reports truncated vbmeta headers and image bodies with byte extents",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-android-vbmeta-cli-truncated-",
    );
    const header = androidVbmetaHeader().subarray(0, 100);
    const headerPath = join(root, "header.img");
    await writeFile(headerPath, header);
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
        format: "android-vbmeta",
        offset: 0,
        field: "header",
        available_bytes: 100,
        required_bytes: 256,
      },
    });
    const bodyPath = join(root, "body.img");
    await writeFile(
      bodyPath,
      buildAndroidVbmeta({ hash: Buffer.alloc(64) }).subarray(0, 288),
    );
    const bodyReply = await cli.run({
      arguments: ["inspect-artifact", bodyPath, "--json"],
    });
    expect(bodyReply.exitCode, bodyReply.stderr).toBe(1);
    expect(bodyReply.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_artifact",
        path: bodyPath,
        failure_kind: "truncated",
        format: "android-vbmeta",
        offset: 256,
        field: "image",
        available_bytes: 32,
        required_bytes: 64,
      },
    });
  },
);

cliTest(
  "retains Android vbmeta facts through packaged MCP and matches the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-vbmeta-mcp-");
    const path = join(root, "vbmeta.img");
    const bytes = sampleAndroidVbmeta();
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    let outputRoot: string | undefined;
    try {
      const opened = await call("open_binary", { path });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      expect(opened.structuredContent).toMatchObject({
        result: {
          kind: "archive",
          format: "android-vbmeta",
          architecture: null,
        },
      });
      const reply = await call("inspect_artifact", {});
      const inspection = evidenceResult(reply, artifactInspectionResultSchema);
      const inventory = inspection.substeps[0]!.evidence.normalized_result;
      expect(inventory.coverage.status).toBe("unknown");
      expect(inventory.limitations.join(" ")).toContain(
        `4 byte(s) starting at offset ${String(bytes.length - 4)}`,
      );
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: ".",
          format_metadata: expect.objectContaining({
            kind: "android-vbmeta",
            algorithm_name: "SHA256_RSA2048",
            signatures_verified: false,
            public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
          }),
        }),
      );
      const metadata = inventory.occurrences.find(
        (row) => row.logical_path === ".",
      )?.format_metadata;
      if (metadata?.kind !== "android-vbmeta")
        throw new Error("Expected vbmeta root metadata");
      const summary = await call("inspect_artifact", { detail: "summary" });
      expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
      const summaryRoot = summaryRootMetadata(summary.structuredContent);
      expect(summaryRoot).toMatchObject({
        kind: "android-vbmeta-summary",
        descriptor_count: 6,
        property_count: 1,
        hashtree_count: 1,
        hash_count: 1,
        kernel_cmdline_count: 1,
        chain_partition_count: 1,
        unknown_count: 1,
        descriptor_failure: null,
      });
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect(result.containment_verified).toBe(true);
      expect(sha256Hex(await readFile(join(outputRoot, "public_key")))).toBe(
        sha256Hex(SAMPLE_PUBLIC_KEY),
      );
      for (const [index, descriptor] of metadata.descriptors.entries()) {
        const name = descriptor.tag_name.toLowerCase().replaceAll("_", "-");
        expect(
          (
            await readFile(
              join(outputRoot, `descriptor-${String(index)}-${name}.bin`),
            )
          ).equals(
            bytes.subarray(
              descriptor.offset,
              descriptor.offset + 16 + descriptor.num_bytes_following,
            ),
          ),
        ).toBe(true);
      }
      expect((await readFile(path)).equals(bytes)).toBe(true);
      await call("close_binary", {});

      const cliInspected = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(
        cliInspected.exitCode,
        cliInspected.stdout + cliInspected.stderr,
      ).toBe(0);
      expect(parseEvidence(reply.structuredContent).normalized_result).toEqual(
        parseEvidence(cliInspected.json).normalized_result,
      );
      const cliSummary = await cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--detail",
          "summary",
          "--evidence_output",
          join(root, "cli-summary-evidence.json"),
          "--json",
        ],
      });
      expect(cliSummary.exitCode, cliSummary.stdout + cliSummary.stderr).toBe(
        0,
      );
      const cliSummaryEvidence = z
        .object({ summary: z.unknown() })
        .parse(cliSummary.json).summary;
      expect(summaryRootMetadata(cliSummaryEvidence)).toEqual(summaryRoot);
      const cliExtracted = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--output-root",
          join(root, "cli-extraction"),
          "--json",
        ],
      });
      expect(
        cliExtracted.exitCode,
        cliExtracted.stdout + cliExtracted.stderr,
      ).toBe(0);
      const cliResult = artifactExtractionResultSchema.parse(
        parseEvidence(cliExtracted.json).normalized_result,
      );
      const { output_root: _cliOutputRoot, ...cliExtraction } = cliResult;
      const { output_root: _mcpOutputRoot, ...mcpExtraction } = result;
      expect(cliExtraction).toEqual(mcpExtraction);
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);

cliTest(
  "retains padded Android vbmeta facts through packaged MCP and matches the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-vbmeta-padded-");
    const path = join(root, "vbmeta.img");
    const bytes = sampleAndroidVbmeta();
    const call = await cli.sharedMcpCall!();
    try {
      for (const trailing of [Buffer.alloc(0), Buffer.alloc(4096)]) {
        const padded = Buffer.concat([bytes.subarray(0, -4), trailing]);
        await writeFile(path, padded);
        const opened = await call("open_binary", { path });
        expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
        const reply = await call("inspect_artifact", {});
        const inspection = evidenceResult(
          reply,
          artifactInspectionResultSchema,
        );
        const inventory = inspection.substeps[0]!.evidence.normalized_result;
        expect(inventory.coverage.status).toBe("complete");
        expect(
          inventory.occurrences.find((row) => row.logical_path === ".")
            ?.format_metadata,
        ).toMatchObject({
          kind: "android-vbmeta",
          trailing_bytes: trailing.length,
          public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
          descriptor_failure: null,
        });
        const cliInspected = await cli.run({
          arguments: ["inspect-artifact", path, "--json"],
        });
        expect(
          cliInspected.exitCode,
          cliInspected.stdout + cliInspected.stderr,
        ).toBe(0);
        expect(
          parseEvidence(reply.structuredContent).normalized_result,
        ).toEqual(parseEvidence(cliInspected.json).normalized_result);
        expect((await call("close_binary", {})).isError).not.toBe(true);
      }
    } finally {
      await call("close_binary", {});
    }
  },
);

cliTest(
  "keeps Android vbmeta parser refusal kinds and recovers through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-android-vbmeta-mcp-refusals-",
    );
    const call = await cli.sharedMcpCall!();
    try {
      for (const fixture of androidVbmetaRefusals()) {
        const path = join(root, `${fixture.name}.img`);
        await writeFile(path, fixture.bytes);
        const opened = await call("open_binary", { path });
        expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
        const { error } = parseMcpToolError(await call("inspect_artifact", {}));
        const expected = {
          code: fixture.code,
          category: fixture.category,
          details: {
            operation: "inspect_artifact",
            ...(fixture.kind === "limit"
              ? { reason: "limit" }
              : { failure_kind: fixture.kind, format: "android-vbmeta" }),
          },
        };
        expect(error, fixture.name).toMatchObject(expected);
        const cliRejected = await cli.run({
          arguments: ["inspect-artifact", path, "--json"],
        });
        expect(
          cliRejected.exitCode,
          cliRejected.stdout + cliRejected.stderr,
        ).toBe(1);
        const { error: _label, ...cliFacts } = cliRejected.json as Record<
          string,
          unknown
        >;
        expectAdapterErrorParity(error, cliFacts, "inspect_artifact");
        expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
        expect((await call("close_binary", {})).isError).not.toBe(true);
      }
      const path = join(root, "valid.img");
      await writeFile(path, sampleAndroidVbmeta());
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      expect((await call("inspect_artifact", {})).isError).not.toBe(true);
    } finally {
      await call("close_binary", {});
    }
  },
);

cliTest(
  "refuses descriptors past the default count and admits them on retry through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-android-vbmeta-mcp-descriptors-",
    );
    const path = join(root, "vbmeta.img");
    const bytes = androidVbmetaDescriptorCountOverflow();
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    try {
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      const { error } = parseMcpToolError(await call("inspect_artifact", {}));
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          reason: "limit",
          reader_limit: {
            parameter: "artifact_limits.android_vbmeta.descriptor_count",
            effective_value:
              DEFAULT_ANDROID_VBMETA_READER_LIMITS.descriptor_count,
            unit: "count",
            required_value: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
            can_increase: true,
            update_mode: "parameter",
          },
        },
      });
      const cliRefused = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(cliRefused.exitCode, cliRefused.stdout + cliRefused.stderr).toBe(
        1,
      );
      const { error: _label, ...cliFacts } = cliRefused.json as Record<
        string,
        unknown
      >;
      expectAdapterErrorParity(error, cliFacts, "inspect_artifact");
      const selected = {
        android_vbmeta: {
          descriptor_count: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
        },
      };
      const reply = await call("inspect_artifact", {
        detail: "summary",
        artifact_limits: selected,
      });
      expect(reply.isError, JSON.stringify(reply).slice(0, 2000)).not.toBe(
        true,
      );
      const summaryRoot = summaryRootMetadata(reply.structuredContent);
      expect(summaryRoot).toMatchObject({
        descriptor_count: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
        unknown_count: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
        descriptor_failure: null,
      });
      const cliAdmitted = await cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--detail",
          "summary",
          "--evidence_output",
          join(root, "overflow-evidence.json"),
          "--artifact-limits",
          JSON.stringify(selected),
          "--json",
        ],
      });
      expect(
        cliAdmitted.exitCode,
        cliAdmitted.stdout + cliAdmitted.stderr,
      ).toBe(0);
      const cliAdmittedEvidence = z
        .object({ summary: z.unknown() })
        .parse(cliAdmitted.json).summary;
      expect(summaryRootMetadata(cliAdmittedEvidence)).toEqual(summaryRoot);
      expect((await readFile(path)).equals(bytes)).toBe(true);
    } finally {
      await call("close_binary", {});
    }
  },
);

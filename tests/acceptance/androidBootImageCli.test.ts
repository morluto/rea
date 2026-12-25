import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import {
  androidBootImageRefusals,
  appendAvbFooter,
  buildBootImage,
  buildVendorBootImage,
  osVersionRaw,
} from "../fixtures/androidBootImage.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";

cliTest(
  "inspects and extracts a vendor_boot image through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-boot-cli-");
    const platform = Buffer.from("platform-bytes");
    const recovery = Buffer.from("recovery-bytes");
    const dtb = Buffer.from("vendor-dtb");
    const bootconfig = Buffer.from("androidboot.hardware=test\n");
    const source = join(root, "vendor_boot.img");
    const callerPath = `${root}/./vendor_boot.img`;
    await writeFile(
      source,
      buildVendorBootImage({
        version: 4,
        name: "board",
        cmdline: "console=tty0",
        ramdisks: [
          { name: "platform", type: 1, bytes: platform },
          { name: "recovery", type: 2, bytes: recovery },
        ],
        dtb,
        bootconfig,
      }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", callerPath, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const evidence = parseEvidence(inspected.json);
    expect(evidence.caller_input_path).toBe(callerPath);
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe("android-boot-image");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-boot-image",
      image_kind: "vendor-boot",
      magic: "VNDRBOOT",
      header_version: 4,
      name: "board",
      command_line: "console=tty0",
      vendor_ramdisk_table_entry_count: 2,
      component_count: 4,
    });
    const extracted = await cli.run({
      arguments: ["extract-artifact", callerPath, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const extractedEvidence = parseEvidence(extracted.json);
    expect(extractedEvidence.caller_input_path).toBe(callerPath);
    const result = artifactExtractionResultSchema.parse(
      extractedEvidence.normalized_result,
    );
    expect(result.containment_verified).toBe(true);
    expect(
      (
        await readFile(join(result.output_root, "vendor_ramdisk/platform"))
      ).equals(platform),
    ).toBe(true);
    expect(
      (
        await readFile(join(result.output_root, "vendor_ramdisk/recovery"))
      ).equals(recovery),
    ).toBe(true);
    expect((await readFile(join(result.output_root, "dtb"))).equals(dtb)).toBe(
      true,
    );
    expect(
      (await readFile(join(result.output_root, "bootconfig"))).equals(
        bootconfig,
      ),
    ).toBe(true);
  },
);

cliTest(
  "preserves Android image refusals across CLI and MCP and recovers the MCP session",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-boot-refusals-");
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
    });
    try {
      for (const fixture of androidBootImageRefusals()) {
        const path = join(root, `${fixture.name}.img`);
        await writeFile(path, fixture.bytes);
        const expected = {
          code: fixture.code,
          category: fixture.category,
          details: {
            operation: "inspect_artifact",
            path,
            failure_kind: fixture.kind,
            format: fixture.format,
          },
        };
        const result = await cli.run({
          arguments: ["inspect-artifact", path, "--json"],
        });
        expect(result.exitCode, result.stdout + result.stderr).toBe(1);
        expect(result.json).toMatchObject(expected);
        expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
        const opened = await call("open_binary", { path });
        expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
        const { error } = parseMcpToolError(await call("inspect_artifact", {}));
        expect(error).toMatchObject(expected);
        expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
        expect((await call("close_binary", {})).isError).not.toBe(true);
      }
      const path = join(root, "valid.img");
      await writeFile(path, buildBootImage({ version: 0 }));
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      expect((await call("inspect_artifact", {})).isError).not.toBe(true);
    } finally {
      await call("close_binary", {});
    }
  },
);

cliTest(
  "reports all undecoded vendor boot regions through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-boot-coverage-");
    const path = join(root, "vendor_boot.img");
    const bytes = appendAvbFooter(
      buildVendorBootImage({
        version: 4,
        headerSize: 4096,
        entrySize: 124,
        ramdisks: [{ name: "one", bytes: Buffer.from("ramdisk") }],
      }),
    );
    bytes[bytes.length - 1] = 1;
    await writeFile(path, bytes);
    const run = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(run.json).normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    const call = await cli.sharedMcpCall!();
    expect((await call("open_binary", { path })).isError).not.toBe(true);
    try {
      const reply = evidenceResult(
        await call("inspect_artifact", {}),
        artifactInspectionResultSchema,
      );
      const inventory = reply.substeps[0]!.evidence.normalized_result;
      for (const result of [graph, inventory]) {
        expect(result.coverage.status).toBe("unknown");
        expect(result.limitations).toEqual(
          expect.arrayContaining([
            expect.stringContaining("Header bytes after the v4 structure"),
            expect.stringContaining("longer than the 108-byte v4 structure"),
            expect.stringContaining(
              `AVB footer reserved bytes, the first at offset ${String(bytes.length - 1)}`,
            ),
          ]),
        );
        expect(result.occurrences).toContainEqual(
          expect.objectContaining({ logical_path: "vendor_ramdisk/one" }),
        );
      }
    } finally {
      await call("close_binary", {});
    }
  },
);

cliTest(
  "retains Android boot image facts through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-boot-mcp-");
    const path = join(root, "boot.img");
    const kernel = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
    const ramdisk = Buffer.from([0x1f, 0x8b, 0x08, 0, 0x61]);
    const signature = Buffer.from("boot-signature");
    const image = buildBootImage({
      version: 4,
      kernel,
      ramdisk,
      signature,
      cmdline: "console=tty0",
      osVersion: osVersionRaw(13, 0, 0, 2024, 11),
    });
    const bytes = appendAvbFooter(image);
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    let outputRoot: string | undefined;
    try {
      const opened = await call("open_binary", { path });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      expect(opened.structuredContent).toMatchObject({
        result: {
          kind: "archive",
          format: "android-boot-image",
          architecture: null,
        },
      });
      const reply = await call("inspect_artifact", {});
      const inspection = evidenceResult(reply, artifactInspectionResultSchema);
      const inventory = inspection.substeps[0]!.evidence.normalized_result;
      expect(inventory.coverage.status).toBe("complete");
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: ".",
          format_metadata: expect.objectContaining({
            kind: "android-boot-image",
            header_version: 4,
            os_version: "13.0.0",
            security_patch_level: "2024-11",
            command_line: "console=tty0",
            signature_size: signature.length,
            avb_footer_present: true,
            avb_footer_size: 64,
          }),
        }),
      );
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "ramdisk",
          format_metadata: expect.objectContaining({ compression: "gzip" }),
          source_location: { offset: 8192, length: ramdisk.length },
        }),
      );
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "signature",
          source_location: { offset: 12288, length: signature.length },
        }),
      );
      expect(inventory.nodes).toContainEqual(
        expect.objectContaining({
          sha256: createHash("sha256").update(ramdisk).digest("hex"),
        }),
      );
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect(result.containment_verified).toBe(true);
      expect(result.cleanup).toMatchObject({
        verified: true,
        residual_paths: [],
      });
      expect((await readFile(join(outputRoot, "kernel"))).equals(kernel)).toBe(
        true,
      );
      expect(
        (await readFile(join(outputRoot, "ramdisk"))).equals(ramdisk),
      ).toBe(true);
      expect(
        (await readFile(join(outputRoot, "signature"))).equals(signature),
      ).toBe(true);
      expect((await readFile(path)).equals(bytes)).toBe(true);
      await call("close_binary", {});

      const cliRun = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(cliRun.exitCode, cliRun.stdout + cliRun.stderr).toBe(0);
      const cliInspection = artifactInspectionResultSchema.parse(
        parseEvidence(cliRun.json).normalized_result,
      );
      const cliGraph = artifactInventoryResultSchema.parse(
        cliInspection.substeps[0]?.evidence.normalized_result,
      );
      expect(cliGraph.manifest.root_format).toBe("android-boot-image");
      expect(cliGraph.coverage.status).toBe(inventory.coverage.status);
      expect(
        cliGraph.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      ).toEqual(
        inventory.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
      const occurrenceFacts = (graph: typeof cliGraph | typeof inventory) =>
        graph.occurrences
          .map(
            ({
              logical_path,
              artifact_format,
              hash_status,
              source_location,
              format_metadata,
            }) => ({
              logical_path,
              artifact_format,
              hash_status,
              source_location,
              format_metadata,
            }),
          )
          .toSorted((left, right) =>
            left.logical_path.localeCompare(right.logical_path),
          );
      expect(occurrenceFacts(cliGraph)).toEqual(occurrenceFacts(inventory));
      expect(
        cliGraph.occurrences.find((row) => row.logical_path === "ramdisk")
          ?.format_metadata,
      ).toMatchObject({ compression: "gzip" });
      expect(
        cliGraph.occurrences.find((row) => row.logical_path === "signature")
          ?.source_location,
      ).toEqual({ offset: 12288, length: signature.length });
      expect(cliGraph.nodes).toContainEqual(
        expect.objectContaining({
          sha256: createHash("sha256").update(ramdisk).digest("hex"),
        }),
      );
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);

cliTest(
  "reports truncated Android boot headers and components with byte extents",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-boot-cli-short-");
    const page = 2048;
    const components = buildBootImage({
      version: 0,
      kernel: Buffer.alloc(3000, 1),
      ramdisk: Buffer.alloc(3000, 2),
    });
    const dataEnd = page + 4096 + 3000;
    const cases = [
      {
        name: "header",
        bytes: components.subarray(0, 100),
        offset: 0,
        field: "header",
        available: 100,
        required: 1632,
      },
      {
        name: "header-page",
        bytes: buildBootImage({
          version: 0,
          kernel: Buffer.alloc(0),
          ramdisk: Buffer.alloc(0),
        }).subarray(0, page - 1),
        offset: 0,
        field: "header",
        available: page - 1,
        required: page,
      },
      {
        name: "components",
        bytes: components.subarray(0, dataEnd - 100),
        offset: page,
        field: "components",
        available: dataEnd - 100 - page,
        required: dataEnd - page,
      },
    ] as const;
    for (const { name, bytes, offset, field, available, required } of cases) {
      const source = join(root, `${name}.img`);
      await writeFile(source, bytes);
      const reply = await cli.run({
        arguments: ["inspect-artifact", source, "--json"],
      });
      expect(reply.exitCode, reply.stdout + reply.stderr).toBe(1);
      expect(reply.json).toMatchObject({
        code: "unsupported_target",
        category: "unsupported_target",
        retry_class: "never",
        details: {
          operation: "inspect_artifact",
          path: source,
          failure_kind: "truncated",
          format: "android-boot-image",
          offset,
          field,
          available_bytes: available,
          required_bytes: required,
        },
      });
    }
  },
);

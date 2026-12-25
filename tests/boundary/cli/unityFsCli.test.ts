import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { evidenceResult } from "../../support/mcp/toolResult.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { buildUnityFs } from "../../fixtures/unityfs.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.for([
  [8, 34],
  [20, 41],
  [51, 52],
] as const)(
  "reports a %i-byte UnityFS header as truncated through CLI and MCP",
  async ([availableBytes, requiredBytes], { cli }) => {
    const root = await createTestTempDirectory("rea-unity-truncated-");
    const path = join(root, "bundle");
    const bytes = buildUnityFs([{ path: "payload.txt", data: "x" }]).subarray(
      0,
      availableBytes,
    );
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_artifact",
        path,
        failure_kind: "truncated",
        format: "unityfs",
        offset: 0,
        field: "header",
        available_bytes: availableBytes,
        required_bytes: requiredBytes,
      },
    });
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    expect((await call("open_binary", { path })).isError).not.toBe(true);
    const { error } = parseMcpToolError(await call("inspect_artifact", {}));
    const { error: _label, ...cliFacts } = result.json as Record<
      string,
      unknown
    >;
    expectAdapterErrorParity(error, cliFacts, "inspect_artifact");
    await call("close_binary", {});
  },
);

cliTest.for([
  "fixed header",
  "header padding",
  "directory",
  "payload",
] as const)(
  "rejects a UnityFS declaration excluding its %s",
  async (boundary, { cli }) => {
    const root = await createTestTempDirectory("rea-unity-extent-");
    const path = join(root, "bundle");
    const bytes = buildUnityFs([{ path: "payload.txt", data: "ORIGINAL" }], {
      blockCompression: 0,
      blocksInfoCompression: 0,
    });
    const declaredSize = {
      "fixed header": 16,
      "header padding": 63,
      directory: 64 + bytes.readUInt32BE(40) - 1,
      payload: bytes.length - 1,
    }[boundary]!;
    bytes.writeBigUInt64BE(BigInt(declaredSize), 32);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: { path, failure_kind: "malformed", format: "unityfs" },
    });
  },
);

cliTest.for([false, true])(
  "keeps the declared UnityFS inventory and payload with an appended replacement directory (footer: %s)",
  async (blocksInfoAtEnd, { cli }) => {
    const root = await createTestTempDirectory("rea-unity-trailer-");
    const path = join(root, "bundle");
    const payload = Buffer.from("ORIGINAL");
    const options = {
      blocksInfoAtEnd,
      blockCompression: 0,
      blocksInfoCompression: 0,
    };
    const original = buildUnityFs(
      [{ path: "payload.txt", data: payload }],
      options,
    );
    const replacement = buildUnityFs([{ path: "outside.txt", data: payload }], {
      ...options,
      blocksInfoAtEnd: true,
    });
    const directory = replacement.subarray(
      replacement.length - replacement.readUInt32BE(40),
    );
    await writeFile(path, Buffer.concat([original, directory]));
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const inventory = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    ).substeps[0]!.evidence.normalized_result;
    expect(inventory.occurrences.map((entry) => entry.logical_path)).toEqual([
      ".",
      "payload.txt",
    ]);
    expect(inventory.occurrences[0]!.format_metadata).toMatchObject({
      declared_size: original.length,
    });
    expect(inventory.coverage.status).toBe("unknown");
    expect(inventory.limitations).toContain(
      `${String(directory.length)} byte(s) after the declared UnityFS bundle, starting at offset ${String(original.length)}, were not exposed as entries.`,
    );
    const outputRoot = join(root, "extracted");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        outputRoot,
        "--json",
      ],
    });
    expect(extracted.exitCode, extracted.stderr).toBe(0);
    expect(
      (await readFile(join(outputRoot, "payload.txt"))).equals(payload),
    ).toBe(true);
  },
);

cliTest(
  "inspects and extracts UnityFS with virtual coordinates and retained unavailable members",
  async ({ cli, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-unity-cli-");
    const path = join(root, "bundle");
    const payload = Buffer.from("serialized bytes");
    await writeFile(
      path,
      buildUnityFs([{ path: "data..bin", data: payload, flags: 4 }]),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "data..bin",
        source_location: null,
        hash_status: "verified",
        format_metadata: {
          kind: "unityfs-entry",
          index: 0,
          source_path: "data..bin",
          declared_offset: 0,
          flags: 4,
        },
      }),
    );
    expect(inventory.nodes).toContainEqual(
      expect.objectContaining({
        sha256: createHash("sha256").update(payload).digest("hex"),
      }),
    );
    const extracted = await cli.run({
      arguments: ["extract-artifact", path, "--json"],
    });
    expect(extracted.exitCode, extracted.stderr).toBe(0);
    const output = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    onTestFinished(() =>
      rm(output.output_root, { recursive: true, force: true }),
    );
    expect(
      (await readFile(join(output.output_root, "data..bin"))).equals(payload),
    ).toBe(true);

    await writeFile(
      path,
      buildUnityFs([{ path: "CAB-lzma", data: payload }], {
        blockCompression: 1,
      }),
    );
    const lzma = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(lzma.exitCode, lzma.stderr).toBe(0);
    const lzmaInventory = artifactInspectionResultSchema.parse(
      parseEvidence(lzma.json).normalized_result,
    ).substeps[0]!.evidence.normalized_result;
    expect(lzmaInventory.coverage).toMatchObject({ status: "complete" });
    expect(lzmaInventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "CAB-lzma",
        hash_status: "verified",
      }),
    );
    expect(lzmaInventory.nodes).toContainEqual(
      expect.objectContaining({
        sha256: createHash("sha256").update(payload).digest("hex"),
      }),
    );
  },
);

cliTest(
  "keeps an unsafe declared uint64 size unknown in desktop header facts",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-desktop-");
    await mkdir(join(root, "assets"));
    const bytes = buildUnityFs([{ path: "CAB", data: "bytes" }]);
    bytes.writeBigUInt64BE(2n ** 53n + 1n, 32);
    await writeFile(join(root, "assets", "content.bundle"), bytes);
    const result = await cli.run({
      arguments: ["inspect-desktop-application", root, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(parseEvidence(result.json).normalized_result).toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({
          path: "assets/content.bundle",
          ranges: [{ offset: 0, bytes: 64, sha256: expect.any(String) }],
          facts: expect.arrayContaining([
            expect.objectContaining({
              kind: "unityfs-header",
              value: expect.objectContaining({ declared_size: null }),
            }),
          ]),
        }),
      ]),
    });
  },
);

cliTest(
  "retains the same UnityFS header facts when the version strings extend past the desktop prefix",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-desktop-header-");
    const assets = join(root, "assets");
    await mkdir(assets);
    const engineVersion = "2022.3.1f1";
    const bytes = buildUnityFs([{ path: "CAB", data: Buffer.alloc(3_000) }], {
      playerVersion: "game-player-build-" + "x".repeat(72),
      engineVersion,
      blockCompression: 0,
    });
    const path = join(assets, "content.bundle");
    await writeFile(path, bytes);
    const inventory = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inventory.exitCode, inventory.stderr).toBe(0);
    const artifact = artifactInspectionResultSchema.parse(
      parseEvidence(inventory.json).normalized_result,
    ).substeps[0]!.evidence.normalized_result;
    const facts = {
      format_version: 8,
      engine_version: engineVersion,
      declared_size: bytes.length,
    };
    expect(artifact.occurrences[0]!.format_metadata).toMatchObject(facts);

    const scan = await cli.run({
      arguments: ["inspect-desktop-application", root, "--json"],
    });
    expect(scan.exitCode, scan.stderr).toBe(0);
    expect(parseEvidence(scan.json).normalized_result).toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({
          path: "assets/content.bundle",
          facts: expect.arrayContaining([
            expect.objectContaining({
              kind: "unityfs-header",
              value: expect.objectContaining(facts),
            }),
          ]),
          ranges: expect.arrayContaining([
            expect.objectContaining({ offset: 0, bytes: 64 }),
            expect.objectContaining({ offset: 64, bytes: 2_016 }),
          ]),
        }),
      ]),
    });
  },
);

cliTest(
  "retains UnityFS facts and unsupported content through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-unity-mcp-");
    const path = join(root, "bundle");
    const payload = Buffer.from("serialized bytes");
    const inspectThroughCli = async () => {
      const cliRun = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(cliRun.exitCode, cliRun.stdout + cliRun.stderr).toBe(0);
      const graph = artifactInspectionResultSchema.parse(
        parseEvidence(cliRun.json).normalized_result,
      ).substeps[0]!.evidence.normalized_result;
      const rootRow = graph.occurrences?.find(
        (row) => row.logical_path === ".",
      );
      return {
        coverage: graph.coverage,
        rootMetadata: rootRow?.format_metadata,
      };
    };
    let outputRoot: string | undefined;
    try {
      const call = await cli.sharedMcpCall!();
      await writeFile(path, buildUnityFs([{ path: "CAB", data: payload }]));
      expect((await call("open_binary", { path })).isError).not.toBe(true);
      const reply = await call("inspect_artifact", {});
      const inspection = evidenceResult(reply, artifactInspectionResultSchema);
      const facts = inspection.substeps[0]!.evidence.normalized_result;
      expect(facts.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "CAB",
          hash_status: "verified",
          source_location: null,
        }),
      );
      const cliFacts = await inspectThroughCli();
      expect(cliFacts.coverage).toEqual(facts.coverage);
      expect(cliFacts.rootMetadata).toEqual(
        facts.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
      const extracted = await call("extract_artifact", {});
      const result = evidenceResult(extracted, artifactExtractionResultSchema);
      outputRoot = result.output_root;
      expect((await readFile(join(outputRoot, "CAB"))).equals(payload)).toBe(
        true,
      );
      await call("close_binary", {});
      await writeFile(
        path,
        buildUnityFs([{ path: "CAB", data: payload }], {
          engineVersion: "0.0.0",
          flags: 0x243,
        }),
      );
      await call("open_binary", { path });
      const unknownReply = await call("inspect_artifact", {});
      const unknown = evidenceResult(
        unknownReply,
        artifactInspectionResultSchema,
      ).substeps[0]!.evidence.normalized_result;
      expect(unknown.coverage).toMatchObject({ status: "unknown" });
      expect(unknown.occurrences).toMatchObject([
        {
          format_metadata: {
            directory_status: "unsupported-layout",
            block_count: null,
            data_start: null,
          },
        },
      ]);
      const cliUnknown = await inspectThroughCli();
      expect(cliUnknown.coverage).toEqual(unknown.coverage);
      expect(cliUnknown.rootMetadata).toEqual(
        unknown.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
      const refusedOutput = join(root, "unsupported-output");
      const refused = await call("extract_artifact", {
        output_root: refusedOutput,
      });
      expect(parseMcpToolError(refused).error).toMatchObject({
        code: "unsupported_target",
        details: { operation: "extract_artifact", path },
      });
      await expect(lstat(refusedOutput)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await call("close_binary", {});
      await writeFile(
        path,
        buildUnityFs([{ path: "CAB-lzma", data: payload }], {
          blockCompression: 1,
        }),
      );
      await call("open_binary", { path });
      const lzmaReply = await call("inspect_artifact", {});
      const lzma = evidenceResult(lzmaReply, artifactInspectionResultSchema)
        .substeps[0]!.evidence.normalized_result;
      expect(lzma.coverage).toMatchObject({ status: "complete" });
      expect(lzma.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "CAB-lzma",
          hash_status: "verified",
        }),
      );
      await call("close_binary", {});
      const cliLzma = await inspectThroughCli();
      expect(cliLzma.coverage).toEqual(lzma.coverage);
      expect(cliLzma.rootMetadata).toEqual(
        lzma.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      );
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  },
);

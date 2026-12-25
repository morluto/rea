import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import { expect, onTestFinished } from "vitest";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { callOk } from "../support/mcp/toolResult.js";
import { riffXma2Fixture } from "../../src/artifacts/mediaAsset/mediaAsset.fixture.js";

cliTest.for([
  {
    bytes: Buffer.from("RIFF", "latin1"),
    location: { offset: 0, available_bytes: 4, required_bytes: 12 },
  },
  {
    bytes: riffXma2Fixture().subarray(0, 16),
    location: {
      offset: 12,
      field: "fmt chunk header",
      available_bytes: 4,
      required_bytes: 8,
    },
  },
])(
  "uses the selected XMA filename to diagnose a short RIFF header through CLI and MCP",
  async ({ bytes, location }, { cli }) => {
    const root = await createTestTempDirectory("rea-selected-xma-cli-");
    const named = join(root, "short.XMA2");
    const generic = join(root, "short.wav");
    await writeFile(named, bytes);
    await writeFile(generic, bytes);
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_artifact",
        path: named,
        failure_kind: "truncated",
        format: "riff-xma2",
        ...location,
      },
    };
    const inspect = (path: string) =>
      cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
    const namedResult = await inspect(named);
    expect(namedResult.exitCode, namedResult.stderr).toBe(1);
    expect(namedResult.json).toMatchObject(expected);
    const genericResult = await inspect(generic);
    expect(genericResult.exitCode, genericResult.stderr).toBe(1);
    expect(genericResult.json).toMatchObject({
      code: "target_unavailable",
      details: { path: generic, constraint: "file_format_rejected" },
    });

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: named });
    const reply = await call("inspect_artifact", {});
    expect(reply.isError).toBe(true);
    expect(parseMcpToolError(reply).error).toMatchObject(expected);
  },
);

cliTest(
  "leaves out-of-order Git LFS extensions to ordinary format detection",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-lfs-order-");
    const path = join(root, "texture.ktx2");
    const oid = `sha256:${"a".repeat(64)}`;
    await writeFile(
      path,
      `version https://git-lfs.github.com/spec/v1\next-2-a ${oid}\next-1-b ${oid}\noid ${oid}\nsize 261536\n`,
    );
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    const call = await cli.sharedMcpCall!();
    const reply = await call("inspect_artifact", { path });
    for (const error of [result.json, parseMcpToolError(reply).error]) {
      expect(error).toMatchObject({
        code: "target_unavailable",
        details: { path, constraint: "file_format_rejected" },
      });
      expect(error).not.toHaveProperty("details.diagnostics.git_lfs");
      expect(error).not.toMatchObject({
        remediation: { action: expect.stringContaining("materialized file") },
      });
    }
  },
);

cliTest.for([
  "https://git-lfs.github.com/spec/v1",
  "https://hawser.github.com/spec/v1",
  "http://git-media.io/v/2",
])(
  "reports Git LFS pointer version %s at the artifact inspection boundary",
  async (version, { cli }) => {
    const root = await createTestTempDirectory("rea-lfs-pointer-cli-");
    const path = join(root, "texture.ktx2");
    const oid = `sha256:${"a".repeat(64)}`;
    await writeFile(path, `version ${version}\noid ${oid}\nsize 261536\n`);
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      details: {
        diagnostics: { git_lfs: { oid, size_bytes: "261536" } },
      },
      remediation: { action: expect.stringContaining("materialized file") },
    });
  },
);

cliTest
  .skipIf(process.platform === "win32")
  .for(["content-addressed-archive", "stored.ipa"])(
  "public APK aliases retain package selection through inspection, projection and extraction from %s",
  async (storedName, { cli }) => {
    const root = await createTestTempDirectory("rea-selected-apk-cli-");
    const stored = join(root, storedName);
    const selected = join(root, "selected.apk");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(
      "AndroidManifest.xml",
      new TextReader(
        '<manifest package="example.fixture"><application /></manifest>',
      ),
    );
    await writer.add("payload.txt", new TextReader("same packed bytes"));
    await writeFile(stored, await writer.close());
    await symlink(stored, selected);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", selected, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspectedEvidence = parseEvidence(inspected.json);
    expect(inspectedEvidence.subject?.local_path).toBe(selected);
    const inspection = artifactInspectionResultSchema.parse(
      inspectedEvidence.normalized_result,
    );
    const inventoryEvidence = inspection.substeps.find(
      ({ operation }) => operation === "inventory_artifact",
    )?.evidence;
    if (inventoryEvidence === undefined)
      throw new Error("Missing inventory Evidence");
    expect(
      artifactInventoryResultSchema.parse(inventoryEvidence.normalized_result)
        .manifest.root_format,
    ).toBe("apk");
    const projection = await cli.run({
      arguments: [
        "project-android-application-graph",
        JSON.stringify({ inventory_evidence: [inventoryEvidence] }),
        "--json",
      ],
    });
    expect(projection.exitCode, projection.stdout + projection.stderr).toBe(0);
    expect(fileIdentity(parseEvidence(projection.json).subject).format).toBe(
      "apk",
    );
    const extracted = await cli.run({
      arguments: ["extract-artifact", selected, "--json"],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const extractedEvidence = parseEvidence(extracted.json);
    expect(extractedEvidence.subject?.local_path).toBe(selected);
    const result = artifactExtractionResultSchema.parse(
      extractedEvidence.normalized_result,
    );
    onTestFinished(() =>
      rm(result.output_root, { recursive: true, force: true }),
    );
    expect(result.manifest.root_format).toBe("apk");
    expect(
      await readFile(join(result.output_root, "payload.txt"), "utf8"),
    ).toBe("same packed bytes");
  },
);

cliTest(
  "uses the selected MBN filename to qualify a short legacy header",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-selected-mbn-cli-");
    const named = join(root, "short.MBN");
    const unknown = join(root, "opaque.bin");
    const bytes = Buffer.alloc(12);
    bytes.writeUInt32LE(21, 0);
    bytes.writeUInt32LE(3, 4);
    await writeFile(named, bytes);
    await writeFile(unknown, bytes);
    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_artifact",
        path: named,
        failure_kind: "truncated",
        format: "qualcomm-mbn",
        offset: 0,
        field: "header",
        available_bytes: 12,
        required_bytes: 40,
      },
    };
    const namedResult = await cli.run({
      arguments: ["inspect-artifact", named, "--json"],
    });
    expect(namedResult.exitCode, namedResult.stderr).toBe(1);
    expect(namedResult.json).toMatchObject(expected);
    const genericResult = await cli.run({
      arguments: ["inspect-artifact", unknown, "--json"],
    });
    expect(
      genericResult.exitCode,
      genericResult.stdout + genericResult.stderr,
    ).toBe(1);
    expect(genericResult.json).toMatchObject({
      code: "target_unavailable",
      category: "unsupported_target",
      details: { path: unknown, constraint: "file_format_rejected" },
    });

    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path: named });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const refused = await call("inspect_artifact", {});
    expect(refused.isError).toBe(true);
    expect(parseMcpToolError(refused).error).toMatchObject(expected);
  },
);

cliTest(
  "keeps content identity and format stable across short MBN archive aliases",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-mbn-archive-aliases-");
    const bytes = Buffer.alloc(12);
    bytes.writeUInt32LE(21, 0);
    bytes.writeUInt32LE(3, 4);
    for (const names of [
      ["short.mbn", "opaque.bin"],
      ["opaque.bin", "short.mbn"],
    ] as const) {
      const path = join(root, names[0] + ".zip");
      const writer = new ZipWriter(new Uint8ArrayWriter());
      for (const name of names)
        await writer.add(name, new Uint8ArrayReader(bytes));
      await writeFile(path, await writer.close());

      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inspection = artifactInspectionResultSchema.parse(
        parseEvidence(result.json).normalized_result,
      );
      const inventory = artifactInventoryResultSchema.parse(
        inspection.substeps.find(
          ({ operation }) => operation === "inventory_artifact",
        )?.evidence.normalized_result,
      );
      const occurrences = names.map((name) =>
        inventory.occurrences.find(({ logical_path }) => logical_path === name),
      );
      for (const occurrence of occurrences)
        expect(occurrence).toMatchObject({ artifact_format: "file" });
      const id = occurrences[0]?.artifact_id;
      expect(id).toEqual(expect.any(String));
      expect(occurrences[1]?.artifact_id).toBe(id);
      expect(
        inventory.nodes.find(({ artifact_id }) => artifact_id === id),
      ).toMatchObject({ format: "file" });
    }
  },
);

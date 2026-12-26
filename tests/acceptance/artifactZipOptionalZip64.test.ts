import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { optionalZip64Archive } from "../fixtures/optionalZip64.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "inspects and extracts optional ZIP64 with a split-disk marker in its comment through CLI and MCP without changing source identity",
  async ({ cli }) => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
    await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
    const comment = Buffer.alloc(22);
    comment.writeUInt32LE(0x06054b50);
    comment.writeUInt16LE(1, 4);
    comment.writeUInt32LE(0xffffffff, 12);
    const { bytes } = optionalZip64Archive(await writer.close(), {
      firstRecordBytes: 76,
      comment,
    });
    const original = Buffer.from(bytes);
    const root = await createTestTempDirectory("rea-optional-zip64-cli-");
    const path = join(root, "sample.zip");
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    try {
      const inspected = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
      const inspectedMcp = await call("inspect_artifact", {
        detail: "complete",
      });
      expect(inspectedMcp.isError, JSON.stringify(inspectedMcp)).not.toBe(true);
      for (const evidence of [
        parseEvidence(inspected.json),
        parseEvidence(inspectedMcp.structuredContent),
      ]) {
        const inspection = artifactInspectionResultSchema.parse(
          evidence.normalized_result,
        );
        expect(inspection.subject.root_sha256).toBe(
          createHash("sha256").update(original).digest("hex"),
        );
        const inventory = artifactInventoryResultSchema.parse(
          inspection.substeps[0]?.evidence.normalized_result,
        );
        expect(
          inventory.occurrences.map(({ logical_path, hash_status }) => [
            logical_path,
            hash_status,
          ]),
        ).toEqual([
          [".", "verified"],
          ["a.txt", "verified"],
          ["b.txt", "verified"],
        ]);
        expect(
          inventory.nodes
            .filter(({ size }) => size === 6)
            .map(({ sha256 }) => sha256)
            .sort(),
        ).toEqual(
          ["alpha\n", "bravo\n"]
            .map((text) => createHash("sha256").update(text).digest("hex"))
            .sort(),
        );
      }
      const extracted = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--output-root",
          join(root, "cli-output"),
          "--json",
        ],
      });
      expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
      const extractedMcp = await call("extract_artifact", {
        output_root: join(root, "mcp-output"),
      });
      expect(extractedMcp.isError, JSON.stringify(extractedMcp)).not.toBe(true);
      for (const evidence of [
        parseEvidence(extracted.json),
        parseEvidence(extractedMcp.structuredContent),
      ]) {
        const extraction = artifactExtractionResultSchema.parse(
          evidence.normalized_result,
        );
        expect(
          extraction.artifacts.map(({ relative_path }) => relative_path),
        ).toEqual(["a.txt", "b.txt"]);
        expect(
          await readFile(join(extraction.output_root, "a.txt"), "utf8"),
        ).toBe("alpha\n");
        expect(
          await readFile(join(extraction.output_root, "b.txt"), "utf8"),
        ).toBe("bravo\n");
      }
      expect(Buffer.compare(await readFile(path), original)).toBe(0);
    } finally {
      expect((await call("close_binary", {})).isError).not.toBe(true);
    }
  },
);

cliTest(
  "distinguishes a cut empty ZIP64 footer from an impossible record size through CLI and MCP",
  async ({ cli }) => {
    const writer = new ZipWriter(new Uint8ArrayWriter());
    const { bytes } = optionalZip64Archive(await writer.close());
    expect(bytes).toHaveLength(98);
    const root = await createTestTempDirectory("rea-empty-zip64-");
    const call = await cli.sharedMcpCall!();
    const inspect = async (name: string, data: Buffer) => {
      const path = join(root, name);
      await writeFile(path, data);
      const output = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(output.exitCode, output.stderr).toBe(1);
      const { error } = parseMcpToolError(
        await call("inspect_artifact", { path }),
      );
      expect(output.json).toMatchObject({
        code: error.code,
        category: error.category,
        retry_class: error.retry_class,
      });
      expect(output.json).toHaveProperty("details", error.details);
      expect(error).toMatchObject({
        code: "unsupported_target",
        details: { format: "zip" },
      });
      return error.details;
    };
    expect(await inspect("cut.zip", bytes.subarray(0, -1))).toMatchObject({
      failure_kind: "truncated",
      offset: 0,
      field: "directory",
      available_bytes: 97,
      required_bytes: 98,
    });
    const invalid = Buffer.from(bytes.subarray(0, 56));
    invalid.writeBigUInt64LE(43n, 4);
    const details = await inspect("invalid.zip", invalid);
    expect(details).toMatchObject({ failure_kind: "malformed" });
    expect(details).not.toHaveProperty("required_bytes");
  },
);

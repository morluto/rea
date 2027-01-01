import { sha256 as digest } from "../support/sha256.js";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { advertisedMcpToolSchemas } from "../fixtures/advertisedMcpTool.js";
import { artifactOccurrenceAt } from "../fixtures/artifactEvidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const setup = async (cli: TestCli) => {
  const root = await createTestTempDirectory(
    "rea-public-extraction-selection-",
  );
  const path = join(root, "fixture.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("lib/selected.so", new TextReader("native fixture"));
  await writer.add("lib/other.so", new TextReader("other architecture"));
  await writer.add("res/2f.xml", new TextReader("lower"));
  await writer.add("res/2F.xml", new TextReader("upper"));
  const bytes = await writer.close();
  await writeFile(path, bytes);
  const run = async (command: string, flags: readonly string[] = []) => {
    const output = await cli.run({
      arguments: [command, path, ...flags, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    return parseEvidence(output.json);
  };
  const inspected = artifactInspectionResultSchema.parse(
    (await run("inspect-artifact")).normalized_result,
  );
  const inventoryEvidence = inspected.substeps.find(
    ({ evidence }) => evidence.operation === "inventory_artifact",
  )?.evidence;
  if (inventoryEvidence === undefined)
    throw new Error("Missing inventory Evidence");
  const inventory = artifactInventoryResultSchema.parse(
    inventoryEvidence.normalized_result,
  );
  const occurrence = (path: string) =>
    artifactOccurrenceAt(inventory, path).occurrence_id;
  return { root, path, bytes, run, inventory, occurrence };
};

cliTest(
  "publishes the same selected occurrences through CLI and MCP and rejects invalid selections",
  async ({ cli }) => {
    const data = await setup(cli);
    const id = data.occurrence("lib/selected.so");
    const ids = [id, data.occurrence("lib/other.so")];
    const cliOutput = join(data.root, "cli-output");
    const evidence = await data.run("extract-artifact", [
      "--output-root",
      cliOutput,
      ...ids.flatMap((id) => ["--occurrence-id", id]),
    ]);
    const cliResult = artifactExtractionResultSchema.parse(
      evidence.normalized_result,
    );
    expect(cliResult.output_root).toBe(cliOutput);
    expect(
      cliResult.artifacts.map(({ relative_path }) => relative_path),
    ).toEqual(["lib/other.so", "lib/selected.so"]);
    expect(cliResult.extraction_manifest.selected_occurrence_ids).toEqual(
      [...ids].sort(),
    );
    expect(cliResult.manifest).toEqual(data.inventory.manifest);
    const { client, call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "artifact,session",
    });
    const output = join(data.root, "mcp-output");
    const opened = await call("open_binary", { path: data.path });
    expect(opened.isError).not.toBe(true);
    const schemas = await advertisedMcpToolSchemas(client, "extract_artifact");
    for (const occurrence_ids of [[id], ids])
      expect(
        schemas.ajv.validate(schemas.inputSchema, {
          output_root: output,
          occurrence_ids,
        }),
        JSON.stringify(schemas.ajv.errors),
      ).toBe(true);
    const reply = await call("extract_artifact", {
      output_root: output,
      occurrence_ids: ids.toReversed(),
    });
    expect(reply.isError).not.toBe(true);
    const mcpEvidence = parseEvidence(reply.structuredContent);
    const result = artifactExtractionResultSchema.parse(
      mcpEvidence.normalized_result,
    );
    expect(result.output_root).toBe(output);
    expect(result.extraction_manifest).toEqual(cliResult.extraction_manifest);
    expect(result.artifacts).toEqual(cliResult.artifacts);
    for (const [index, occurrence_ids] of [
      [`occ_${"0".repeat(64)}`],
      [id, id],
    ].entries()) {
      const invalidOutput = join(data.root, `invalid-output-${index}`);
      const invalid = await call("extract_artifact", {
        output_root: invalidOutput,
        occurrence_ids,
      });
      expect(invalid.isError).toBe(true);
      await expect(lstat(invalidOutput)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    const closed = await call("close_binary", {});
    expect(closed.isError).not.toBe(true);
    for (const root of [cliOutput, output]) {
      expect(await readdir(root)).toEqual(["lib"]);
      expect(await readFile(join(root, "lib/selected.so"), "utf8")).toBe(
        "native fixture",
      );
      expect(await readFile(join(root, "lib/other.so"), "utf8")).toBe(
        "other architecture",
      );
    }
    expect(digest(await readFile(data.path))).toBe(digest(data.bytes));
  },
);

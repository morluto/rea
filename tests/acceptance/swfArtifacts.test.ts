import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  traceAbc,
  swfBinaryData as binary,
  swfMovie as movie,
  swfTag as tag,
} from "../fixtures/swfMovie.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { sha256 } from "../support/sha256.js";

const readInventory = (response: unknown) => {
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(response).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps[0]?.evidence.normalized_result,
  );
  expect(inventory.manifest.root_format).toBe("swf");
  expect(inventory.coverage.status).toBe("complete");
  return inventory;
};

cliTest(
  "inventories distinct SWF payloads and extracts selected scripts and movies through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-swf-");
    const child = movie([tag(222, Buffer.alloc(64, 0x63))]);
    const abc = traceAbc();
    const tags = [
      tag(69, Buffer.from([8, 0, 0, 0])),
      tag(82, Buffer.concat([Buffer.from("\x01\0\0\0../unsafe\0"), abc])),
      binary(3, child),
      binary(4, Buffer.from("plain data")),
      binary(7, child),
      tag(76, Buffer.from("\x01\0\x07\0Example.Child\0")),
    ];
    const fws = movie(tags);
    const cws = movie(tags, "CWS");
    const fwsPath = join(root, "uncompressed.dat");
    const cwsPath = join(root, "compressed.dat");
    await writeFile(fwsPath, fws);
    await writeFile(cwsPath, cws);

    const cliInspect = async (path: string) => {
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      return readInventory(result.json);
    };
    const plain = await cliInspect(fwsPath);
    const packed = await cliInspect(cwsPath);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const opened = await call("open_binary", { path: cwsPath });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const response = await call("inspect_artifact", {});
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const mcp = readInventory(response.structuredContent);
    expect(mcp).toEqual(packed);
    expect(plain.manifest.root_sha256).toBe(sha256(fws));
    expect(packed.manifest.root_sha256).toBe(sha256(cws));
    for (const [inventory, signature] of [
      [plain, "FWS"],
      [packed, "CWS"],
    ] as const) {
      expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
        kind: "swf",
        signature,
        normalized_sha256: sha256(fws),
        normalized_bytes: fws.length,
        stage_twips: { x_min: -10, x_max: 20, y_min: -2, y_max: 21 },
        frame_rate: 24.5,
        frame_count: 1,
        action_script_3: true,
        top_level_tag_counts: [
          { code: 0, count: 1 },
          { code: 69, count: 1 },
          { code: 76, count: 1 },
          { code: 82, count: 1 },
          { code: 87, count: 3 },
        ],
      });
      expect(
        inventory.occurrences.slice(1).map((row) => row.logical_path),
      ).toEqual([
        "binary-data/3.swf",
        "binary-data/4.bin",
        "binary-data/7.swf",
        "scripts/1.abc",
      ]);
    }
    const [, first, opaque, selected, script] = packed.occurrences;
    if (script === undefined) throw new Error("Missing ABC block");
    expect(script.format_metadata).toMatchObject({
      kind: "swf-script",
      tag_code: 82,
      abc_name: "../unsafe",
      abc_flags: 1,
      abc: {
        status: "decoded",
        methods: [
          {
            method_index: 0,
            parameters: [],
            return_type: null,
            reconstruction: { status: "inferred", source: 'trace("hello");' },
          },
        ],
      },
      normalized_payload_offset: fws.indexOf(abc),
    });
    expect(plain.occurrences[4]?.source_location).toEqual({
      offset: fws.indexOf(abc),
      length: abc.length,
    });
    expect(script.source_location).toBeNull();
    const scriptRoot = join(root, "script-output");
    const exported = await call("extract_artifact", {
      output_root: scriptRoot,
      occurrence_ids: [script.occurrence_id],
    });
    expect(exported.isError, JSON.stringify(exported)).not.toBe(true);
    expect(
      (await readFile(join(scriptRoot, "scripts/1.abc"))).equals(abc),
    ).toBe(true);
    if (first === undefined || selected === undefined)
      throw new Error("Missing embedded movie");
    expect(first.artifact_id).toBe(selected.artifact_id);
    expect(first.occurrence_id).not.toBe(selected.occurrence_id);
    expect(opaque?.format_metadata).toMatchObject({
      nested_swf_signature: null,
    });
    const offset = fws.indexOf(child, fws.indexOf(child) + child.length);
    expect(selected.format_metadata).toMatchObject({
      character_id: 7,
      symbol_names: ["Example.Child"],
      nested_swf_signature: "FWS",
      normalized_payload_offset: offset,
    });
    expect(selected.source_location).toBeNull();
    expect(plain.occurrences[3]?.source_location).toEqual({
      offset,
      length: child.length,
    });

    const cliOutput = join(root, "cli-output");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        cwsPath,
        "--output-root",
        cliOutput,
        "--occurrence-id",
        selected.occurrence_id,
        "--json",
      ],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const mcpOutput = join(root, "mcp-output");
    const mcpExtraction = await call("extract_artifact", {
      output_root: mcpOutput,
      occurrence_ids: [selected.occurrence_id],
    });
    expect(mcpExtraction.isError, JSON.stringify(mcpExtraction)).not.toBe(true);
    for (const [output, evidence] of [
      [cliOutput, extracted.json],
      [mcpOutput, mcpExtraction.structuredContent],
    ] as const) {
      expect(parseEvidence(evidence).normalized_result).toMatchObject({
        artifacts: [{ relative_path: selected.logical_path }],
      });
      const extractedPath = join(output, selected.logical_path);
      expect((await readFile(extractedPath)).equals(child)).toBe(true);
      expect((await cliInspect(extractedPath)).manifest.root_sha256).toBe(
        sha256(child),
      );
    }
  },
);

cliTest(
  "refuses SWF input above a selected limit and recovers at the exact count",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-swf-refusal-");
    const path = join(root, "movie.swf");
    await writeFile(path, movie([tag(1), tag(1)]));
    const inspect = (count: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--artifact-limits",
          JSON.stringify({ swf: { tag_count: count } }),
          "--json",
        ],
      });
    const refused = await inspect(2);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: "artifact_limits.swf.tag_count",
          effective_value: 2,
          applies_at: "next_operation",
        },
      },
    });
    expect(refused.json).not.toHaveProperty(
      "details.reader_limit.required_value",
    );
    const recovered = await inspect(3);
    expect(recovered.exitCode, recovered.stdout + recovered.stderr).toBe(0);
    expect(readInventory(recovered.json).effective_limits?.swf?.tag_count).toBe(
      3,
    );
  },
);

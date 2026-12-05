import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect } from "vitest";

import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { sha256 } from "../support/sha256.js";

const tag = (code: number, bytes = Buffer.alloc(0)) => {
  const long = bytes.length >= 63;
  const header = Buffer.alloc(long ? 6 : 2);
  header.writeUInt16LE((code << 6) | (long ? 63 : bytes.length));
  if (long) header.writeInt32LE(bytes.length, 2);
  return Buffer.concat([header, bytes]);
};

const movie = (tags: readonly Buffer[], signature = "FWS"): Buffer => {
  // RECT with 6-bit coordinates (-10, 20, -2, 21), followed by 24.5 fps and 1 frame.
  const rectAndFrames = Buffer.from([0x36, 0xca, 0x7c, 0xa8, 0x80, 24, 1, 0]);
  const body = Buffer.concat([rectAndFrames, ...tags, tag(0)]);
  const header = Buffer.alloc(8);
  header.write(signature);
  header[3] = 13;
  header.writeUInt32LE(header.length + body.length, 4);
  return Buffer.concat([
    header,
    signature === "CWS" ? deflateSync(body) : body,
  ]);
};

const binary = (id: number, bytes: Buffer): Buffer => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id);
  return tag(87, Buffer.concat([header, bytes]));
};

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
  "inventories distinct embedded occurrences and extracts only the selected SWF through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-swf-");
    // Make the nested movie large enough to require the long tag header in its parent.
    const child = movie([tag(222, Buffer.alloc(64, 0x63))]);
    const tags = [
      tag(69, Buffer.from([8, 0, 0, 0])),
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
          { code: 87, count: 3 },
        ],
      });
      expect(
        inventory.occurrences.slice(1).map((row) => row.logical_path),
      ).toEqual([
        "binary-data/3.swf",
        "binary-data/4.bin",
        "binary-data/7.swf",
      ]);
    }
    const [, first, opaque, selected] = packed.occurrences;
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
  "refuses unsupported compression, broken framing and excessive SWF sizes",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-swf-refusal-");
    const valid = movie([], "CWS");
    const aboveDefault = Buffer.from(valid);
    aboveDefault.writeUInt32LE(64 * 1024 * 1024 + 1, 4);
    const invalidTag = movie([tag(87, Buffer.from([1, 0]))]);
    const unsupported = (failureKind: string) => ({
      code: "unsupported_target",
      details: { format: "swf", failure_kind: failureKind },
    });
    for (const [name, bytes, expected, flags] of [
      ["zws", movie([], "ZWS"), unsupported("unsupported"), []],
      [
        "trailing",
        Buffer.concat([valid, Buffer.from([1])]),
        unsupported("malformed"),
        [],
      ],
      ["short-binary-tag", invalidTag, unsupported("malformed"), []],
      [
        "tag-budget",
        // Two ShowFrame tags and the End tag.
        movie([tag(1), tag(1)]),
        {
          code: "resource_constraint",
          details: {
            reader_limit: {
              parameter: "artifact_limits.swf.tag_count",
              effective_value: 1,
            },
          },
        },
        ["--artifact-limits", '{"swf":{"tag_count":1}}'],
      ],
      [
        "decoded-budget",
        aboveDefault,
        {
          code: "resource_constraint",
          details: {
            reader_limit: {
              parameter: "artifact_limits.swf.movie_bytes",
              effective_value: 64 * 1024 * 1024,
              required_value: 64 * 1024 * 1024 + 1,
            },
          },
        },
        [],
      ],
      [
        "call-budget",
        valid,
        {
          code: "resource_constraint",
          details: {
            reader_limit: {
              parameter: "artifact_limits.expanded_bytes",
              effective_value: 1,
            },
          },
        },
        ["--artifact-limits", '{"expanded_bytes":1}'],
      ],
    ] as const) {
      const path = join(root, name);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, ...flags, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).not.toBe(0);
      expect(result.json, result.stdout + result.stderr).toMatchObject(
        expected,
      );
      // Tags are counted while walking the movie, which declares no tag
      // count, so a tag-budget refusal advises no requirement.
      if (name === "tag-budget")
        expect(result.json).not.toHaveProperty(
          "details.reader_limit.required_value",
        );
    }

    const tagBudget = (count: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          join(root, "tag-budget"),
          "--artifact-limits",
          JSON.stringify({ swf: { tag_count: count } }),
          "--json",
        ],
      });
    // One more tag than the budget is not enough for this movie.
    const stillRefused = await tagBudget(2);
    expect(stillRefused.exitCode).toBe(1);
    expect(stillRefused.json).toMatchObject({
      details: {
        reader_limit: {
          parameter: "artifact_limits.swf.tag_count",
          effective_value: 2,
        },
      },
    });
    const recovered = await tagBudget(3);
    expect(recovered.exitCode, recovered.stdout + recovered.stderr).toBe(0);
    expect(readInventory(recovered.json).effective_limits?.swf?.tag_count).toBe(
      3,
    );
  },
);

cliTest.for([
  {
    field: "binary_data_count",
    tags: [binary(1, Buffer.from("A")), binary(2, Buffer.from("B"))],
    exact: 2,
  },
  {
    field: "symbol_bytes",
    // Two six-byte SymbolClass payloads charge the same aggregate budget.
    tags: [
      tag(76, Buffer.from("\x01\0\x01\0A\0")),
      tag(76, Buffer.from("\x01\0\x02\0B\0")),
    ],
    exact: 12,
  },
] as const)(
  "admits SWF at the exact $field limit and refuses one unit below it",
  async ({ field, tags, exact }, { cli }) => {
    const root = await createTestTempDirectory("rea-swf-boundary-");
    const path = join(root, "movie.swf");
    await writeFile(path, movie(tags));
    const inspect = (selected: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--artifact-limits",
          JSON.stringify({ swf: { [field]: selected } }),
          "--json",
        ],
      });

    const refused = await inspect(exact - 1);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        reader_limit: {
          parameter: `artifact_limits.swf.${field}`,
          effective_value: exact - 1,
          applies_at: "next_operation",
        },
      },
    });
    // The walk stops at the first excess, so the movie's total is unknown.
    expect(refused.json).not.toHaveProperty(
      "details.reader_limit.required_value",
    );

    const recovered = await inspect(exact);
    expect(recovered.exitCode, recovered.stdout + recovered.stderr).toBe(0);
    expect(readInventory(recovered.json).effective_limits?.swf?.[field]).toBe(
      exact,
    );
  },
);

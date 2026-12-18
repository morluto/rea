import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { readArtifactEntriesWithFailure } from "../../tests/fixtures/artifactEntries.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { luaBytecodeChunk } from "../domain/luaBytecode.fixture.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { LuaBytecodeArtifactReader } from "./LuaBytecodeArtifactReader.js";

const chunk = () =>
  luaBytecodeChunk({
    version: "5.4",
    main: {
      source: "@game.lua",
      instructions: 3,
      constants: [
        { kind: "string", value: "alpha" },
        { kind: "integer", value: 7 },
      ],
      upvalues: 1,
      lineInfo: true,
      children: [
        {
          source: "@game.lua",
          linedefined: 2,
          lastlinedefined: 4,
          parameters: 1,
          instructions: 2,
        },
      ],
    },
  });

it("inventories a Lua chunk and extracts each prototype's code", async () => {
  const bytes = chunk();
  const directory = await createTestTempDirectory("rea-lua-bytecode-");
  const path = join(directory, "game.luac");
  await writeFile(path, bytes);

  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "lua-bytecode" },
  });

  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("lua-bytecode");
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    artifact_kind: "container",
    format_metadata: {
      kind: "lua-bytecode",
      version: "5.4",
      endianness: "little",
      prototype_count: 2,
      max_depth: 1,
      source: "@game.lua",
      trailing_bytes: 0,
    },
  });
  const members = snapshot.occurrences.filter(
    (row) => row.logical_path !== ".",
  );
  expect(members.map((row) => row.logical_path)).toEqual([
    "prototypes/0000/code.bin",
    "prototypes/0001/code.bin",
  ]);
  expect(members.map((row) => row.source_location)).toEqual([
    { offset: 48, length: 12 },
    { offset: 98, length: 8 },
  ]);
  expect(members[0]?.format_metadata).toMatchObject({
    kind: "lua-bytecode-entry",
    prototype: 0,
    parent: null,
    depth: 0,
    parameters: 0,
    is_vararg: true,
    instructions: 3,
    constants: 2,
    upvalues: 1,
    children: 1,
    line_info: true,
  });
  expect(members[1]?.format_metadata).toMatchObject({
    kind: "lua-bytecode-entry",
    prototype: 1,
    parent: 0,
    depth: 1,
    linedefined: 2,
    lastlinedefined: 4,
    parameters: 1,
    is_vararg: true,
  });

  const resourceScope = new ArtifactResourceScope();
  try {
    const extraction = await extractArtifact({
      inputPath: path,
      inputFormat: "lua-bytecode",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const first = await readFile(
      join(extraction.output_root, "prototypes/0000/code.bin"),
    );
    const second = await readFile(
      join(extraction.output_root, "prototypes/0001/code.bin"),
    );
    expect(first.equals(bytes.subarray(48, 60))).toBe(true);
    expect(second.equals(bytes.subarray(98, 106))).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("auto-detects a magic-only Lua chunk and reports its short header as truncated", async () => {
  const bytes = Buffer.from([0x1b, 0x4c, 0x75, 0x61]);
  const path = await createTestTempFile("rea-lua-short-", "game.luac", bytes);
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "lua-bytecode" },
  });
  const result = await readArtifactEntriesWithFailure(
    new LuaBytecodeArtifactReader(path),
  );
  expect(result.entries).toEqual([]);
  expect(result.failure).toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "lua-bytecode",
      field: "version",
      offset: 4,
      extent: { availableBytes: 4, requiredBytes: 5 },
    },
  });
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { readArtifactEntriesWithFailure } from "../../tests/fixtures/artifactEntries.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  luaBytecodeChunk,
  luajitBytecodeChunk,
} from "../domain/luaBytecode.fixture.js";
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

it.each([
  { version: "5.3", offset: 33, count: 0 },
  { version: "5.4", offset: 31, count: 2 },
] as const)(
  "keeps both Lua $version upvalue counts when the main declarations disagree",
  async ({ version, offset, count }) => {
    const bytes = luaBytecodeChunk({
      version,
      main: {
        instructions: 1,
        upvalues: 1,
        children: [{ instructions: 1, upvalues: count }],
      },
    });
    bytes[offset] = count;
    const path = await createTestTempFile(
      "rea-lua-count-",
      "sample.luac",
      bytes,
    );
    const result = await readArtifactEntriesWithFailure(
      new LuaBytecodeArtifactReader(path),
    );
    expect(result.metadata).toMatchObject({
      main_upvalues: count,
      prototype_count: 2,
    });
    expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
      { prototype: 0, upvalues: 1 },
      { prototype: 1, upvalues: count },
    ]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("main prototype")],
      },
    ]);
  },
);

it.each(["", "#!/usr/bin/lua\n"])(
  "inventories a Lua chunk with %j prefix and extracts each prototype's code",
  async (prefix) => {
    const bytes = Buffer.concat([Buffer.from(prefix), chunk()]);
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
      { offset: 48 + prefix.length, length: 12 },
      { offset: 98 + prefix.length, length: 8 },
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

    const resourceScope = closedAfterTest(new ArtifactResourceScope());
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
    expect(
      first.equals(bytes.subarray(48 + prefix.length, 60 + prefix.length)),
    ).toBe(true);
    expect(
      second.equals(bytes.subarray(98 + prefix.length, 106 + prefix.length)),
    ).toBe(true);
  },
);

it("auto-detects a magic-only Lua chunk and reports its short header as truncated", async () => {
  const bytes = Buffer.from([0x1b, 0x4c, 0x75, 0x61]);
  const path = await createTestTempFile("rea-lua-short-", "chunk", bytes);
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

it.each(["2.0", "2.1"] as const)(
  "inventories and extracts a LuaJIT %s bytecode chunk",
  async (version) => {
    const childCode = [0x0000_0029, 0x0002_004b];
    const mainCode = [0x0000_0034, 0x0001_0036, 0x0000_004b];
    const bytes = luajitBytecodeChunk({
      version,
      flags: version === "2.1" ? 0x08 : 0,
      source: "@jit.lua",
      prototypes: [
        {
          flags: 0x02,
          parameters: 1,
          framesize: 4,
          upvalues: 1,
          sizekgc: 1,
          instructions: childCode,
          kgcBytes: [0x06, 0x61],
          dbgBytes: [0x01],
          firstline: 2,
          numline: 4,
        },
        {
          parameters: 0,
          framesize: 3,
          instructions: mainCode,
        },
      ],
    });
    const directory = await createTestTempDirectory(`rea-luajit-${version}-`);
    const path = join(directory, "jit.ljc");
    await writeFile(path, bytes);

    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "lua-bytecode" },
    });

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("lua-bytecode");
    expect(snapshot.coverage.status).toBe("complete");
    const limitations = snapshot.limitations.join("\n");
    expect(limitations).toContain("LuaJIT 2.0 and 2.1");
    expect(limitations).not.toContain("not recognized");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "."),
    ).toMatchObject({
      artifact_kind: "container",
      format_metadata: {
        kind: "lua-bytecode",
        version: `luajit-${version}`,
        format_byte: null,
        endianness: "little",
        prototype_count: 2,
        max_depth: null,
        source: "@jit.lua",
        trailing_bytes: 0,
        luajit: {
          flags: version === "2.1" ? 0x08 : 0,
          big_endian: false,
          stripped: false,
          ffi: false,
          fr2: version === "2.1",
        },
      },
    });
    const members = snapshot.occurrences.filter(
      (row) => row.logical_path !== ".",
    );
    expect(members.map((row) => row.logical_path)).toEqual([
      "prototypes/0000/code.bin",
      "prototypes/0001/code.bin",
    ]);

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
      for (const member of members) {
        const extracted = await readFile(
          join(extraction.output_root, member.logical_path),
        );
        const location = member.source_location!;
        expect(
          extracted.equals(
            bytes.subarray(location.offset, location.offset + location.length),
          ),
        ).toBe(true);
      }
    } finally {
      await resourceScope.close();
    }
  },
);

it("auto-detects a magic-only LuaJIT chunk and reports its short header as truncated", async () => {
  const bytes = Buffer.from([0x1b, 0x4c, 0x4a]);
  const path = await createTestTempFile("rea-luajit-short-", "chunk", bytes);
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
      offset: 3,
      extent: { availableBytes: 3, requiredBytes: 4 },
    },
  });
});

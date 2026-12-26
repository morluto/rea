import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import {
  DEFAULT_VPK_READER_LIMITS,
  resolveArtifactReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { VPK_FIXTURE_ENTRIES, vpk } from "../domain/vpk.fixture.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import { VpkArtifactReader } from "./VpkArtifactReader.js";

const LOCAL = VPK_FIXTURE_ENTRIES.filter(
  (entry) => entry.archive === undefined,
);

const write = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-vpk-", "pak01_dir.vpk", bytes);

describe("VPK reader", () => {
  it("serves members stored in the tree, the data section or both", async () => {
    const result = await readArtifactEntries(
      new VpkArtifactReader(await write(vpk(LOCAL))),
    );
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      Object.fromEntries(
        [...result.contents].map(([path, bytes]) => [
          path,
          bytes.toString("latin1"),
        ]),
      ),
    ).toEqual({
      "scripts/items/readme.txt": "embedded text",
      "materials/wall.vmt": "LightmappedGeneric",
      "materials/wall.vtf": "VTF\0pixels",
      LICENSE: "MIT",
    });
  });

  it("lists members of companion archives without claiming their bytes", async () => {
    const graph = await inventoryArtifact(await write(vpk()));
    expect(graph.manifest.root_format).toBe("vpk");
    expect(graph.coverage.status).toBe("unknown");
    const row = (path: string) =>
      graph.occurrences.find((candidate) => candidate.logical_path === path);
    expect(row(".")?.format_metadata).toMatchObject({
      kind: "vpk",
      format_version: 2,
      entry_count: 5,
      archive_entry_count: 1,
      archive_indexes: [3],
    });
    expect(row("models/crate.mdl")).toMatchObject({
      hash_status: "unavailable",
      source_location: null,
      declared_size: 104,
      limitations: [expect.stringContaining("_003.vpk")],
    });
    expect(row("materials/wall.vtf")).toMatchObject({
      hash_status: "verified",
      source_location: { length: 4 },
      limitations: [expect.stringContaining("preload")],
    });
  });

  it("extracts a member joined from two ranges", async () => {
    const path = await write(vpk());
    const snapshot = await scanCanonicalArtifactInventory(path);
    const output = join(await createTestTempDirectory("rea-vpk-out-"), "out");
    await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "vpk",
        outputRoot: output,
        occurrenceIds: snapshot.occurrences
          .filter((entry) => entry.logical_path === "materials/wall.vtf")
          .map((entry) => entry.occurrence_id),
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(
      (await readFile(join(output, "materials/wall.vtf"))).toString("latin1"),
    ).toBe("VTF\0pixels");
  });

  it("keeps other members when one runs past the end of the file", async () => {
    const image = vpk(
      [
        {
          extension: "txt",
          directory: " ",
          name: "whole",
          data: Buffer.from("ok"),
        },
        {
          extension: "txt",
          directory: " ",
          name: "cut",
          data: Buffer.from("gone"),
        },
      ],
      { version: 1 },
    );
    const graph = await inventoryArtifact(
      await write(image.subarray(0, image.length - 2)),
    );
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => [row.logical_path, row.hash_status]),
    ).toEqual([
      ["cut.txt", "unavailable"],
      ["whole.txt", "verified"],
    ]);
    expect(graph.coverage.status).toBe("unknown");
  });

  it("does not serve bytes past the declared data section", async () => {
    const image = vpk(
      [
        {
          extension: "txt",
          directory: " ",
          name: "whole",
          data: Buffer.from("data"),
        },
        {
          extension: "txt",
          directory: " ",
          name: "past",
          preload: Buffer.from("pre"),
          data: Buffer.from("tail"),
          dataOffset: 6,
        },
      ],
      { version: 2 },
    );
    const graph = await inventoryArtifact(await write(image));
    expect(
      graph.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => [row.logical_path, row.hash_status, row.limitations]),
    ).toEqual([
      [
        "past.txt",
        "unavailable",
        [
          expect.stringContaining(
            "ends at byte 10 of a data section the header declares as 8 bytes",
          ),
        ],
      ],
      ["whole.txt", "verified", []],
    ]);
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations).toContainEqual(
      expect.stringContaining(
        "1 members extend past the end of the data section or the file.",
      ),
    );
  });

  it("keeps the members read before a damaged tree record", async () => {
    const image = vpk(
      ["first", "second"].map((name) => ({
        extension: "txt",
        directory: " ",
        name,
        data: Buffer.from(name),
      })),
    );
    const record = image.indexOf("second\0") + "second\0".length;
    image.writeUInt16LE(0, record + 16);
    const path = await write(image);
    const failure = {
      reason: "malformed",
      parseFailure: {
        kind: "malformed",
        format: "vpk",
        offset: record + 16,
        field: "entry-terminator",
      },
    };
    const causes: unknown[] = [];
    const result = await readArtifactEntries(
      new VpkArtifactReader(path),
      (cause) => causes.push(cause),
    );
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject(failure);
    expect([...result.contents]).toEqual([["first.txt", Buffer.from("first")]]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("does not end with 0xffff")],
      },
    ]);
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      ...failure,
      partialObservation: {
        normalized_result: {
          coverage: { status: "unknown" },
          occurrences: expect.arrayContaining([
            expect.objectContaining({
              format_metadata: expect.objectContaining({
                kind: "vpk",
                entry_count: 1,
              }),
            }),
            expect.objectContaining({
              logical_path: "first.txt",
              hash_status: "verified",
            }),
          ]),
        },
      },
    });
  });

  it.each([
    [1, "after the first member", 0],
    [1, "in the second name", 3],
    [1, "in the second record", 17],
    [1, "in the second preload", 27],
    [2, "after the first member", 0],
    [2, "in the second name", 3],
    [2, "in the second record", 17],
    [2, "in the second preload", 27],
  ])(
    "keeps the members of a version %i tree cut %s",
    async (version, _, cut) => {
      const image = vpk(
        ["first", "second"].map((name) => ({
          extension: "txt",
          directory: " ",
          name,
          preload: Buffer.from(name),
        })),
        { version },
      );
      const headerBytes = version === 1 ? 12 : 28;
      const treeBytes = image.readUInt32LE(8);
      const size = image.indexOf("second\0") + cut;
      const path = await write(image.subarray(0, size));
      const failure = {
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format: "vpk",
          offset: size,
          field: "tree",
          extent: {
            availableBytes: size - headerBytes,
            requiredBytes: treeBytes,
          },
        },
      };
      const causes: unknown[] = [];
      const result = await readArtifactEntries(
        new VpkArtifactReader(path),
        (cause) => causes.push(cause),
      );
      expect(causes).toHaveLength(1);
      expect(causes[0]).toMatchObject(failure);
      expect([...result.contents]).toEqual([
        ["first.txt", Buffer.from("first")],
      ]);
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            expect.stringContaining(`the file has ${String(size)}`),
            expect.stringContaining("The directory tree ends at"),
          ],
        },
      ]);
      await expect(inventoryArtifact(path)).rejects.toMatchObject({
        ...failure,
        partialObservation: {
          normalized_result: {
            coverage: { status: "unknown" },
            occurrences: [
              {
                format_metadata: {
                  kind: "vpk",
                  format_version: version,
                  tree_bytes: treeBytes,
                  entry_count: 1,
                },
              },
              { logical_path: "first.txt", hash_status: "verified" },
            ],
          },
        },
      });
    },
  );

  it.each([
    {
      name: "before its first member",
      image: () => vpk(LOCAL).subarray(0, 28),
      members: [],
      field: "tree",
      limitations: ["header declares", "The directory tree ends at"],
    },
    {
      name: "after its last member",
      image: () => {
        const image = vpk(LOCAL, { trailingTreeBytes: 5, version: 1 });
        return image.subarray(0, 12 + image.readUInt32LE(8) - 2);
      },
      members: [
        ["scripts/items/readme.txt", false],
        ["materials/wall.vmt", true],
        ["materials/wall.vtf", false],
        ["LICENSE", false],
      ],
      field: "tree",
      limitations: [
        "header declares",
        "The directory tree ends at",
        "3 members extend past the end",
      ],
    },
    {
      name: "after a damaged record",
      image: () => {
        const image = vpk(
          [
            { extension: "txt", directory: " ", name: "a", terminator: 0 },
            { extension: "txt", directory: " ", name: "b" },
          ],
          { version: 1 },
        );
        return image.subarray(0, image.length - 4);
      },
      members: [],
      field: "entry-terminator",
      limitations: ["header declares", "does not end with 0xffff"],
    },
  ])(
    "reports a tree cut $name",
    async ({ image, members, field, limitations }) => {
      const causes: unknown[] = [];
      const reader = new VpkArtifactReader(await write(image()));
      const { entries, coverage } = await collectEntriesWithCoverage(
        reader,
        (cause) => causes.push(cause),
      );
      await reader.close();
      expect(
        entries.map(({ path, byteOffset }) => [path, byteOffset !== null]),
      ).toEqual(members);
      expect(causes).toHaveLength(1);
      expect(causes[0]).toMatchObject({ parseFailure: { field } });
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: limitations.map((text) => expect.stringContaining(text)),
        },
      ]);
    },
  );

  it("reports a cut tree rather than asking for a larger tree limit", async () => {
    await expect(
      readArtifactEntries(
        new VpkArtifactReader(await write(vpk().subarray(0, 60)), undefined, {
          ...DEFAULT_VPK_READER_LIMITS,
          tree_bytes: 16,
        }),
      ),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { field: "tree" },
    });
  });

  it("keeps the members read before the entry limit", async () => {
    const causes: unknown[] = [];
    const { entries } = await readArtifactEntries(
      new VpkArtifactReader(await write(vpk(LOCAL)), undefined, {
        ...DEFAULT_VPK_READER_LIMITS,
        entry_count: 2,
      }),
      (cause) => causes.push(cause),
    );
    expect(entries).toHaveLength(2);
    expect(causes).toEqual([
      expect.objectContaining({
        reason: "limit",
        readerLimit: expect.objectContaining({
          parameter: "artifact_limits.vpk.entry_count",
        }),
      }),
    ]);
  });

  it.each([
    {
      name: "in a complete tree",
      image: () => vpk(),
      limits: {},
      requirement: { required_value: 44 },
      limitations: ["artifact_limits.expanded_bytes"],
    },
    {
      name: "after the entry limit",
      image: () => vpk(),
      limits: { entry_count: 2 },
      requirement: { lower_bound: 31 },
      limitations: [
        "artifact_limits.vpk.entry_count",
        "artifact_limits.expanded_bytes",
      ],
    },
    {
      name: "after a damaged record",
      image: () =>
        vpk([
          ...LOCAL.slice(0, 2),
          {
            extension: "vmt",
            directory: "materials",
            name: "z",
            terminator: 0,
          },
        ]),
      limits: {},
      requirement: { lower_bound: 31 },
      limitations: [
        "does not end with 0xffff",
        "artifact_limits.expanded_bytes",
      ],
    },
  ])(
    "keeps the members within the byte allowance $name",
    async ({ image, limits, requirement, limitations }) => {
      const causes: unknown[] = [];
      const result = await readArtifactEntries(
        new VpkArtifactReader(
          await write(image()),
          undefined,
          { ...DEFAULT_VPK_READER_LIMITS, ...limits },
          13,
        ),
        (cause) => causes.push(cause),
      );
      expect([...result.contents]).toEqual([
        ["scripts/items/readme.txt", Buffer.from("embedded text")],
      ]);
      expect(causes).toEqual([
        expect.objectContaining({
          reason: "limit",
          readerLimit: expect.objectContaining({
            parameter: "artifact_limits.expanded_bytes",
            ...requirement,
          }),
        }),
      ]);
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: limitations.map((text) => expect.stringContaining(text)),
        },
      ]);
    },
  );

  it("keeps the package facts when the members exceed the byte allowance", async () => {
    await expect(
      inventoryArtifact(await write(vpk()), {
        readerLimits: resolveArtifactReaderLimits({ expanded_bytes: 13 }),
      }),
    ).rejects.toMatchObject({
      reason: "limit",
      partialObservation: {
        normalized_result: {
          coverage: { status: "unknown" },
          occurrences: expect.arrayContaining([
            expect.objectContaining({
              format_metadata: expect.objectContaining({
                kind: "vpk",
                format_version: 2,
                entry_count: 1,
                archive_entry_count: 0,
                archive_indexes: [],
              }),
            }),
            expect.objectContaining({
              logical_path: "scripts/items/readme.txt",
              hash_status: "verified",
            }),
          ]),
        },
      },
    });
  });

  it("refuses a small tree whose shared directory expands past the path limit", async () => {
    const image = vpk(
      Array.from({ length: 2000 }, (_, index) => ({
        extension: "txt",
        directory: "d".repeat(64 * 1024),
        name: String(index),
      })),
    );
    expect(image.length).toBeLessThan(200 * 1024);
    await expect(
      readArtifactEntries(new VpkArtifactReader(await write(image))),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.vpk.path_bytes",
        effective_value: DEFAULT_VPK_READER_LIMITS.path_bytes,
      },
    });
  });

  it("keeps the members read before a path deeper than the depth limit", async () => {
    const image = vpk([
      {
        extension: "txt",
        directory: " ",
        name: "first",
        data: Buffer.from("first"),
      },
      {
        extension: "txt",
        directory: Array(DEFAULT_VPK_READER_LIMITS.path_parts)
          .fill("a")
          .join("/"),
        name: "deep",
      },
    ]);
    const causes: unknown[] = [];
    const { contents } = await readArtifactEntries(
      new VpkArtifactReader(await write(image)),
      (cause) => causes.push(cause),
    );
    expect([...contents.keys()]).toEqual(["first.txt"]);
    expect(causes).toEqual([
      expect.objectContaining({
        reason: "limit",
        readerLimit: expect.objectContaining({
          parameter: "artifact_limits.vpk.path_parts",
          effective_value: DEFAULT_VPK_READER_LIMITS.path_parts,
        }),
      }),
    ]);
  });

  it("refuses a small tree whose nested directories expand past the node limit", async () => {
    const nested = Array(253).fill("a").join("/");
    const image = vpk(
      Array.from({ length: 1000 }, (_, index) => ({
        extension: "txt",
        directory: `${String(index)}/${nested}`,
        name: "f",
      })),
    );
    expect(image.length).toBeLessThan(600 * 1024);
    const causes: unknown[] = [];
    const { entries } = await readArtifactEntries(
      new VpkArtifactReader(await write(image)),
      (cause) => causes.push(cause),
    );
    expect(entries).toHaveLength(980);
    expect(causes).toEqual([
      expect.objectContaining({
        reason: "limit",
        readerLimit: expect.objectContaining({
          parameter: "artifact_limits.vpk.path_nodes",
          effective_value: DEFAULT_VPK_READER_LIMITS.path_nodes,
        }),
      }),
    ]);
  });

  it("reports size and tree disagreements", async () => {
    const image = Buffer.concat([
      vpk(LOCAL, { trailingTreeBytes: 5 }),
      Buffer.from("x"),
    ]);
    const { coverage } = await readArtifactEntries(
      new VpkArtifactReader(await write(image)),
    );
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining(`the file has ${String(image.length)}`),
          expect.stringContaining("The directory tree ends after"),
        ],
      },
    ]);
  });

  it.each([
    [{ tree_bytes: 16 }, undefined, "vpk.tree_bytes", { required_value: 219 }],
    [{ entry_count: 2 }, undefined, "vpk.entry_count", { lower_bound: 3 }],
    [{ path_bytes: 30 }, undefined, "vpk.path_bytes", { lower_bound: 42 }],
    [{ path_parts: 2 }, undefined, "vpk.path_parts", {}],
    [{ path_nodes: 2 }, undefined, "vpk.path_nodes", {}],
    [{}, 8, "expanded_bytes", { required_value: 44 }],
    [{ entry_count: 2 }, 8, "expanded_bytes", { lower_bound: 31 }],
  ] as const)(
    "names the limit that refused the package and what it needs: %j",
    async (limits, expanded, parameter, requirement) => {
      const failure = await readArtifactEntries(
        new VpkArtifactReader(
          await write(vpk()),
          undefined,
          { ...DEFAULT_VPK_READER_LIMITS, ...limits },
          expanded,
        ),
      ).catch((cause: unknown) => cause);
      if (!(failure instanceof ArtifactReaderFailure)) throw failure;
      expect(failure.reason).toBe("limit");
      const { readerLimit } = failure;
      expect(readerLimit?.parameter).toBe(`artifact_limits.${parameter}`);
      expect({
        required_value: readerLimit?.required_value,
        lower_bound: readerLimit?.lower_bound,
      }).toEqual(requirement);
    },
  );
});

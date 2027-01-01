import { buffer } from "node:stream/consumers";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { collectEntries } from "../../../tests/fixtures/artifactEntries.js";
import { withPyInstallerReader } from "../../../tests/fixtures/pyinstallerReader.js";
import {
  scanCanonicalArtifactInventory,
  inventoryArtifact,
  materializeArtifactInventory,
} from "../../../tests/fixtures/artifactInventory.js";
import {
  PYTHON_39_MAGIC,
  PYZ_FIXTURE_HEADER_BYTES,
  cArchiveBytecodeExecutable,
  cArchiveExecutable,
  python309Archive,
  pyzArchive,
  storedMember,
  storedPyzMember,
} from "./CArchive.fixture.js";
import { readPyzArchive } from "./PyzArchive.js";
import { parseCArchiveToc } from "./CArchiveLayout.js";
import { marshalCode } from "../../python/PythonPyc.fixture.js";
import { createEvidence } from "../../domain/evidence.js";
import { parseArtifactInventoryEvidence } from "../../domain/artifactInventoryEvidence.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
} from "../../resources/ArtifactReader.js";

const storedDataMember = (name: string, payload: Buffer) =>
  storedMember(name, "x", payload);

const occurrenceAt = (
  inventory: Awaited<ReturnType<typeof scanCanonicalArtifactInventory>>,
  path: string,
) => inventory.occurrences.find((row) => row.logical_path === path);

const extracted = async (
  inputPath: string,
  inventory: Parameters<typeof materializeArtifactInventory>[2],
) => {
  const output = join(dirname(inputPath), "extracted");
  const result = await materializeArtifactInventory(
    {
      inputPath,
      inputFormat: "elf",
      outputRoot: output,
      environment: process.env,
      integrityPolicy: "fail",
    },
    inputPath,
    inventory,
  );
  return { output, result };
};

describe.each(["2.0", "2.1"] as const)(
  "CArchive names with a %s cookie",
  (layout) => {
    const name = "member-é";
    const nameOffset = 18;
    const record = Buffer.alloc(32);
    record.writeUInt32BE(record.length, 0);
    record[17] = 0x78;
    const nameEnd = nameOffset + record.write(name, nameOffset, "utf8");
    const readPaths = async (tocBytes: Buffer) => {
      const paths: string[] = [];
      await withPyInstallerReader(
        cArchiveExecutable({
          layout,
          pythonVersion: layout === "2.0" ? 27 : 309,
          members: [],
          tocBytes,
        }),
        async (reader) => {
          for await (const entry of reader.entries()) paths.push(entry.path);
        },
      );
      return paths;
    };

    it("preserves the UTF-8 name with a terminator and zero padding", async () => {
      await expect(readPaths(record)).resolves.toEqual([name]);
    });
    it.each([
      ["missing terminator", nameEnd],
      ["nonzero byte after terminator", nameEnd + 1],
    ] as const)("reports %s at the rejected record", async (_case, fillAt) => {
      const malformed = Buffer.from(record).fill(0x61, fillAt);
      await expect(readPaths(malformed)).rejects.toMatchObject({
        reason: "malformed",
        message: expect.stringContaining("table index 0 at TOC offset 0"),
      });
    });
  },
);

describe("CArchive entry admission at the TOC record limit", () => {
  const entryCount = 100_000;
  const entry = Buffer.alloc(32);
  entry.writeUInt32BE(entry.length);
  entry[17] = 0x78;
  entry.write("member.txt", 18, "ascii");
  const boundary = entry.length * entryCount;
  const toc = Buffer.alloc(boundary + entry.length, entry);

  it("accepts exactly the limit and refuses one more framed record", () => {
    const admitted = parseCArchiveToc(toc.subarray(0, boundary));
    if (!admitted.ok) throw new Error(admitted.error.message);
    expect(admitted.value).toHaveLength(entryCount);
    expect(parseCArchiveToc(toc)).toMatchObject({
      ok: false,
      error: { reason: "limit" },
    });
  });

  it.each([4, 20])(
    "preserves framing failure for %i trailing bytes at the entry limit",
    (tailSize) => {
      expect(
        parseCArchiveToc(toc.subarray(0, boundary + tailSize)),
      ).toMatchObject({
        ok: false,
        error: {
          reason: "malformed",
          message: expect.stringContaining(
            `table index ${entryCount} at TOC offset ${boundary}:`,
          ),
        },
      });
    },
  );
});

it("identifies the table row of a malformed CArchive compression flag", async () => {
  const index = 2;
  const original = python309Archive(
    ...["a", "b", "c"].map((name) => storedDataMember(name, Buffer.from(name))),
  );
  const toc = 64 + original.readUInt32BE(original.length - 88 + 12);
  let record = toc;
  for (let row = 0; row < index; row++) record += original.readUInt32BE(record);
  await withPyInstallerReader(original, async (reader) => {
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(3);
  });
  const malformed = Buffer.from(original);
  malformed[record + 16] = 2;
  await expect(
    withPyInstallerReader(malformed, async (reader) => {
      for await (const _entry of reader.entries()) {
        /* force TOC admission */
      }
    }),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringContaining(
      `table index ${index} at TOC offset ${record - toc}`,
    ),
  });
});

it.each([
  ["empty", Buffer.alloc(0)],
  ["short", Buffer.from("630000", "hex")],
  ["unrecognized", Buffer.from("not marshal")],
  [
    "unknown magic resembling TYPE_CODE",
    Buffer.from("e30d0d0a000000000000000000000000", "hex"),
  ],
])(
  "preserves a CArchive module with %s prefix despite known sibling magic",
  async (_description, payload) => {
    await withPyInstallerReader(
      python309Archive(
        { name: "module", typeCode: "m", payload, compress: true },
        storedPyzMember({ magic: PYTHON_39_MAGIC, modules: [] }),
      ),
      async (reader) => {
        const entries = await collectEntries(reader);
        const module = entries.find((entry) => entry.path === "module")!;
        expect(module.formatMetadata).toMatchObject({
          bytecode_header: "unknown",
          bytecode_magic: null,
        });
        expect(module.limitations.join(" ")).toContain(
          "original bytes are preserved",
        );
        expect(await buffer(await reader.open(module))).toEqual(payload);
      },
    );
  },
);

it("fills short descriptor reads when distinguishing both CArchive module layouts", async () => {
  const fixture = cArchiveBytecodeExecutable();
  await withPyInstallerReader(fixture.archive, async (reader, handle) => {
    const read = handle.read;
    const spy = vi.spyOn(handle, "read").mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (typeof args[2] === "number" && args[2] > 1) args[2] = 1;
      return Reflect.apply(read, this, args);
    });
    try {
      const entries = await collectEntries(reader);
      for (const module of fixture.modules) {
        const entry = entries.find((item) => item.path === module.name)!;
        expect(await buffer(await reader.open(entry))).toEqual(module.bytes);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

it.each(["unused compressed input", "wrong declared size"])(
  "keeps %s as an integrity failure after CArchive module prefix inspection",
  async (fault) => {
    const payload = marshalCode("py38", {
      bytecode: randomBytes(256 * 1024),
    });
    await withPyInstallerReader(
      python309Archive(
        {
          name: "module",
          typeCode: "m",
          payload,
          compress: true,
          ...(fault === "unused compressed input"
            ? { compressedSuffix: Buffer.from("junk") }
            : { declaredUncompressedSize: payload.length + 1 }),
        },
        storedPyzMember({ magic: PYTHON_39_MAGIC, modules: [] }),
      ),
      async (reader) => {
        const entries = await collectEntries(reader);
        const module = entries.find((entry) => entry.path === "module")!;
        expect(module.formatMetadata).toMatchObject({
          bytecode_header: "derived",
        });
        await expect(buffer(await reader.open(module))).rejects.toMatchObject({
          reason: "integrity",
          integrityCheck:
            fault === "unused compressed input"
              ? "layout-consistency"
              : "declared-size",
        });
      },
    );
  },
);

it.each(["malformed zlib", "declared plaintext overrun"] as const)(
  "preserves %s discovered before a CArchive module prefix is accepted",
  async (fault) => {
    const payload = cArchiveBytecodeExecutable().modules[1]!.bytes;
    const bytes = cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 310,
      members: [
        {
          name: "module",
          typeCode: "m",
          payload,
          compress: true,
          ...(fault === "declared plaintext overrun"
            ? { declaredUncompressedSize: 2 }
            : {}),
        },
        storedPyzMember({ magic: payload.subarray(0, 4), modules: [] }),
      ],
    });
    if (fault === "malformed zlib") bytes[64] = 0;
    await withPyInstallerReader(bytes, async (reader) => {
      const list = async () => {
        for await (const entry of reader.entries()) void entry;
      };
      await expect(list()).rejects.toMatchObject(
        fault === "malformed zlib"
          ? { reason: "malformed" }
          : { reason: "integrity", integrityCheck: "declared-size" },
      );
    });
  },
);

it("keeps compressed source locations unknown when stored and decoded lengths coincide", async () => {
  const payload = Buffer.alloc(11, 0x61);
  expect(deflateSync(payload).length).toBe(payload.length);
  await withPyInstallerReader(
    python309Archive({ name: "data", typeCode: "x", payload, compress: true }),
    async (_reader, _carrier, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(occurrenceAt(inventory, "data")).toMatchObject({
        hash_status: "verified",
        source_location: null,
        format_metadata: { compression_flag: 1 },
      });
    },
  );
});

it.each([
  ["admitted drive-prefixed path", 1024 * 1024, "path"],
  ["directory facts above their retained allowance", 10 * 1024 * 1024, "limit"],
] as const)(
  "bounds %s before diagnostic serialization",
  async (_case, length, reason) => {
    await withPyInstallerReader(
      python309Archive(
        storedDataMember("C:/" + "x".repeat(length), Buffer.from("x")),
      ),
      async (reader) => {
        const failure = await reader
          .entries()
          [Symbol.asyncIterator]()
          .next()
          .then(
            () => undefined,
            (cause: unknown) => cause,
          );
        expect(failure).toMatchObject({ reason });
        if (reason === "limit")
          expect(failure).toMatchObject({ boundary: "memory" });
        expect((failure as Error).message.length).toBeLessThan(1024);
      },
    );
  },
);

it.each(["magic", "marshal"])(
  "reuses the private bytes of an opaque outer-compressed PYZ (%s)",
  async (kind) => {
    const payload = pyzArchive({
      magic: kind === "magic" ? Buffer.alloc(4) : PYTHON_39_MAGIC,
      modules: [],
      ...(kind === "marshal" ? { toc: Buffer.from([0x4e]) } : {}),
    });
    await withPyInstallerReader(
      python309Archive({
        name: "PYZ.pyz",
        typeCode: "z",
        payload,
        compress: true,
      }),
      async (reader, carrier) => {
        const entries = await collectEntries(reader);
        const entry = entries[0]!;
        expect(entry.kind).toBe("file");
        const read = vi
          .spyOn(carrier, "read")
          .mockRejectedValue(
            new Error("opaque image must not be reinflated from carrier"),
          );
        try {
          for (let run = 0; run < 2; run++)
            expect(await buffer(await reader.open(entry))).toEqual(payload);
        } finally {
          read.mockRestore();
        }
      },
    );
  },
);

it.each([true, false])(
  "authenticates mixed-kind duplicate pages in any merge order (option first: %s)",
  async (optionFirst) => {
    const logical = `__pyinstaller__/runtime-options/${optionFirst ? 0 : 1}`;
    const option = storedMember("pyi-option", "o");
    const file = storedDataMember(logical, Buffer.from("first"));
    await withPyInstallerReader(
      cArchiveExecutable({
        carrier: "pe",
        layout: "2.1",
        pythonVersion: 309,
        members: [
          ...(optionFirst ? [option, file] : [file, option]),
          {
            ...file,
            name: logical.replaceAll("/", "\\"),
            payload: Buffer.from("second"),
          },
        ],
      }),
      async (_reader, _handle, path) => {
        const inventory = await inventoryArtifact(path);
        const group = inventory.occurrences.filter(
          (row) => row.logical_path === logical,
        );
        expect(group).toHaveLength(3);
        const pages = group.map((row, index) =>
          createEvidence(
            {
              path,
              sha256: inventory.manifest.root_sha256,
              format: "pyinstaller",
            },
            {
              id: "rea-artifact-graph",
              name: "artifact inventory",
              version: "1",
            },
            {
              operation: "inventory_artifact",
              parameters: { page: index },
              confidence: "observed",
              authority: "shipped-artifact",
              result: {
                ...inventory,
                nodes: index === 0 ? inventory.nodes : [],
                edges: index === 0 ? inventory.edges : [],
                occurrences:
                  index === 0
                    ? [
                        ...inventory.occurrences.filter(
                          (item) => item.logical_path !== logical,
                        ),
                        row,
                      ]
                    : [row],
              },
            },
          ),
        );
        for (const order of [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ]) {
          const merged = parseArtifactInventoryEvidence(
            order.map((index) => pages[index]),
          ).inventory;
          expect(merged.complete).toBe(true);
          expect(merged.manifest).toEqual(inventory.manifest);
          expect(merged.occurrences).toEqual(inventory.occurrences);
        }
      },
    );
  },
);

it.each(["size", "offset", "overlap"])(
  "bounds %s diagnostics for large nondeclaration names",
  async (mode) => {
    const name = "member".repeat(200_000);
    const first = {
      name: mode === "overlap" ? name + "-a" : name,
      typeCode: "x",
      payload: Buffer.from("body"),
      compress: false,
      ...(mode === "size" ? { declaredUncompressedSize: 5 } : {}),
    };
    const bytes = python309Archive(
      ...(mode === "overlap"
        ? [first, { ...first, name: name + "-b" }]
        : [first]),
    );
    const toc = 64 + bytes.readUInt32BE(bytes.length - 88 + 12);
    if (mode === "offset")
      bytes.writeUInt32BE(
        bytes.readUInt32BE(bytes.length - 88 + 12) + 1,
        toc + 4,
      );
    if (mode === "overlap")
      bytes.writeUInt32BE(0, toc + bytes.readUInt32BE(toc) + 4);
    await withPyInstallerReader(bytes, async (_reader, _handle, path) => {
      const failure: unknown = await scanCanonicalArtifactInventory(path).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected parser failure");
      expect(failure.reason).toBe(
        mode === "offset" ? "malformed" : "integrity",
      );
      expect(failure.message.length).toBeLessThan(128);
      expect(failure.message).toContain(
        `table index ${mode === "overlap" ? 1 : 0}`,
      );
    });
  },
);

it.each(["empty", "span"])(
  "bounds PYZ %s diagnostics for a maximum-size marshal name",
  async (mode) => {
    const image = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [
        { name: "n".repeat(65_536), typeCode: 0, body: Buffer.from("body") },
      ],
    });
    image.writeInt32LE(
      mode === "empty" ? 0 : image.length + 1,
      image.length - 4,
    );
    await withPyInstallerReader(image, async (_reader, handle) => {
      const parsed = await readPyzArchive(handle, 0, image.length);
      const message = !parsed.ok
        ? parsed.error.message
        : parsed.value.kind === "opaque"
          ? parsed.value.limitation
          : undefined;
      expect(message?.length).toBeLessThan(256);
      expect(message).toContain("table index 0");
    });
  },
);

it("keeps malformed-declaration diagnostics bounded while identifying the TOC row", async () => {
  await withPyInstallerReader(
    python309Archive(
      storedMember("option".repeat(200_000), "o", Buffer.from("unexpected")),
    ),
    async (_reader, _handle, path) => {
      const failure: unknown = await scanCanonicalArtifactInventory(path).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected a parser failure");
      expect(failure.reason).toBe("integrity");
      expect(failure.message.length).toBeLessThan(128);
      expect(failure.message).toContain("table index 0");
    },
  );
});

for (const typeCode of ["o", "d"] as const) {
  it.each(["stored", "compressed", "flag-only"])(
    `rejects local payload/compression on ${typeCode} declarations (%s)`,
    async (mode) => {
      const bytes = python309Archive({
        name: typeCode === "d" ? "../owner:member" : "pyi-option",
        typeCode,
        payload:
          mode === "flag-only" ? Buffer.alloc(0) : Buffer.from("local payload"),
        compress: mode === "compressed",
      });
      if (mode === "flag-only") {
        const archiveStart = 64;
        const toc = bytes.readUInt32BE(bytes.length - 88 + 12);
        bytes[archiveStart + toc + 16] = 1;
      }
      await withPyInstallerReader(bytes, async (_reader, _handle, path) => {
        await expect(
          scanCanonicalArtifactInventory(path),
        ).rejects.toMatchObject({
          reason: "integrity",
          integrityCheck: "layout-consistency",
        });
      });
    },
  );
  it(`does not claim a destination case collision for a ${typeCode} query path`, async () => {
    const logical = `__pyinstaller__/${typeCode === "o" ? "runtime-options" : "dependencies"}/0`;
    const realPath = logical.toUpperCase();
    const payload = Buffer.from("real file");
    await withPyInstallerReader(
      python309Archive(
        storedMember(
          typeCode === "d" ? "../owner:member" : "pyi-option",
          typeCode,
        ),
        storedDataMember(realPath, payload),
      ),
      async (_reader, _handle, path) => {
        const inventory = await scanCanonicalArtifactInventory(path);
        expect(
          [
            ...inventory.limitations,
            ...inventory.occurrences.flatMap((row) => row.limitations),
          ].some((note) => note.includes("case-insensitive destination")),
        ).toBe(false);
        const { output } = await extracted(path, inventory);
        expect(
          Buffer.compare(await readFile(join(output, realPath)), payload),
        ).toBe(0);
      },
    );
  });
}

it("keeps genuine destination collisions on files without annotating same-path metadata", async () => {
  const logical = "__pyinstaller__/runtime-options/0";
  await withPyInstallerReader(
    python309Archive(
      storedMember("pyi-option", "o"),
      ...[logical, logical.toUpperCase()].map((name) =>
        storedDataMember(name, Buffer.from(name)),
      ),
    ),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(
        inventory.limitations.some((note) =>
          note.includes("case-insensitive destination"),
        ),
      ).toBe(true);
      const metadata = inventory.occurrences.find(
        (row) => row.entry_kind === "metadata",
      );
      expect(
        metadata?.limitations.some((note) =>
          note.includes("case-insensitive destination"),
        ),
      ).toBe(false);
      const files = inventory.occurrences.filter(
        (row) => row.entry_kind === "file" && row.logical_path !== ".",
      );
      expect(files.map((row) => row.logical_path).sort()).toEqual(
        [logical, logical.toUpperCase()].sort(),
      );
      expect(
        files.every((row) =>
          row.limitations.some((note) =>
            note.includes("case-insensitive destination"),
          ),
        ),
      ).toBe(true);
    },
  );
});

it("anchors declarations to their source container rather than a same-named directory", async () => {
  await withPyInstallerReader(
    python309Archive(
      storedMember("../owner:member", "d"),
      storedMember(
        "__pyinstaller__",
        "z",
        pyzArchive({
          magic: PYTHON_39_MAGIC,
          modules: [
            { name: "dependencies", typeCode: 3, body: Buffer.alloc(0) },
          ],
        }),
      ),
    ),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      const root = occurrenceAt(inventory, ".");
      const directory = occurrenceAt(inventory, "__pyinstaller__/dependencies");
      const metadata = inventory.occurrences.find(
        (row) => row.entry_kind === "metadata",
      );
      expect(directory).toBeDefined();
      expect(root).toBeDefined();
      expect(metadata).toBeDefined();
      expect(metadata?.parent_occurrence_id).toBe(root?.occurrence_id);
      expect(metadata?.parent_occurrence_id).not.toBe(directory?.occurrence_id);
    },
  );
});

it("resolves a unique source-map file despite a metadata query-path alias", async () => {
  const logical = "__pyinstaller__/runtime-options/0";
  await withPyInstallerReader(
    python309Archive(
      storedMember("pyi-option", "o"),
      storedDataMember(logical, Buffer.from("let value = 1;")),
      storedDataMember(
        logical + ".map",
        Buffer.from(
          JSON.stringify({
            version: 3,
            sources: ["source.js"],
            names: [],
            mappings: "AAAA",
          }),
        ),
      ),
    ),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      const source = inventory.occurrences.find(
        (row) => row.logical_path === logical && row.entry_kind === "file",
      );
      const map = occurrenceAt(inventory, logical + ".map");
      expect(source?.artifact_id).toBeTruthy();
      expect(map).toBeDefined();
      expect(
        inventory.edges.find(
          (edge) => edge.occurrence_id === map?.occurrence_id,
        ),
      ).toMatchObject({
        relation: "maps-source",
        parent_artifact_id: source?.artifact_id,
      });
      expect(
        map?.limitations.some((note) => note.includes("multiple occurrences")),
      ).toBe(false);
    },
  );
});

it.each(["x", "s", "empty-module"])(
  "does not treat a same-named %s as a crypto-key module",
  async (kind) => {
    await withPyInstallerReader(
      python309Archive(
        storedMember(
          "pyimod00_crypto_key",
          kind === "empty-module" ? "m" : kind,
          kind === "empty-module"
            ? Buffer.alloc(0)
            : Buffer.from("ordinary content"),
        ),
        storedPyzMember({
          magic: PYTHON_39_MAGIC,
          modules: [
            {
              name: "app",
              typeCode: 0,
              body: Buffer.from("readable module"),
            },
          ],
        }),
      ),
      async (_reader, _handle, path) => {
        const inventory = await scanCanonicalArtifactInventory(path);
        expect(occurrenceAt(inventory, ".")?.format_metadata).toMatchObject({
          encryption_marker_present: false,
        });
        expect(occurrenceAt(inventory, "PYZ.pyz/app.pyc")).toMatchObject({
          encrypted: false,
          hash_status: "verified",
          format_metadata: { encryption_source: null },
        });
        const { output } = await extracted(path, inventory);
        expect(
          Buffer.compare(
            (await readFile(join(output, "PYZ.pyz/app.pyc"))).subarray(16),
            Buffer.from("readable module"),
          ),
        ).toBe(0);
      },
    );
  },
);

it.each([
  "module-in-toc",
  "module-crossing-toc",
  "namespace-in-toc",
  "namespace-past-image",
])("rejects PYZ positions outside the payload region (%s)", async (kind) => {
  const image = pyzArchive({
    magic: PYTHON_39_MAGIC,
    modules: [
      {
        name: "app",
        typeCode: kind.startsWith("namespace") ? 3 : 0,
        body: Buffer.from("payload"),
      },
    ],
  });
  const toc = image.readUInt32BE(8);
  if (kind === "module-crossing-toc")
    image.writeInt32LE(toc - PYZ_FIXTURE_HEADER_BYTES + 1, image.length - 4);
  else
    image.writeInt32LE(
      kind === "namespace-past-image" ? image.length + 1 : toc + 1,
      image.length - 9,
    );
  await withPyInstallerReader(image, async (_reader, handle) => {
    await expect(
      readPyzArchive(handle, 0, image.length),
    ).resolves.toMatchObject({
      ok: false,
      error: { reason: "integrity", integrityCheck: "layout-consistency" },
    });
  });
});

it.each([false, true])(
  "preserves PYZ role paths, bytecode and encryption with marker %s",
  async (marker) => {
    const body = Buffer.from("role payload");
    await withPyInstallerReader(
      python309Archive(
        ...(marker
          ? [storedMember("pyimod00_crypto_key", "m", Buffer.from("key"))]
          : []),
        storedPyzMember({
          magic: PYTHON_39_MAGIC,
          modules: [
            { name: "app.mod", typeCode: 0, body },
            { name: "app.pkg", typeCode: 1, body },
            { name: "assets/config.json", typeCode: 2, body },
            { name: "app.ns", typeCode: 3, body: Buffer.alloc(0) },
          ],
        }),
      ),
      async (reader, _handle, path) => {
        const entries = await collectEntries(reader);
        const inventory = await scanCanonicalArtifactInventory(path);
        for (const [logicalPath, code, bytecode] of [
          ["PYZ.pyz/app/mod.pyc", 0, true],
          ["PYZ.pyz/app/pkg/__init__.pyc", 1, true],
          ["PYZ.pyz/assets/config.json", 2, false],
          ["PYZ.pyz/app/ns", 3, false],
        ] as const) {
          const entry = entries.find(
            (candidate) => candidate.path === logicalPath,
          );
          expect(entry).toMatchObject({
            encrypted: code === 3 ? false : marker,
            formatMetadata: {
              type_code: code,
              bytecode_header: bytecode
                ? marker
                  ? "unknown"
                  : "derived"
                : "not-bytecode",
            },
          });
          expect(occurrenceAt(inventory, logicalPath)).toMatchObject({
            entry_kind: code === 3 ? "metadata" : "file",
            encrypted: code === 3 ? false : marker,
            format_metadata: { type_code: code },
          });
          if (!marker && code !== 3) {
            const bytes = await buffer(await reader.open(entry!));
            expect(bytes.subarray(bytecode ? 16 : 0).equals(body)).toBe(true);
            if (bytecode)
              expect(bytes.subarray(0, 4).equals(PYTHON_39_MAGIC)).toBe(true);
          }
        }
      },
    );
  },
);

it.each([
  {
    name: "recognized opaque magic agrees with cookie",
    cookie: 309,
    magic: PYTHON_39_MAGIC,
    version: "3.9",
    conflict: false,
    derived: true,
  },
  {
    name: "recognized opaque magic disagrees with cookie",
    cookie: 312,
    magic: PYTHON_39_MAGIC,
    version: "3.9",
    conflict: false,
    derived: false,
  },
  {
    name: "unknown opaque magic with invalid TOC",
    cookie: 309,
    magic: Buffer.alloc(4),
    version: null,
    conflict: false,
    derived: false,
  },
  {
    name: "recognized opaque siblings disagree",
    cookie: 309,
    magic: PYTHON_39_MAGIC,
    version: "3.9",
    conflict: true,
    derived: false,
  },
])(
  "retains PYZ header evidence: $name",
  async ({ cookie, magic, version, conflict, derived }) => {
    const toc = Buffer.from([0x4e]);
    const payload = pyzArchive({ magic, modules: [], toc });
    if (version === null) payload.writeUInt32BE(0xffffffff, 8);
    await withPyInstallerReader(
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: cookie,
        members: [
          storedMember("hello", "s", Buffer.from("entry script")),
          { name: "PYZ.pyz", typeCode: "z", payload, compress: true },
          ...(conflict
            ? [
                storedMember(
                  "other.pyz",
                  "z",
                  pyzArchive({
                    magic: Buffer.from("f30d0d0a", "hex"),
                    modules: [],
                    toc,
                  }),
                ),
              ]
            : []),
        ],
      }),
      async (_reader, _handle, path) => {
        const inventory = await scanCanonicalArtifactInventory(path);
        expect(inventory.coverage.status).toBe("unknown");
        const opaque = occurrenceAt(inventory, "PYZ.pyz");
        if (version !== null)
          expect(opaque?.limitations.join(" ")).toContain(
            "uses a type outside the supported subset",
          );
        expect(opaque).toMatchObject({
          entry_kind: "file",
          hash_status: "verified",
          source_location: null,
          format_metadata: {
            compression_flag: 1,
            pyz_status: "opaque",
            pyz_sha256: createHash("sha256").update(payload).digest("hex"),
            pyz_python_magic: magic.toString("hex"),
            pyz_python_version: version,
            pyz_entry_count: null,
          },
        });
        expect(occurrenceAt(inventory, "hello")?.format_metadata).toMatchObject(
          {
            bytecode_header: derived ? "derived" : "unknown",
            bytecode_magic: derived ? magic.toString("hex") : null,
          },
        );
        if (conflict)
          expect(
            occurrenceAt(inventory, "other.pyz")?.format_metadata,
          ).toMatchObject({
            pyz_status: "opaque",
            pyz_python_version: "3.13",
            pyz_python_magic: "f30d0d0a",
          });
      },
    );
  },
);

it("keeps a namespace declaration beside a file at the same path", async () => {
  await withPyInstallerReader(
    python309Archive(
      storedPyzMember({
        magic: PYTHON_39_MAGIC,
        modules: [{ name: "ns", typeCode: 3, body: Buffer.alloc(0) }],
      }),
      storedDataMember("PYZ.pyz/ns", Buffer.from("outer data")),
    ),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(inventory.coverage.status).toBe("complete");
      const rows = inventory.occurrences.filter(
        (row) => row.logical_path === "PYZ.pyz/ns",
      );
      const namespace = rows.find((row) => row.entry_kind === "metadata");
      const file = rows.find((row) => row.entry_kind === "file");
      expect(rows).toHaveLength(2);
      expect(namespace).toMatchObject({
        artifact_id: null,
        format_metadata: {
          container: "pyz",
          container_name: "PYZ.pyz",
          index: 0,
          source_name: "ns",
          type_code: 3,
        },
      });
      expect(file).toMatchObject({
        hash_status: "verified",
        format_metadata: {
          container: "carchive",
          index: 1,
          source_name: "PYZ.pyz/ns",
          type_code: "x",
        },
      });
      expect(namespace?.occurrence_id).not.toBe(file?.occurrence_id);
      const { output } = await extracted(path, inventory);
      expect(await readFile(join(output, "PYZ.pyz/ns"), "utf8")).toBe(
        "outer data",
      );
    },
  );
});

it("maps Windows source names of a distant PE carrier to portable paths", async () => {
  const stored = Buffer.from("stored bytes");
  const icon = Buffer.from("icon bytes");
  const module = Buffer.from("module bytes");
  const members = [
    ["pkg/data.bin", String.raw`pkg\data.bin`, stored],
    ["PYZ.pyz/res/icon.bin", String.raw`res\icon.bin`, icon],
    [
      "PYZ.pyz/pkg/mod.pyc",
      "pkg.mod",
      Buffer.concat([PYTHON_39_MAGIC, Buffer.alloc(12), module]),
    ],
  ] as const;
  await withPyInstallerReader(
    cArchiveExecutable({
      carrier: "pe",
      peHeaderOffset: 8_190,
      layout: "2.1",
      pythonVersion: 309,
      members: [
        storedPyzMember({
          magic: PYTHON_39_MAGIC,
          modules: [
            { name: members[1][1], typeCode: 2, body: icon },
            { name: "pkg.mod", typeCode: 0, body: module },
          ],
        }),
        storedDataMember(members[0][1], stored),
      ],
    }),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(inventory.manifest.root_format).toBe("pyinstaller");
      expect(inventory.coverage.status).toBe("complete");
      const location = occurrenceAt(inventory, members[0][0])?.source_location;
      expect(location?.length).toBe(stored.length);
      expect(
        (await readFile(path))
          .subarray(location!.offset)
          .subarray(0, stored.length)
          .equals(stored),
      ).toBe(true);
      const { output, result } = await extracted(path, inventory);
      for (const [logicalPath, sourceName, bytes] of members) {
        expect(occurrenceAt(inventory, logicalPath)).toMatchObject({
          hash_status: "verified",
          source_path: sourceName,
          format_metadata: { source_name: sourceName },
        });
        expect((await readFile(join(output, logicalPath))).equals(bytes)).toBe(
          true,
        );
        expect(
          result.artifacts.find((item) => item.relative_path === logicalPath),
        ).toMatchObject({
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes_written: bytes.length,
        });
      }
    },
  );
});

it("retains legacy namespace payload extents without materializing them", async () => {
  const image = pyzArchive({
    magic: PYTHON_39_MAGIC,
    modules: [
      {
        name: "ns",
        typeCode: 3,
        legacyNamespacePayload: true,
        body: Buffer.from("legacy namespace code object"),
      },
    ],
  });
  const length = image.readInt32LE(image.length - 4);
  expect(length).toBeGreaterThan(0);
  await withPyInstallerReader(
    python309Archive(storedMember("PYZ.pyz", "z", image)),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(occurrenceAt(inventory, "PYZ.pyz/ns")).toMatchObject({
        entry_kind: "metadata",
        declared_size: 0,
        compressed_size: length,
        format_metadata: {
          relative_offset: PYZ_FIXTURE_HEADER_BYTES,
          type_code: 3,
          compression_flag: 1,
        },
        limitations: expect.arrayContaining([
          expect.stringContaining("not materialized"),
        ]),
      });
      const { result } = await extracted(path, inventory);
      expect(result.artifacts).toEqual([]);
    },
  );
});

it.each(["magic", "marshal"])(
  "retains unknown traversal coverage for an opaque PYZ %s",
  async (kind) => {
    const known = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [{ name: "known", typeCode: 0, body: Buffer.from("known") }],
    });
    const opaque = pyzArchive({
      magic: kind === "magic" ? Buffer.alloc(4) : PYTHON_39_MAGIC,
      modules: [],
      ...(kind === "marshal" ? { toc: Buffer.from([0x4e]) } : {}),
    });
    await withPyInstallerReader(
      python309Archive(
        storedMember("known.pyz", "z", known),
        storedMember("opaque.pyz", "z", opaque),
      ),
      async (reader, _root, path) => {
        for (let run = 0; run < 2; run++) {
          const observed: unknown[] = [];
          const listed: ArtifactEntry[] = [];
          for await (const entry of reader.entries(undefined, {
            onCoverage: (coverage) => observed.push(coverage),
          }))
            listed.push(entry);
          expect(listed).toHaveLength(3);
          expect(observed).toEqual([
            expect.objectContaining({ status: "unknown" }),
          ]);
        }
        const inventory = await scanCanonicalArtifactInventory(path);
        expect(inventory.coverage).toMatchObject({ status: "unknown" });
        expect(inventory.limitations.join(" ")).toContain("opaque");
        expect(occurrenceAt(inventory, "known.pyz/known.pyc")).toMatchObject({
          hash_status: "verified",
        });
        expect(
          occurrenceAt(inventory, "opaque.pyz")?.format_metadata,
        ).toMatchObject({ pyz_status: "opaque" });
      },
    );
  },
);

it.each([false, true])(
  "derives namespace encryption from stored payload and the marker (%s)",
  async (marker) => {
    const image = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [
        {
          name: "legacy",
          typeCode: 3,
          legacyNamespacePayload: true,
          body: Buffer.from("declared namespace payload"),
        },
        { name: "empty", typeCode: 3, body: Buffer.alloc(0) },
      ],
    });
    await withPyInstallerReader(
      python309Archive(
        ...(marker
          ? [
              storedMember(
                "pyimod00_crypto_key",
                "m",
                Buffer.from("key module"),
              ),
            ]
          : []),
        storedMember("PYZ.pyz", "z", image),
      ),
      async (_reader, _root, path) => {
        const inventory = await scanCanonicalArtifactInventory(path);
        expect(occurrenceAt(inventory, "PYZ.pyz/legacy")).toMatchObject({
          entry_kind: "metadata",
          encrypted: marker,
          compressed_size: expect.any(Number),
          format_metadata: {
            bytecode_magic: null,
            encryption_source: marker ? "carchive-marker" : null,
          },
        });
        expect(occurrenceAt(inventory, "PYZ.pyz/empty")).toMatchObject({
          entry_kind: "metadata",
          encrypted: false,
          compressed_size: 0,
          format_metadata: { encryption_source: null },
        });
        const { result } = await extracted(path, inventory);
        expect(result.artifacts.map((item) => item.relative_path)).toEqual(
          marker ? ["pyimod00_crypto_key"] : [],
        );
      },
    );
  },
);

it.each([
  ["sequence", Buffer.from("5ba1860100", "hex")],
  ["string", Buffer.from("7501000100", "hex")],
  [
    "depth",
    Buffer.concat([
      ...Array.from({ length: 18 }, () => Buffer.from([0x29, 1])),
      Buffer.from("6900000000", "hex"),
    ]),
  ],
  [
    "nodes",
    Buffer.concat([
      Buffer.from("5ba0860100", "hex"),
      Buffer.alloc(100_000 * 5).fill(Buffer.from("6900000000", "hex")),
    ]),
  ],
])(
  "preserves the marshal %s resource failure through inventory",
  async (_guard, toc) => {
    await withPyInstallerReader(
      python309Archive(
        storedPyzMember({ magic: PYTHON_39_MAGIC, modules: [], toc }),
      ),
      async (_reader, _handle, path) => {
        await expect(
          scanCanonicalArtifactInventory(path),
        ).rejects.toMatchObject({
          reason: "limit",
          message: expect.stringContaining("PYZ marshal"),
        });
      },
    );
  },
);

it.each([1, 2])(
  "rejects namespace data extending into the table (length %s)",
  async (length) => {
    const image = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [{ name: "ns", typeCode: 3, body: Buffer.alloc(0) }],
    });
    image.writeInt32LE(PYZ_FIXTURE_HEADER_BYTES, image.length - 9);
    image.writeInt32LE(length, image.length - 4);
    await withPyInstallerReader(
      python309Archive(storedMember("PYZ.pyz", "z", image)),
      async (_reader, _handle, path) => {
        await expect(
          scanCanonicalArtifactInventory(path),
        ).rejects.toMatchObject({
          reason: "integrity",
          integrityCheck: "layout-consistency",
        });
      },
    );
  },
);

it("retains the producer's nonzero namespace offset without inventing data", async () => {
  await withPyInstallerReader(
    python309Archive(
      storedPyzMember({
        magic: PYTHON_39_MAGIC,
        modules: [{ name: "ns", typeCode: 3, body: Buffer.alloc(0) }],
      }),
    ),
    async (_reader, _handle, path) => {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(occurrenceAt(inventory, "PYZ.pyz/ns")).toMatchObject({
        entry_kind: "metadata",
        declared_size: 0,
        compressed_size: 0,
        format_metadata: {
          relative_offset: PYZ_FIXTURE_HEADER_BYTES,
          type_code: 3,
          compression_flag: 0,
        },
      });
    },
  );
});

it("retains multipackage references as distinct unresolved declarations", async () => {
  const names = [
    "../owner/app:assets/x:y",
    "../owner/app:assets/x:y",
    "missing-colon",
    ":empty-owner",
  ];
  await withPyInstallerReader(
    python309Archive(
      ...names.map((name) => ({
        name,
        typeCode: "d",
        payload: Buffer.alloc(0),
        compress: false,
      })),
    ),
    async (reader) => {
      const entries = await collectEntries(reader);
      expect(reader.formatMetadata()).toMatchObject({
        external_dependency_count: names.length,
        runtime_option_count: 0,
      });
      expect(new Set(entries.map((entry) => entry.adapterKey)).size).toBe(
        names.length,
      );
      for (const [index, entry] of entries.entries()) {
        expect(entry.kind).toBe("metadata");
        expect(entry.path).toBe(
          `__pyinstaller__/dependencies/${String(index)}`,
        );
        expect(entry.formatMetadata).toMatchObject({
          source_name: names[index],
          type_code: "d",
          dependency_status: index < 2 ? "unresolved" : "invalid-reference",
          dependency_archive: index < 2 ? "../owner/app" : null,
          dependency_member: index < 2 ? "assets/x:y" : null,
        });
        await expect(reader.open(entry)).rejects.toMatchObject({
          reason: "path",
        });
      }
    },
  );
});

for (const container of ["carchive", "outer-pyz", "inner-pyz"] as const) {
  it.each(["junk", "second-stream"])(
    `rejects unused compressed input in ${container} (%s)`,
    async (suffixKind) => {
      const suffix =
        suffixKind === "junk"
          ? Buffer.from("trailing bytes")
          : deflateSync(Buffer.from("another stream"));
      const body = Buffer.from("first stream");
      const image = pyzArchive({
        magic: PYTHON_39_MAGIC,
        modules: [
          {
            name: "app",
            typeCode: 0,
            body,
            ...(container === "inner-pyz" ? { compressedSuffix: suffix } : {}),
          },
        ],
      });
      const bytes = python309Archive({
        name: container === "carchive" ? "data" : "PYZ.pyz",
        typeCode: container === "carchive" ? "x" : "z",
        payload: container === "carchive" ? body : image,
        compress: container !== "inner-pyz",
        ...(container === "inner-pyz" ? {} : { compressedSuffix: suffix }),
      });
      await withPyInstallerReader(bytes, async (reader) => {
        const consume = async () => {
          for await (const entry of reader.entries())
            if (entry.kind === "file") await buffer(await reader.open(entry));
        };
        await expect(consume()).rejects.toMatchObject({
          reason: "integrity",
          integrityCheck: "layout-consistency",
        });
      });
    },
  );
}

it("fills successful short reads through actual classification, TOCs and selected module hashing", async () => {
  const bytes = python309Archive(
    storedPyzMember({
      magic: PYTHON_39_MAGIC,
      modules: [{ name: "app", typeCode: 0, body: Buffer.from("module body") }],
    }),
  );
  await withPyInstallerReader(bytes, async (_reader, handle, path) => {
    const read = handle.read;
    let shortReads = 0;
    const spy = vi
      .spyOn(Object.getPrototypeOf(handle), "read")
      .mockImplementation(function (this: unknown, ...args: unknown[]) {
        if (typeof args[2] === "number" && args[2] > 7) {
          args[2] = 7;
          shortReads += 1;
        }
        return Reflect.apply(read, this, args);
      });
    try {
      const inventory = await scanCanonicalArtifactInventory(path);
      expect(inventory.manifest.root_format).toBe("pyinstaller");
      expect(occurrenceAt(inventory, "PYZ.pyz/app.pyc")).toMatchObject({
        hash_status: "verified",
        format_metadata: { source_name: "app" },
      });
      expect(shortReads).toBeGreaterThan(20);
    } finally {
      spy.mockRestore();
    }
  });
});

it("distinguishes actual EOF after a short PYZ header read", async () => {
  const bytes = pyzArchive({ magic: PYTHON_39_MAGIC, modules: [] });
  await withPyInstallerReader(bytes, async (_reader, handle) => {
    const read = handle.read.bind(handle);
    let calls = 0;
    const spy = vi
      .spyOn(handle, "read")
      .mockImplementation((...args: unknown[]) => {
        calls += 1;
        if (calls > 1)
          return Promise.resolve({ bytesRead: 0, buffer: args[0] });
        args[2] = 3;
        return Reflect.apply(read, handle, args);
      });
    try {
      await expect(
        readPyzArchive(handle, 0, bytes.length),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          reason: "truncated",
          message: expect.stringContaining("header"),
          site: expect.objectContaining({
            availableBytes: 3,
            requiredBytes: 12,
          }),
        },
      });
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});

it("retains native I/O failure after a short read and simultaneous cancellation", async () => {
  const bytes = pyzArchive({ magic: PYTHON_39_MAGIC, modules: [] });
  await withPyInstallerReader(bytes, async (_reader, handle) => {
    const read = handle.read.bind(handle),
      caller = new AbortController();
    const failure = Object.assign(new Error("late native EIO"), {
      code: "EIO",
    });
    let calls = 0;
    const spy = vi
      .spyOn(handle, "read")
      .mockImplementation((...args: unknown[]) => {
        calls += 1;
        if (calls > 1) {
          caller.abort(new Error("caller leaves"));
          return Promise.reject(failure);
        }
        args[2] = 3;
        return Reflect.apply(read, handle, args);
      });
    try {
      await expect(
        readPyzArchive(handle, 0, bytes.length, caller.signal),
      ).rejects.toMatchObject({ reason: "io", cause: failure });
    } finally {
      spy.mockRestore();
    }
  });
});

it("rejects path-component expansion before normalization or consumer trie allocation", async () => {
  await withPyInstallerReader(
    python309Archive(
      storedDataMember("a/".repeat(100_000) + "x", Buffer.alloc(0)),
    ),
    async (reader) => {
      const list = async () => {
        for await (const entry of reader.entries()) void entry;
      };
      await expect(list()).rejects.toMatchObject({
        reason: "limit",
        boundary: "memory",
        message: expect.stringContaining("namespace budget"),
      });
    },
  );
});

it.each([true, false])(
  "extracts a real file sharing a metadata query path (option first: %s)",
  async (optionFirst) => {
    const path = `__pyinstaller__/runtime-options/${optionFirst ? "0" : "1"}`;
    const option = storedMember("pyi-option value", "o");
    const file = storedDataMember(path, Buffer.from("real file payload"));
    await withPyInstallerReader(
      python309Archive(...(optionFirst ? [option, file] : [file, option])),
      async (_reader, _handle, source) => {
        const inventory = await scanCanonicalArtifactInventory(source);
        const { output } = await extracted(source, inventory);
        expect(
          Buffer.compare(await readFile(join(output, path)), file.payload),
        ).toBe(0);
      },
    );
  },
);

it("reserves possible case-annotation expansion along deep sibling paths", async () => {
  const names = ["a/".repeat(4000) + "x", "A/".repeat(4000) + "X"];
  await withPyInstallerReader(
    python309Archive(
      ...names.map((name) => storedDataMember(name, Buffer.alloc(0))),
    ),
    async (reader) => {
      const list = async () => {
        for await (const entry of reader.entries()) void entry;
      };
      await expect(list()).rejects.toMatchObject({
        reason: "limit",
        boundary: "memory",
      });
    },
  );
});

it.each([false, true])(
  "measures the decoded short PYZ header (compressed %s)",
  async (compress) => {
    const payload = Buffer.from("PYZ\0abcd", "latin1");
    const bytes = python309Archive({
      name: "PYZ.pyz",
      typeCode: "z",
      payload,
      compress,
    });
    await expect(
      withPyInstallerReader(bytes, async (reader) => {
        await collectEntries(reader);
      }),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        field: "pyz_header",
        extent: { availableBytes: 8, requiredBytes: 12 },
      },
    });
  },
);

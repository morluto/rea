import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { lz4DistanceFixture } from "../../tests/fixtures/lz4Distance.js";
import { buffer, text } from "node:stream/consumers";
import { Worker } from "node:worker_threads";

import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  buildUnityFs,
  encodeUnityLzmaWithEndMarker,
  type UnityFsMember,
} from "../../tests/fixtures/unityfs.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";

import { UnityFsArtifactReader } from "./UnityFsArtifactReader.js";

const withReader = async <T>(
  bytes: Buffer,
  use: (reader: UnityFsArtifactReader) => Promise<T>,
): Promise<T> => {
  const reader = closedAfterTest(
    new UnityFsArtifactReader(
      await createTestTempFile("rea-unityfs-", "content.bundle", bytes),
    ),
  );
  return await use(reader);
};

const members: readonly UnityFsMember[] = [
  { path: "CAB-b0b0e3d3930da9dc163f811e1cd9c0c2", data: "serialized" },
  { path: "main.resS", data: "resource bytes" },
  { path: "empty.sharedAssets", data: "" },
];

const expectLzmaMemberContents = (bytes: Buffer) =>
  withReader(bytes, async (reader) => {
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(members.length);
    for (const [index, entry] of entries.entries()) {
      const stream = await reader.open(entry);
      expect(await text(stream)).toBe(
        typeof members[index]!.data === "string"
          ? members[index]!.data
          : members[index]!.data.toString("utf8"),
      );
    }
  });

describe("UnityFsArtifactReader", () => {
  it("preserves a directory node as a directory rather than declaring encryption", async () => {
    await withReader(
      buildUnityFs([
        { path: "assets", data: "", flags: 1 },
        { path: "assets/data.bin", data: "bytes", flags: 4 },
      ]),
      async (reader) => {
        const entries = await collectEntries(reader);
        expect(entries).toEqual([
          expect.objectContaining({
            path: "assets",
            kind: "directory",
            encrypted: false,
          }),
          expect.objectContaining({
            path: "assets/data.bin",
            kind: "file",
            encrypted: false,
          }),
        ]);
        expect(await text(await reader.open(entries[1]!))).toBe("bytes");
      },
    );
  });

  it("accepts consecutive dots within a safe filename", async () => {
    await withReader(
      buildUnityFs([{ path: "data..bin", data: "bytes" }]),
      async (reader) => {
        const [entry] = await collectEntries(reader);
        expect(entry?.path).toBe("data..bin");
        expect(await text(await reader.open(entry!))).toBe("bytes");
      },
    );
  });

  it("retains unknown directory facts instead of reporting zero blocks or offsets", async () => {
    await withReader(
      buildUnityFs(members, { flags: 0x1400 | 0x43 }),
      async (reader) => {
        await collectEntries(reader);
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "encrypted",
          block_count: null,
          data_start: null,
        });
      },
    );
  });

  it("does not interpret a legacy encryption declaration as modern padding", async () => {
    await withReader(
      buildUnityFs(members, { engineVersion: "2019.4.20f1", flags: 0x243 }),
      async (reader) => {
        expect(await collectEntries(reader)).toEqual([]);
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "encrypted",
        });
      },
    );
  });

  it.each([
    { engineVersion: "2022.3.62t19", flags: 0x243, status: "available" },
    { engineVersion: "2022.3.62t19", flags: 0x1443, status: "encrypted" },
    {
      engineVersion: "2022.3.62x1",
      flags: 0x243,
      status: "unsupported-layout",
    },
  ])(
    "reads flags $flags of $engineVersion as $status",
    async ({ engineVersion, flags, status }) => {
      await withReader(
        buildUnityFs(members, { engineVersion, flags }),
        async (reader) => {
          const entries = await collectEntries(reader);
          const contents = [];
          for (const entry of entries)
            contents.push({
              path: entry.path,
              data: await text(await reader.open(entry)),
            });
          expect(contents).toEqual(
            status === "available"
              ? members.map(({ path, data }) => ({ path, data }))
              : [],
          );
          expect(reader.formatMetadata()).toMatchObject({
            engine_version: engineVersion,
            directory_status: status,
          });
        },
      );
    },
  );

  it("leaves ambiguous producer flag semantics unknown", async () => {
    await withReader(
      buildUnityFs(members, { engineVersion: "0.0.0", flags: 0x243 }),
      async (reader) => {
        expect(await collectEntries(reader)).toEqual([]);
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "unsupported-layout",
        });
      },
    );
  });
});

describe("UnityFS payloads and malformed declarations", () => {
  it.each([
    ["lz4hc table and blocks", {}],
    [
      "uncompressed table and blocks",
      { blocksInfoCompression: 0, blockCompression: 0 },
    ],
    ["uncompressed blocks", { blockCompression: 0 }],
    ["blocks-info at the end", { blocksInfoAtEnd: true }],
    ["aligned header without data padding", { flags: 0x43 }],
    ["format 6 without padding alignment", { formatVersion: 6, flags: 3 }],
  ] as const)("lists and reads every member with %s", async (_, options) => {
    await withReader(buildUnityFs(members, options), async (reader) => {
      const entries = await collectEntries(reader);
      expect(entries.map(({ path }) => path)).toEqual(
        members.map(({ path }) => path),
      );
      expect(entries.every(({ byteOffset }) => byteOffset === null)).toBe(true);
      expect(reader.formatMetadata()).toMatchObject({
        kind: "unityfs",
        format_version: "formatVersion" in options ? options.formatVersion : 8,
        engine_version: "2021.3.32f1c1",
        directory_status: "available",
      });
      const contents = await Promise.all(
        entries.map(async (entry) => text(await reader.open(entry))),
      );
      expect(contents).toEqual(members.map(({ data }) => data));
    });
  });

  it("reads a member spanning multiple compressed blocks", async () => {
    const big = Buffer.alloc(131072 * 2 + 500, 0x61);
    await withReader(
      buildUnityFs([{ path: "big.resS", data: big }]),
      async (reader) => {
        const [entry] = await collectEntries(reader);
        if (entry === undefined) throw new Error("expected one entry");
        const stream = await reader.open(entry);
        expect((await buffer(stream)).equals(big)).toBe(true);
      },
    );
  });

  it("reads a liblz4 block with a 513-byte match distance", async () => {
    const { source, encoded } = await lz4DistanceFixture();
    await withReader(
      buildUnityFs([{ path: "payload.bin", data: source }], {
        blockCompression: 2,
        blocksInfoCompression: 0,
        encodeBlock: (input) => {
          expect(input.equals(source)).toBe(true);
          return encoded;
        },
      }),
      async (reader) => {
        const [entry] = await collectEntries(reader);
        const bytes = await buffer(await reader.open(entry!));
        expect(bytes.equals(source)).toBe(true);
      },
    );
  });

  it("preserves format and node metadata facts", async () => {
    await withReader(buildUnityFs(members), async (reader) => {
      const entries = await collectEntries(reader);
      const metadata = reader.formatMetadata();
      expect(metadata).toMatchObject({
        signature: "UnityFS",
        player_version: "5.x.x",
        block_count: 1,
        blocks_info_at_end: false,
      });
      expect(metadata?.data_hash).toMatch(/^[0-9a-f]{32}$/u);
      expect(entries[0]?.formatMetadata).toMatchObject({
        kind: "unityfs-entry",
        index: 0,
        source_path: members[0]?.path,
        declared_offset: 0,
      });
      const first = members[0];
      if (first === undefined || typeof first.data !== "string")
        throw new Error("expected a string fixture member");
      expect(entries[1]?.formatMetadata).toMatchObject({
        declared_offset: first.data.length,
      });
    });
  });
});

describe("UnityFS unavailable and malformed directories", () => {
  it("classifies and reports a signature cut before its terminator as truncated", async () => {
    const bytes = Buffer.from("UnityFS", "latin1");
    expect(classifyArtifactBytesAtPath("bundle.bin", bytes)).toEqual({
      kind: "container",
      format: "unityfs",
    });
    const path = await createTestTempFile(
      "rea-unityfs-cut-",
      "bundle.bin",
      bytes,
    );
    await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "unityfs",
        detail: "UnityFS is truncated: header needs 8 bytes; the file has 7",
        offset: 0,
        field: "header",
        extent: { availableBytes: 7, requiredBytes: 8 },
      },
    });
  });

  it("reports cancellation during unavailable-directory coverage", async () => {
    await withReader(
      buildUnityFs(members, { flags: 0x1400 | 0x43 }),
      async (reader) => {
        const controller = new AbortController();
        const entries = reader
          .entries(controller.signal, {
            onCoverage: () => controller.abort(),
          })
          [Symbol.asyncIterator]();
        await expect(entries.next()).rejects.toMatchObject({
          reason: "cancelled",
        });
      },
    );
  });

  it("reports an encrypted directory as unknown coverage without entries", async () => {
    await withReader(
      buildUnityFs(members, { flags: 0x1400 | 0x43 }),
      async (reader) => {
        const { entries, coverage } = await collectEntriesWithCoverage(reader);
        expect(entries).toEqual([]);
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "encrypted",
        });
        expect(coverage).toEqual([
          expect.objectContaining({ status: "unknown" }),
        ]);
      },
    );
  });

  it("inventories an LZMA blocks-info table", async () => {
    await withReader(
      buildUnityFs(members, { blocksInfoCompression: 1 }),
      async (reader) => {
        const entries = await collectEntries(reader);
        expect(entries.map((entry) => entry.path)).toEqual(
          members.map((member) => member.path),
        );
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "available",
        });
      },
    );
  });

  it("decodes an LZMA-compressed member block", async () => {
    await expectLzmaMemberContents(
      buildUnityFs(members, { blockCompression: 1 }),
    );
  });

  it("decodes an LZMA member block that includes an end marker", async () => {
    await expectLzmaMemberContents(
      buildUnityFs(members, {
        blockCompression: 1,
        encodeBlock: encodeUnityLzmaWithEndMarker,
      }),
    );
  });

  it("refuses a malformed LZMA member block", async () => {
    await withReader(
      buildUnityFs([{ path: "broken", data: "payload" }], {
        blockCompression: 1,
        encodeBlock: () => Buffer.from([0x5d, 0, 0, 0, 1, 0, 0xff]),
      }),
      async (reader) => {
        const [entry] = await collectEntries(reader);
        if (entry === undefined) throw new Error("expected one entry");
        await expect(buffer(await reader.open(entry))).rejects.toMatchObject({
          reason: "malformed",
        });
      },
    );
  });

  it("reports an LZHAM blocks-info table as unknown coverage", async () => {
    await withReader(
      buildUnityFs(members, { blocksInfoCompression: 4 }),
      async (reader) => {
        const { entries, coverage } = await collectEntriesWithCoverage(reader);
        expect(entries).toEqual([]);
        expect(reader.formatMetadata()).toMatchObject({
          directory_status: "unsupported-compression",
        });
        expect(coverage).toEqual([
          expect.objectContaining({ status: "unknown" }),
        ]);
      },
    );
  });

  it.each([
    [
      "format 9 with a different block row layout",
      buildUnityFs(members, { formatVersion: 9 }),
      "unavailable",
    ],
    [
      "an unsupported format version",
      buildUnityFs(members, { formatVersion: 0x40 }),
      "unavailable",
    ],
    [
      "a declared size beyond the file",
      (() => {
        const bytes = buildUnityFs(members);
        bytes.writeBigUInt64BE(1n << 40n, 32);
        return bytes;
      })(),
      "truncated",
    ],
    [
      "a node count that cannot fit",
      buildUnityFs(members, { declaredNodeCount: 0xffff_ffff }),
      "malformed",
    ],
    ["bytes without a bundle", Buffer.from("not a unity bundle"), "malformed"],
  ])("refuses %s", async (_, bytes, reason) => {
    await withReader(bytes, async (reader) => {
      await expect(collectEntries(reader)).rejects.toMatchObject({ reason });
    });
  });
});

describe("UnityFsArtifactReader member streams", () => {
  it("types cancellation during a member read instead of crashing", async () => {
    const data = Buffer.alloc(4 * 1024 * 1024, 0x62);
    await withReader(
      buildUnityFs([{ path: "big.resS", data }]),
      async (reader) => {
        const [entry] = await collectEntries(reader);
        if (entry === undefined) throw new Error("expected one entry");
        const controller = new AbortController();
        const stream = await reader.open(entry, controller.signal);
        const chunks = stream[Symbol.asyncIterator]();
        await chunks.next();
        controller.abort();
        await expect(chunks.next()).rejects.toMatchObject({
          reason: "cancelled",
        });
      },
    );
  });

  it("refuses an entry that did not come from this reader", async () => {
    await withReader(buildUnityFs(members), async (reader) => {
      const [entry] = await collectEntries(reader);
      if (entry === undefined) throw new Error("expected one entry");
      await expect(
        reader.open({ ...entry, adapterKey: "unityfs-entry:99" }),
      ).rejects.toMatchObject({ reason: "integrity" });
    });
  });

  it("rejects a member cancelled during LZMA worker termination without caching it, then caches a fresh read", async () => {
    const expected = Buffer.from(
      "unityfs lzma finalization payload ".repeat(16),
    );
    const bundle = buildUnityFs([{ path: "lzma-member.bin", data: expected }], {
      blockCompression: 1,
    });
    let workersStarted = 0;
    let workerTerminations = 0;
    const terminationGate = phaseGate();
    const on = Worker.prototype.on;
    const onSpy = vi.spyOn(Worker.prototype, "on").mockImplementation(function (
      this: Worker,
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) {
      if (event === "message") workersStarted += 1;
      return on.call(this, event, listener);
    });
    const terminate = Worker.prototype.terminate;
    const terminateSpy = vi
      .spyOn(Worker.prototype, "terminate")
      .mockImplementation(async function (this: Worker) {
        workerTerminations += 1;
        if (workerTerminations === 1) await terminationGate.hold();
        return await terminate.call(this);
      });

    try {
      await withReader(bundle, async (reader) => {
        const [entry] = await collectEntries(reader);
        if (entry === undefined) throw new Error("expected one entry");

        const controller = new AbortController();
        const reason = new Error("abort during worker termination");
        const firstRead = buffer(await reader.open(entry, controller.signal));
        try {
          await terminationGate.reached(firstRead, "LZMA worker termination");
          controller.abort(reason);
        } finally {
          terminationGate.release();
        }

        await expect(firstRead).rejects.toMatchObject({
          reason: "cancelled",
          cause: reason,
        });
        expect(workersStarted).toBe(1);
        expect(workerTerminations).toBe(1);

        const secondBytes = await buffer(await reader.open(entry));
        expect(secondBytes.equals(expected)).toBe(true);
        expect(workersStarted).toBe(2);

        const thirdBytes = await buffer(await reader.open(entry));
        expect(thirdBytes.equals(expected)).toBe(true);
        expect(workersStarted).toBe(2);
      });
    } finally {
      terminationGate.release();
      terminateSpy.mockRestore();
      onSpy.mockRestore();
    }
  });
});

it.each([0, 2])(
  "keeps invalid node paths in decoded table coordinates with codec %i",
  async (blocksInfoCompression) => {
    const path = "asset-name";
    const bytes = buildUnityFs([{ path, data: "x" }], {
      blocksInfoCompression,
    });
    const storedPath = bytes.indexOf(path);
    expect(storedPath).toBeGreaterThan(54);
    bytes[storedPath] = 0xff;

    await withReader(bytes, async (reader) => {
      const failed = collectEntries(reader);
      await expect(failed).rejects.not.toHaveProperty("parseFailure.offset");
      await expect(failed).rejects.toMatchObject({
        reason: "malformed",
        parseFailure: {
          kind: "malformed",
          format: "unityfs",
          field: "node-path",
          detail: expect.stringContaining("decoded table offset 54"),
        },
      });
    });
  },
);

it("reports the actual and declared bundle lengths without rounding unsafe widths", async () => {
  const complete = buildUnityFs(members);
  const short = complete.subarray(0, -3);
  await withReader(short, async (reader) => {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "unityfs",
        field: "bundle",
        offset: 0,
        extent: {
          availableBytes: short.length,
          requiredBytes: complete.length,
        },
      },
    });
  });
  complete.writeBigUInt64BE((1n << 53n) + 1n, 32);
  await withReader(complete, async (reader) => {
    const failed = collectEntries(reader);
    await expect(failed).rejects.toMatchObject({ reason: "truncated" });
    await expect(failed).rejects.not.toHaveProperty("parseFailure.extent");
  });
});

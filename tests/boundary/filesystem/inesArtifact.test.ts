import * as rootHash from "../../../src/resources/StableRootArtifact.js";
import { sha256 } from "../../support/sha256.js";
import {
  lstat,
  mkdir,
  open,
  readFile,
  symlink,
  unlink,
  utimes,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inesFixture, nes2Fixture } from "../../fixtures/ines.js";
import {
  inventoryArtifact,
  scanArtifactInventory,
  materializeArtifactInventory,
} from "../../fixtures/artifactInventory.js";
import { InesArtifactReader } from "../../../src/artifacts/InesArtifactReader.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  extractArtifact,
  materializeArtifactInventoryInScope as materializeInScope,
} from "../../../src/artifacts/extraction/ArtifactExtraction.js";

const AGED_FIXTURE_TIME = new Date("2000-01-01T00:00:00Z");

const fileReadPrototype = async (
  path: string,
): Promise<Pick<FileHandle, "read">> => {
  const handle = await open(path, "r");
  try {
    return Object.getPrototypeOf(handle) as Pick<FileHandle, "read">;
  } finally {
    await handle.close();
  }
};

it.each(["N", "NE", "NES", "NES\x1a\x02\x01\x31\x10"])(
  "recognizes the cut iNES header %j and reports it truncated",
  async (prefix) => {
    const bytes = Buffer.from(prefix, "latin1");
    expect(classifyArtifactBytesAtPath("cut.nes", bytes)).toEqual({
      kind: "container",
      format: "ines",
    });
    const root = await createTestTempDirectory("rea-ines-cut-header-");
    const path = join(root, "cut.nes");
    await writeFile(path, bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "ines" },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "ines",
        field: "header",
        offset: 0,
      },
    });
  },
);

it("keeps the selected .nes name for a cut signature through a symlink", async () => {
  const root = await createTestTempDirectory("rea-ines-cut-signature-alias-");
  const target = join(root, "payload");
  const path = join(root, "cut.NES");
  await writeFile(target, Buffer.from("NES"));
  await symlink(target, path);

  const [resolved, inventory] = await Promise.allSettled([
    parseBinaryTarget(path),
    inventoryArtifact(path),
  ]);
  expect(resolved).toMatchObject({
    status: "fulfilled",
    value: { ok: true, value: { kind: "archive", format: "ines" } },
  });
  expect(inventory).toMatchObject({
    status: "rejected",
    reason: {
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "ines", field: "header" },
    },
  });
});

it.each(["N", "NE", "NES"])(
  "keeps %j in a text file or a partial read out of the iNES reader",
  async (magic) => {
    const bytes = Buffer.from(magic, "latin1");
    const resource = { kind: "resource", format: "file" };
    expect(classifyArtifactBytesAtPath("note.txt", bytes)).toEqual(resource);
    expect(classifyArtifactBytesAtPath("prefix.nes", bytes, 16)).toEqual(
      resource,
    );
    expect(
      classifyArtifactBytesAtPath("other.nes", Buffer.from("NEZ")),
    ).toEqual(resource);

    const root = await createTestTempDirectory("rea-ines-short-text-");
    const path = join(root, "note.txt");
    await writeFile(path, bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({ ok: false });
    expect((await inventoryArtifact(path)).manifest.root_format).toBe("file");
  },
);

it("reuses scanned iNES region bytes for reconstruction without another full read", async () => {
  const root = await createTestTempDirectory("rea-ines-read-budget-");
  const path = join(root, "large-tail.nes");
  const bytes = inesFixture({ trailing: Buffer.alloc(2 * 1024 * 1024, 0x5a) });
  await writeFile(path, bytes);
  const prototype = await fileReadPrototype(path);
  const originalRead = prototype.read;
  let bytesRead = 0;
  const read = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args
  ) {
    const result = await originalRead.call(this, ...args);
    bytesRead += result.bytesRead;
    return result;
  });
  try {
    const result = await inventoryArtifact(path);
    expect(result.ines?.reconstruction).toMatchObject({
      bytes: bytes.length,
      sha256: sha256(bytes),
      verified: true,
    });
    expect(bytesRead).toBeLessThanOrEqual(3 * bytes.length + 64 * 1024);
  } finally {
    read.mockRestore();
  }
});

it("rejects region bytes that disagree with stable whole-file hashes", async () => {
  const root = await createTestTempDirectory("rea-ines-region-digest-");
  const path = join(root, "source.nes");
  const bytes = inesFixture();
  await writeFile(path, bytes);
  const prototype = await fileReadPrototype(path);
  const originalRead = prototype.read;
  let changed = false;
  const read = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args
  ) {
    const result = await originalRead.call(this, ...args);
    const arguments_: readonly unknown[] = args;
    if (!changed && arguments_[3] === 16n && result.bytesRead === 16_384) {
      if (!Buffer.isBuffer(result.buffer))
        throw new Error("Expected byte buffer");
      result.buffer.writeUInt8(result.buffer.readUInt8(0) ^ 0xff, 0);
      changed = true;
    }
    return result;
  });
  try {
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "reconstruction",
    });
    expect(changed).toBe(true);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  } finally {
    read.mockRestore();
  }
});

it.each(["data", "hop", "HOP"])(
  "routes iNES bytes as an archive with a .%s suffix",
  async (suffix) => {
    const root = await createTestTempDirectory("rea-ines-target-");
    const path = join(root, `cartridge.${suffix}`);
    await writeFile(path, inesFixture());
    const target = await parseBinaryTarget(path);
    if (!target.ok) throw target.error;
    expect(target.value).toMatchObject({ kind: "archive", format: "ines" });
  },
);

it("honors explicit database selection before parsing NES-signature bytes", async () => {
  const root = await createTestTempDirectory("rea-ines-database-");
  for (const bytes of [inesFixture(), Buffer.from("NES\x1a")]) {
    const path = join(root, "selected.hop");
    await writeFile(path, bytes);
    expect(
      await parseBinaryTarget(path, { targetKind: "database" }),
    ).toMatchObject({
      ok: true,
      value: { kind: "database", format: "analysis-database" },
    });
  }
});

const exponentRom = Buffer.concat([
  Buffer.from([0x4e, 0x45, 0x53, 0x1a, (10 << 2) | 1, 1, 0, 0x08, 0, 0x0f]),
  Buffer.alloc(6),
  Buffer.from(Array.from({ length: 3_072 }, (_, at) => at % 251)),
  Buffer.from(Array.from({ length: 8_192 }, (_, at) => 255 - (at % 241))),
]);

it.each([
  {
    name: "a classic image without a trainer or CHR-ROM",
    bytes: inesFixture({ chrUnits: 0, trailing: Buffer.from("retained tail") }),
    header: { mapper: 19, trainer_present: false, chr_rom_units_8k: 0 },
    regions: [
      ["header.bin", 16],
      ["prg/000.bin", 16_384],
      ["prg/001.bin", 16_384],
      ["trailing.bin", 13],
    ],
  },
  {
    name: "an NES 2.0 image with miscellaneous ROM bytes",
    bytes: nes2Fixture({
      trainer: true,
      header: { 8: 0x21, 10: 0x07, 14: 1 },
      miscRom: Buffer.from("misc rom bytes"),
    }),
    header: {
      format: "nes-2.0",
      prg_rom_units_16k: 2,
      chr_rom_bytes: 8_192,
      mapper: 0x113,
      submapper: 2,
      trainer_present: true,
      prg_ram_bytes: 8_192,
      misc_rom_count: 1,
    },
    regions: [
      ["header.bin", 16],
      ["trainer.bin", 512],
      ["prg/000.bin", 16_384],
      ["prg/001.bin", 16_384],
      ["chr/000.bin", 8_192],
      ["misc-rom.bin", 14],
    ],
  },
  {
    name: "an exponent-sized PRG-ROM area beside counted CHR-ROM",
    bytes: exponentRom,
    header: {
      format: "nes-2.0",
      prg_rom_bytes: 3_072,
      chr_rom_units_8k: 1,
      chr_rom_bytes: 8_192,
    },
    regions: [
      ["header.bin", 16],
      ["prg.bin", 3_072],
      ["chr/000.bin", 8_192],
    ],
  },
] as const)(
  "inventories, extracts and rebuilds $name",
  async ({ bytes, header, regions }) => {
    const root = await createTestTempDirectory("rea-ines-inventory-");
    const path = join(root, "fixture.nes");
    await writeFile(path, bytes);
    const inventory = await inventoryArtifact(path);
    expect(inventory.manifest.root_format).toBe("ines");
    expect(inventory.ines).toMatchObject({
      header: { ...header, header_hex: bytes.toString("hex", 0, 16) },
      reconstruction: {
        region_order: regions.map(([region]) => region),
        bytes: bytes.length,
        sha256: sha256(bytes),
        verified: true,
      },
    });
    const children = inventory.occurrences.filter(
      ({ logical_path }) => logical_path !== ".",
    );
    expect(children).toHaveLength(regions.length);
    const nodes = new Map(
      inventory.nodes.map((node) => [node.artifact_id, node]),
    );
    const outputRoot = join(root, "extracted");
    const extraction = await extractArtifact({
      inputPath: path,
      inputFormat: "ines",
      outputRoot,
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope: closedAfterTest(new ArtifactResourceScope()),
    });
    expect(extraction.artifacts).toHaveLength(regions.length);
    let offset = 0;
    for (const [region, length] of regions) {
      const original = bytes.subarray(offset, offset + length);
      const child = children.find(
        ({ logical_path }) => logical_path === region,
      );
      expect(child?.source_location, region).toMatchObject({ offset, length });
      expect(nodes.get(child?.artifact_id ?? "")).toMatchObject({
        format: "file",
        sha256: sha256(original),
        size: length,
      });
      expect((await readFile(join(outputRoot, region))).equals(original)).toBe(
        true,
      );
      offset += length;
    }
    expect(offset).toBe(bytes.length);
    expect(await inventoryArtifact(path)).toEqual(inventory);
  },
);

it("does not select iNES from a .nes suffix", async () => {
  const root = await createTestTempDirectory("rea-ines-suffix-");
  const path = join(root, "not-a-rom.nes");
  await writeFile(path, "ordinary bytes");
  expect(await parseBinaryTarget(path)).toMatchObject({ ok: false });
});

it("rejects forged region ranges, cancellation and a changed retained source", async () => {
  const root = await createTestTempDirectory("rea-ines-reader-");
  const path = join(root, "source.nes");
  await writeFile(path, inesFixture());
  const handle = closedAfterTest(await open(path, "r"));
  const reader = closedAfterTest(
    new InesArtifactReader(path, {
      handle,
      initial: await lstat(path),
    }),
  );
  const iterator = reader.entries()[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) throw new Error("No header region");
  await expect(
    reader.open({ ...first.value, byteOffset: 16 }),
  ).rejects.toMatchObject({ reason: "integrity" });
  await expect(
    reader.open(first.value, AbortSignal.abort()),
  ).rejects.toMatchObject({ reason: "cancelled" });
  await writeFile(path, Buffer.concat([inesFixture(), Buffer.from("changed")]));
  await expect(reader.open(first.value)).rejects.toMatchObject({
    reason: "integrity",
  });
  await iterator.return?.();
  await reader.close();
  expect((await handle.stat()).size).toBeGreaterThan(0);
  await expect(reader.open(first.value)).rejects.toMatchObject({
    reason: "unavailable",
  });
});

it.each(["before", "during"])(
  "reports source removal %s a region read as integrity failure",
  async (when) => {
    const root = await createTestTempDirectory("rea-ines-removed-source-");
    const path = join(root, "source.nes");
    await writeFile(path, inesFixture());
    const handle = closedAfterTest(await open(path, "r"));
    const reader = closedAfterTest(
      new InesArtifactReader(path, {
        handle,
        initial: await handle.stat(),
      }),
    );
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const entry = entries[0];
    if (entry === undefined) throw new Error("No header region");
    if (when === "before") {
      await unlink(path);
      await expect(reader.open(entry)).rejects.toMatchObject({
        reason: "integrity",
        cause: { code: "ENOENT" },
      });
    } else {
      const acquired = phaseGate();
      const native = handle.read.bind(handle);
      const read = vi
        .spyOn(handle, "read")
        .mockImplementationOnce(async (...args) => {
          const result = await native(...args);
          await acquired.hold();
          return result;
        });
      const consumed = reader.open(entry).then(buffer);
      const outcome = settledCause(consumed);
      try {
        await acquired.reached(consumed, "physical region read");
        await unlink(path);
        acquired.release();
        expect(await outcome).toMatchObject({
          reason: "integrity",
          integrityCheck: "container-identity",
          cause: { code: "ENOENT" },
        });
      } finally {
        acquired.release();
        await outcome;
        read.mockRestore();
      }
    }
  },
);

it.each(["truncated", "overwritten"])(
  "reports a header %s during admission as an integrity failure",
  async (change) => {
    const root = await createTestTempDirectory("rea-ines-header-race-");
    const path = join(root, "source.nes");
    await writeFile(path, inesFixture());
    await utimes(path, AGED_FIXTURE_TIME, AGED_FIXTURE_TIME);
    const handle = await open(path, "r");
    const reader = new InesArtifactReader(path, {
      handle,
      initial: await handle.stat(),
    });
    const originalRead = handle.read.bind(handle);
    const read = vi
      .spyOn(handle, "read")
      .mockImplementationOnce(async (...args) => {
        const changed =
          change === "truncated"
            ? Buffer.alloc(0)
            : Buffer.alloc(inesFixture().length);
        await writeFile(path, changed);
        return originalRead(...args);
      });
    try {
      await expect(
        reader.entries()[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject({
        reason: "integrity",
      });
    } finally {
      read.mockRestore();
      await reader.close();
      await handle.close();
    }
  },
);

it.each(["inventory", "target"])(
  "rejects changed iNES prefixes at the %s entry point",
  async (route) => {
    const root = await createTestTempDirectory("rea-ines-classification-race-");
    const path = join(root, "source.nes");
    for (const change of ["truncated", "counts", "signature"] as const) {
      const bytes = inesFixture();
      await writeFile(path, bytes);
      await utimes(path, AGED_FIXTURE_TIME, AGED_FIXTURE_TIME);
      const prototype = await fileReadPrototype(path);
      const originalRead = prototype.read;
      const read = vi
        .spyOn(prototype, "read")
        .mockImplementationOnce(async function (this: FileHandle, ...args) {
          read.mockRestore();
          const changed =
            change === "truncated" ? bytes.subarray(0, 16) : Buffer.from(bytes);
          if (change === "counts") changed[4] = 255;
          if (change === "signature") changed.fill(0, 0, 4);
          await writeFile(path, changed);
          return originalRead.call(this, ...args);
        });
      try {
        if (route === "inventory") {
          await expect(inventoryArtifact(path)).rejects.toMatchObject({
            reason: "integrity",
          });
        } else {
          expect(await parseBinaryTarget(path)).toMatchObject({
            ok: false,
            error: { reason: expect.stringContaining("changed") },
          });
        }
      } finally {
        read.mockRestore();
      }
    }
  },
);

it.each([1, 2])(
  "reports source loss during inventory root hash pass %i as a changed input",
  async (hashPass) => {
    const root = await createTestTempDirectory("rea-ines-hash-loss-");
    const path = join(root, "source.nes");
    await writeFile(path, inesFixture());
    const originalHash = rootHash.hashStableRootArtifactHandle;
    let observedPasses = 0;
    let faultInjected = false;
    const hash = vi
      .spyOn(rootHash, "hashStableRootArtifactHandle")
      .mockImplementation(async (...args) => {
        observedPasses += 1;
        if (observedPasses !== hashPass) return originalHash(...args);
        const handle = args[1];
        const originalRead = handle.read.bind(handle);
        const read = vi
          .spyOn(handle, "read")
          .mockImplementation(async (...readArgs) => {
            const result = await originalRead(...readArgs);
            if (result.bytesRead === 0) {
              faultInjected = true;
              await unlink(path);
            }
            return result;
          });
        try {
          return await originalHash(...args);
        } finally {
          read.mockRestore();
        }
      });
    try {
      await expect(inventoryArtifact(path)).rejects.toMatchObject({
        reason: "integrity",
        cause: { code: "ENOENT" },
      });
      expect(observedPasses).toBe(hashPass);
      expect(faultInjected).toBe(true);
    } finally {
      hash.mockRestore();
    }
  },
);

it("reports source loss during target hashing as a changed input", async () => {
  const root = await createTestTempDirectory("rea-ines-target-hash-loss-");
  const path = join(root, "source.nes");
  const bytes = inesFixture();
  await writeFile(path, bytes);
  const prototype = await fileReadPrototype(path);
  const originalRead = prototype.read;
  let faultInjected = false;
  const read = vi.spyOn(prototype, "read").mockImplementation(async function (
    this: FileHandle,
    ...args
  ) {
    const result = await originalRead.call(this, ...args);
    const readArguments: readonly unknown[] = args;
    const [, , , position] = readArguments;
    if (position === 0 && result.bytesRead === bytes.length) {
      faultInjected = true;
      await unlink(path);
    }
    return result;
  });
  try {
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("changed") },
    });
    expect(faultInjected).toBe(true);
  } finally {
    read.mockRestore();
  }
});

it.each(["removed", "directory", "malformed"])(
  "rejects a %s source after inventory before extraction",
  async (change) => {
    const root = await createTestTempDirectory("rea-ines-extraction-change-");
    const path = join(root, "source.nes");
    const outputRoot = join(root, "output");
    await writeFile(path, inesFixture());
    const snapshot = await scanArtifactInventory(path);
    await unlink(path);
    if (change === "directory") await mkdir(path);
    if (change === "malformed") await writeFile(path, "changed cartridge");
    await expect(
      materializeArtifactInventory(
        {
          inputPath: path,
          inputFormat: "ines",
          outputRoot,
          environment: process.env,
          integrityPolicy: "fail",
        },
        path,
        snapshot,
      ),
    ).rejects.toMatchObject({ reason: "integrity" });
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each([
  "EISDIR",
  "ENOTFILE",
  "ESTALE",
  "EACCES",
  "cancelled",
  ...(process.platform === "win32" ? ["changed metadata"] : []),
])(
  "preserves the %s admission meaning while reopening extraction",
  async (code) => {
    const root = await createTestTempDirectory("rea-ines-reopen-error-");
    const path = join(root, "source.nes");
    await writeFile(path, inesFixture());
    const snapshot = await scanArtifactInventory(path);
    const sample = await open(path, "r");
    const prototype = Object.getPrototypeOf(sample) as Pick<
      typeof sample,
      "stat"
    >;
    await sample.close();
    const originalStat = prototype.stat;
    const controller = new AbortController();
    const stat = vi
      .spyOn(prototype, "stat")
      .mockImplementationOnce(async function (this: FileHandle, ...args) {
        if (code === "changed metadata") {
          const metadata = await originalStat.call(this, ...args);
          await writeFile(path, "replacement cartridge");
          return metadata;
        }
        if (code !== "cancelled")
          throw Object.assign(new Error("injected admission failure"), {
            code,
          });
        const result = await originalStat.call(this, ...args);
        controller.abort();
        return result;
      });
    try {
      await expect(
        materializeArtifactInventory(
          {
            inputPath: path,
            inputFormat: "ines",
            outputRoot: join(root, "output"),
            environment: process.env,
            integrityPolicy: "fail",
          },
          path,
          snapshot,
          controller.signal,
        ),
      ).rejects.toMatchObject(
        code === "EACCES"
          ? { code }
          : { reason: code === "cancelled" ? "cancelled" : "integrity" },
      );
    } finally {
      stat.mockRestore();
    }
  },
);

it("retains a failed close after rejecting changed extraction bytes", async () => {
  const root = await createTestTempDirectory("rea-ines-reopen-cleanup-");
  const path = join(root, "source.nes");
  await writeFile(path, inesFixture());
  const snapshot = await scanArtifactInventory(path);
  await writeFile(path, "changed source");
  const scope = new ArtifactResourceScope();
  const originalClose = OwnedFileHandle.prototype.close;
  const owners: OwnedFileHandle[] = [];
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      owners.push(this);
      if (owners.length === 1) throw new Error("injected close failure");
      await originalClose.call(this);
    });
  try {
    await expect(
      materializeInScope(
        {
          inputPath: path,
          inputFormat: "ines",
          outputRoot: join(root, "output"),
          environment: process.env,
          integrityPolicy: "fail",
          resourceScope: scope,
        },
        path,
        snapshot,
      ),
    ).rejects.toMatchObject({
      reason: "integrity",
      cleanup: { reason: expect.stringContaining("injected close failure") },
    });
    expect(owners).toHaveLength(1);
    await scope.close();
    expect(owners).toHaveLength(2);
    expect(owners[1]).toBe(owners[0]);
  } finally {
    close.mockRestore();
    await scope.close();
  }
});

it.each(["target", "inventory", "reader"])(
  "fills short iNES prefix reads at the %s boundary",
  async (route) => {
    const root = await createTestTempDirectory("rea-ines-short-read-");
    const path = join(root, "source.nes");
    await writeFile(path, inesFixture());
    const sample = await open(path, "r");
    const initial = await sample.stat();
    const prototype = Object.getPrototypeOf(sample) as {
      read(
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | bigint,
      ): Promise<{ bytesRead: number; buffer: Buffer }>;
    };
    const originalRead = prototype.read;
    const read = vi.spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args
    ) {
      const [buffer, offset, length, position] = args;
      return originalRead.call(
        this,
        buffer,
        offset,
        typeof position === "number" && position < 16
          ? Math.min(length, 3)
          : length,
        position,
      );
    });
    try {
      if (route === "target") {
        expect(await parseBinaryTarget(path)).toMatchObject({
          ok: true,
          value: { format: "ines" },
        });
      } else if (route === "inventory") {
        expect(
          (await inventoryArtifact(path)).ines?.reconstruction.verified,
        ).toBe(true);
      } else {
        const reader = new InesArtifactReader(path, {
          handle: sample,
          initial,
        });
        try {
          const entries = [];
          for await (const entry of reader.entries()) entries.push(entry.path);
          expect(entries).toContain("prg/000.bin");
        } finally {
          await reader.close();
        }
      }
    } finally {
      read.mockRestore();
      await sample.close();
    }
  },
);

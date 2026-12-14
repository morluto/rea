import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { afterEach, expect, it, vi, type MockInstance } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { RegularFileChangedError } from "../filesystem/RegularFile.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";

import { createGhidraTargetSnapshot } from "./GhidraTargetSnapshot.js";
import {
  companionDwarfPath,
  ghidraCompanionDsymDigest,
  selectCompanionDwarfRange,
} from "./GhidraCompanionDsym.js";

const controls = vi.hoisted(() => ({
  read: undefined as
    | ((handle: import("node:fs/promises").FileHandle) => void)
    | undefined,
  closeFailure: undefined as ((path: string) => boolean) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: vi.fn(actual.rm),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      // Hook every companion DWARF member open, source and staged; only the
      // source is chunk-read, so the read spy never affects the staged copy.
      // Match both separators: the fixture joins platform-native paths.
      if (/Contents[\\/]Resources[\\/]DWARF[\\/]/.test(String(args[0]))) {
        controls.read?.(handle);
        if (controls.closeFailure?.(String(args[0]))) {
          // The first close fails without invalidating the descriptor, so the
          // retained-lease retry in the resource scope can really close it.
          const close = handle.close.bind(handle);
          let reported = false;
          handle.close = async () => {
            if (reported) {
              await close();
              return;
            }
            reported = true;
            throw new Error("controlled companion descriptor close failure");
          };
        }
      }
      return handle;
    },
  };
});

const fixture = async () => {
  const root = await createTestTempDirectory("rea-ghidra-target-snapshot-");
  const runtime = join(root, "runtime");
  const source = join(root, "source.bin");
  const bytes = Buffer.from("staged ghidra target bytes");
  await writeFile(source, bytes);
  await mkdir(runtime);
  return {
    root,
    runtime,
    source,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

const writeCompanionDwarf = async (root: string, bytes: Buffer) => {
  const dwarf = join(
    root,
    "source.bin.dSYM",
    "Contents",
    "Resources",
    "DWARF",
    "source.bin",
  );
  await mkdir(join(root, "source.bin.dSYM", "Contents", "Resources", "DWARF"), {
    recursive: true,
  });
  await writeFile(dwarf, bytes);
  return dwarf;
};

interface FatSliceFixture {
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly payload: Buffer;
  readonly offset: number;
  readonly size: number;
}

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;

/** Build a big-endian 32-bit universal Mach-O container with aligned slices. */
const createFatMachO = (
  slices: readonly {
    readonly cpuType: number;
    readonly cpuSubtype: number;
    readonly payload: Buffer;
  }[],
): { readonly bytes: Buffer; readonly slices: readonly FatSliceFixture[] } => {
  const alignment = 4096;
  let next = Math.ceil((8 + slices.length * 20) / alignment) * alignment;
  const placed = slices.map((slice) => {
    const offset = next;
    next +=
      Math.ceil(Math.max(slice.payload.length, 1) / alignment) * alignment;
    return { ...slice, offset, size: slice.payload.length };
  });
  const bytes = Buffer.alloc(next);
  bytes.writeUInt32BE(0xcafebabe, 0);
  bytes.writeUInt32BE(slices.length, 4);
  placed.forEach((slice, index) => {
    const base = 8 + index * 20;
    bytes.writeUInt32BE(slice.cpuType, base);
    bytes.writeUInt32BE(slice.cpuSubtype, base + 4);
    bytes.writeUInt32BE(slice.offset, base + 8);
    bytes.writeUInt32BE(slice.size, base + 12);
    bytes.writeUInt32BE(12, base + 16);
    slice.payload.copy(bytes, slice.offset);
  });
  return { bytes, slices: placed };
};

const createThinMachO = (
  cpuType: number,
  cpuSubtype: number,
  payload: Buffer,
  bigEndian = false,
): Buffer => {
  const header = Buffer.alloc(12);
  const write = bigEndian ? header.writeUInt32BE : header.writeUInt32LE;
  write.call(header, 0xfeedfacf, 0);
  write.call(header, cpuType, 4);
  write.call(header, cpuSubtype, 8);
  return Buffer.concat([header, payload]);
};

const writeCompanionAt = async (
  targetPath: string,
  bytes: Buffer,
): Promise<string> => {
  const dwarf = join(
    `${targetPath}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    basename(targetPath),
  );
  await mkdir(dirname(dwarf), { recursive: true });
  await writeFile(dwarf, bytes);
  return dwarf;
};

const sha256Of = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const universalFixture = async () => {
  const { root, runtime } = await fixture();
  const target = createFatMachO([
    {
      cpuType: CPU_TYPE_ARM64,
      cpuSubtype: 0,
      payload: Buffer.from("arm64 target bytes"),
    },
    {
      cpuType: CPU_TYPE_X86_64,
      cpuSubtype: 3,
      payload: Buffer.from("x86_64 target bytes"),
    },
  ]);
  const targetPath = join(root, "universal");
  await writeFile(targetPath, target.bytes);
  const armSlice = target.slices[0];
  if (armSlice === undefined) throw new Error("missing arm64 fixture slice");
  return { root, runtime, target, targetPath, armSlice };
};

let spies: MockInstance[] = [];
afterEach(async () => {
  controls.read = undefined;
  controls.closeFailure = undefined;
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(rm).mockReset().mockImplementation(actual.rm);
  for (const spy of spies.splice(0)) spy.mockRestore();
});

it("stages a sibling dSYM bundle with the DWARF member renamed to the staged binary", async () => {
  const { root, runtime, source, bytes, sha256 } = await fixture();
  const dwarfBytes = Buffer.from("mach-o dwarf companion");
  await writeCompanionDwarf(root, dwarfBytes);
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(Buffer.compare(await readFile(snapshot.path), bytes)).toBe(0);
  expect(snapshot.companionDsymSha256).toBe(
    createHash("sha256").update(dwarfBytes).digest("hex"),
  );

  const expectedDwarf = join(
    `${snapshot.path}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    "target-" + sha256.slice(0, 12) + ".bin",
  );
  expect(Buffer.compare(await readFile(expectedDwarf), dwarfBytes)).toBe(0);
});

it("keeps the snapshot unchanged when no sibling dSYM exists", async () => {
  const { runtime, source, bytes, sha256 } = await fixture();
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(Buffer.compare(await readFile(snapshot.path), bytes)).toBe(0);
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(stat(`${snapshot.path}.dSYM`)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("skips staging the sibling dSYM when the session reads a saved program", async () => {
  const { root, runtime, source, bytes, sha256 } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
    skipCompanionDsym: true,
  });
  expect(Buffer.compare(await readFile(snapshot.path), bytes)).toBe(0);
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(stat(`${snapshot.path}.dSYM`)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("skips and cleans up when the sibling dSYM has an unexpected layout", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  await mkdir(join(root, "source.bin.dSYM", "Contents", "Resources"), {
    recursive: true,
  });
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(snapshot.sha256).toBe(sha256);
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(stat(`${snapshot.path}.dSYM`)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("still skips silently when the staged companion bundle itself cannot be created", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  // An unexpected regular file at the staged bundle path makes the DWARF
  // member directory creation fail; the companion must stay optional.
  await writeFile(
    join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`),
    "not a bundle",
  );
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(snapshot.sha256).toBe(sha256);
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(
    stat(join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("drops the partial companion and keeps the snapshot when the source changes mid-copy", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  const dwarfBytes = Buffer.alloc(4 * 1024 * 1024, 0x64);
  const dwarf = await writeCompanionDwarf(root, dwarfBytes);
  let reads = 0;
  controls.read = (handle) => {
    const read = handle.read.bind(handle);
    spies.push(
      vi
        .spyOn(handle, "read")
        .mockImplementation(async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          if (++reads === 1)
            await writeFile(
              dwarf,
              Buffer.concat([dwarfBytes, Buffer.from("!")]),
            );
          return result;
        }),
    );
  };
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(snapshot.sha256).toBe(sha256);
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(
    stat(join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("propagates cancellation during the companion copy instead of skipping it", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  const dwarfBytes = Buffer.alloc(4 * 1024 * 1024, 0x64);
  await writeCompanionDwarf(root, dwarfBytes);
  const controller = new AbortController();
  const reason = { caller: "stopped companion copy" };
  let reads = 0;
  controls.read = (handle) => {
    const read = handle.read.bind(handle);
    spies.push(
      vi
        .spyOn(handle, "read")
        .mockImplementation(async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          if (++reads === 2) controller.abort(reason);
          return result;
        }),
    );
  };
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      createGhidraTargetSnapshot(source, runtime, sha256, {
        platform: "linux",
        signal: controller.signal,
        resourceScope: resources,
      }),
    ).rejects.toMatchObject({ reason: "cancelled" });
    await expect(
      stat(join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await resources.retryCleanup();
  }
});

it("propagates cancellation while committing the companion dSYM digest", async () => {
  const { root, source } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  const controller = new AbortController();
  controller.abort(new Error("caller stopped"));

  await expect(
    ghidraCompanionDsymDigest(
      source,
      new ArtifactResourceScope(),
      controller.signal,
    ),
  ).rejects.toMatchObject({ reason: "cancelled" });
});

it("propagates a failed companion descriptor close instead of committing a null digest", async () => {
  const { root, source } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  const sourceDwarf = companionDwarfPath(source);
  controls.closeFailure = (path) => path === sourceDwarf;
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      ghidraCompanionDsymDigest(source, resources),
    ).rejects.toMatchObject({
      cleanup: expect.objectContaining({
        resources: [sourceDwarf],
      }),
    });
    // The failed close stays retained in the scope for its owner to retry.
    expect(resources.hasPending).toBe(true);
  } finally {
    await resources.retryCleanup();
  }
});

it("propagates a failed companion descriptor close after its staged bytes are confirmed absent", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  const stagedName = `target-${sha256.slice(0, 12)}.bin`;
  const stagedDwarf = join(
    runtime,
    `${stagedName}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    stagedName,
  );
  controls.closeFailure = (path) => path === stagedDwarf;
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      createGhidraTargetSnapshot(source, runtime, sha256, {
        platform: "linux",
        resourceScope: resources,
      }),
    ).rejects.toMatchObject({
      cleanup: expect.objectContaining({ resources: [stagedDwarf] }),
    });
    // The staged bundle is gone, so no leftover DWARF is visible to Ghidra.
    await expect(
      stat(join(runtime, `${stagedName}.dSYM`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(resources.hasPending).toBe(true);
  } finally {
    await resources.retryCleanup();
  }
});

it("refuses admission and removes the staged companion when the source descriptor close fails", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  await writeCompanionDwarf(root, Buffer.from("mach-o dwarf companion"));
  const sourceDwarf = companionDwarfPath(source);
  const stagedBundle = join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`);
  controls.closeFailure = (path) => path === sourceDwarf;
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      createGhidraTargetSnapshot(source, runtime, sha256, {
        platform: "linux",
        resourceScope: resources,
      }),
    ).rejects.toMatchObject({
      cleanup: expect.objectContaining({ resources: [sourceDwarf] }),
    });
    // The already-copied bundle is removed so it cannot outlive the refusal.
    await expect(stat(stagedBundle)).rejects.toMatchObject({ code: "ENOENT" });
    expect(resources.hasPending).toBe(true);
  } finally {
    await resources.retryCleanup();
  }
});

it("refuses to continue without the companion when the staged bundle removal fails", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  const dwarfBytes = Buffer.alloc(4 * 1024 * 1024, 0x64);
  const dwarf = await writeCompanionDwarf(root, dwarfBytes);
  let reads = 0;
  controls.read = (handle) => {
    const read = handle.read.bind(handle);
    spies.push(
      vi
        .spyOn(handle, "read")
        .mockImplementation(async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          if (++reads === 1)
            await writeFile(
              dwarf,
              Buffer.concat([dwarfBytes, Buffer.from("!")]),
            );
          return result;
        }),
    );
  };
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const stagedBundle = join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`);
  const removal = Object.assign(
    new Error("controlled staged bundle removal failure"),
    { code: "EACCES", path: stagedBundle },
  );
  vi.mocked(rm).mockImplementationOnce(async (path, options) => {
    if (String(path) === stagedBundle) throw removal;
    return actual.rm(path, options);
  });
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      createGhidraTargetSnapshot(source, runtime, sha256, {
        platform: "linux",
        resourceScope: resources,
      }),
    ).rejects.toMatchObject({ systemCode: "EACCES" });
    // The companion failure that required the cleanup stays reachable.
    expect(removal.cause).toBeInstanceOf(RegularFileChangedError);
    // The leftover bundle stays with the failure for the runtime owner.
    expect((await stat(stagedBundle)).isDirectory()).toBe(true);
  } finally {
    await resources.retryCleanup();
  }
});

it.each([2, 65])(
  "commits the admitted companion slice from a %i-entry FAT table",
  async (count) => {
    const { targetPath, armSlice } = await universalFixture();
    const armDwarf = Buffer.from("arm64 dwarf companion bytes");
    await writeCompanionAt(
      targetPath,
      createFatMachO([
        ...Array.from({ length: count - 1 }, (_, cpuSubtype) => ({
          cpuType: CPU_TYPE_X86_64,
          cpuSubtype,
          payload: Buffer.from("x86_64 dwarf companion bytes"),
        })),
        { cpuType: CPU_TYPE_ARM64, cpuSubtype: 0, payload: armDwarf },
      ]).bytes,
    );
    const resources = new ArtifactResourceScope();
    try {
      await expect(
        ghidraCompanionDsymDigest(targetPath, resources, undefined, {
          offset: armSlice.offset,
          size: armSlice.size,
        }),
      ).resolves.toBe(sha256Of(armDwarf));
    } finally {
      await resources.retryCleanup();
    }
  },
);

it("stages only the admitted universal slice's companion DWARF", async () => {
  const { runtime, target, targetPath, armSlice } = await universalFixture();
  const armDwarf = Buffer.from("arm64 dwarf companion bytes");
  await writeCompanionAt(
    targetPath,
    createFatMachO([
      { cpuType: CPU_TYPE_ARM64, cpuSubtype: 0, payload: armDwarf },
      {
        cpuType: CPU_TYPE_X86_64,
        cpuSubtype: 3,
        payload: Buffer.from("x86_64 dwarf companion bytes"),
      },
    ]).bytes,
  );
  const targetSha256 = sha256Of(target.bytes);
  const snapshot = await createGhidraTargetSnapshot(
    targetPath,
    runtime,
    targetSha256,
    {
      platform: "linux",
      slice: { offset: armSlice.offset, size: armSlice.size },
    },
  );
  expect(snapshot.companionDsymSha256).toBe(sha256Of(armDwarf));
  const stagedName = `target-${targetSha256.slice(0, 12)}.bin`;
  const stagedDwarf = join(
    runtime,
    `${stagedName}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    stagedName,
  );
  expect(Buffer.compare(await readFile(stagedDwarf), armDwarf)).toBe(0);
});

it("stages the admitted slice's companion DWARF when the universal container is kept", async () => {
  const { runtime, target, targetPath, armSlice } = await universalFixture();
  const armDwarf = Buffer.from("arm64 dwarf companion bytes");
  await writeCompanionAt(
    targetPath,
    createFatMachO([
      { cpuType: CPU_TYPE_ARM64, cpuSubtype: 0, payload: armDwarf },
    ]).bytes,
  );
  const targetSha256 = sha256Of(target.bytes);
  const snapshot = await createGhidraTargetSnapshot(
    targetPath,
    runtime,
    targetSha256,
    {
      platform: "linux",
      slice: { offset: armSlice.offset, size: armSlice.size },
      keepContainer: true,
    },
  );
  expect(snapshot.companionDsymSha256).toBe(sha256Of(armDwarf));
  const stagedName = `target-${targetSha256.slice(0, 12)}.bin`;
  const stagedDwarf = join(
    runtime,
    `${stagedName}.dSYM`,
    "Contents",
    "Resources",
    "DWARF",
    stagedName,
  );
  expect(Buffer.compare(await readFile(stagedDwarf), armDwarf)).toBe(0);
});

it("keeps unknown-symbol semantics when the universal companion has no matching slice", async () => {
  const { runtime, target, targetPath, armSlice } = await universalFixture();
  await writeCompanionAt(
    targetPath,
    createFatMachO([
      {
        cpuType: CPU_TYPE_X86_64,
        cpuSubtype: 3,
        payload: Buffer.from("x86_64 dwarf companion bytes"),
      },
    ]).bytes,
  );
  const targetSha256 = sha256Of(target.bytes);
  const snapshot = await createGhidraTargetSnapshot(
    targetPath,
    runtime,
    targetSha256,
    {
      platform: "linux",
      slice: { offset: armSlice.offset, size: armSlice.size },
    },
  );
  expect(snapshot.companionDsymSha256).toBeNull();
  const stagedName = `target-${targetSha256.slice(0, 12)}.bin`;
  await expect(stat(join(runtime, `${stagedName}.dSYM`))).rejects.toMatchObject(
    { code: "ENOENT" },
  );
});

it.each([false, true])(
  "accepts a matching thin companion with big-endian header %s",
  async (bigEndian) => {
    const { targetPath, armSlice } = await universalFixture();
    const dwarfBytes = createThinMachO(
      CPU_TYPE_ARM64,
      0,
      Buffer.from("thin arm64 dwarf companion bytes"),
      bigEndian,
    );
    await writeCompanionAt(targetPath, dwarfBytes);
    const resources = new ArtifactResourceScope();
    try {
      await expect(
        ghidraCompanionDsymDigest(targetPath, resources, undefined, {
          offset: armSlice.offset,
          size: armSlice.size,
        }),
      ).resolves.toBe(sha256Of(dwarfBytes));
    } finally {
      await resources.retryCleanup();
    }
  },
);

it("reads Mach-O layout through short positional reads and observes cancellation", async () => {
  const { bytes, slices } = createFatMachO([
    { cpuType: CPU_TYPE_ARM64, cpuSubtype: 0, payload: Buffer.alloc(32) },
  ]);
  const slice = slices[0]!;
  const dwarf = createThinMachO(CPU_TYPE_ARM64, 0, Buffer.alloc(20), true);
  const handle = (contents: Buffer, didRead?: () => void): FileHandle =>
    ({
      stat: async () => ({ size: contents.length }),
      read: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => {
        const bytesRead = contents.copy(
          buffer,
          offset,
          position,
          Math.min(contents.length, position + Math.min(length, 7)),
        );
        didRead?.();
        return { bytesRead, buffer };
      },
    }) as unknown as FileHandle;

  await expect(
    selectCompanionDwarfRange(handle(bytes), handle(dwarf), slice),
  ).resolves.toEqual({ offset: 0, size: dwarf.length });

  const controller = new AbortController();
  const reason = new Error("cancel header read");
  await expect(
    selectCompanionDwarfRange(
      handle(bytes),
      handle(dwarf, () => controller.abort(reason)),
      slice,
      controller.signal,
    ),
  ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
});

it("rejects a thin companion whose CPU identity differs from the admitted slice", async () => {
  const { targetPath, armSlice } = await universalFixture();
  await writeCompanionAt(
    targetPath,
    createThinMachO(
      CPU_TYPE_X86_64,
      3,
      Buffer.from("thin x86_64 dwarf companion bytes"),
    ),
  );
  const resources = new ArtifactResourceScope();
  try {
    await expect(
      ghidraCompanionDsymDigest(targetPath, resources, undefined, {
        offset: armSlice.offset,
        size: armSlice.size,
      }),
    ).resolves.toBeNull();
  } finally {
    await resources.retryCleanup();
  }
});

it("keeps unknown-symbol semantics for an empty companion DWARF", async () => {
  const { root, runtime, source, sha256 } = await fixture();
  await writeCompanionDwarf(root, Buffer.alloc(0));
  const resources = new ArtifactResourceScope();
  try {
    // The probe and staging must agree: neither commits a digest for an
    // empty companion, or the client rejects every start of the same target.
    await expect(
      ghidraCompanionDsymDigest(source, resources),
    ).resolves.toBeNull();
  } finally {
    await resources.retryCleanup();
  }
  const snapshot = await createGhidraTargetSnapshot(source, runtime, sha256, {
    platform: "linux",
  });
  expect(snapshot.companionDsymSha256).toBeNull();
  await expect(
    stat(join(runtime, `target-${sha256.slice(0, 12)}.bin.dSYM`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

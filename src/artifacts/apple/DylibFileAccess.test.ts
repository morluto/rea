import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import * as RegularFile from "../../filesystem/RegularFile.js";
import { DylibFileAccess } from "./DylibFileAccess.js";
import { CPU, machoImage } from "./MachoImage.fixture.js";

const runMagicRead = async (
  name: string,
  bytes: Uint8Array,
  shortBytes?: number,
) => {
  const root = await createTestTempDirectory("rea-dylib-magic-read-");
  const dylib = join(root, name);
  await writeFile(dylib, bytes);
  const openedHandles: RegularFile.StableRegularFileDescriptor["handle"][] = [];
  const realOpen = RegularFile.openRegularFile;
  const spy = vi
    .spyOn(RegularFile, "openRegularFile")
    .mockImplementation(async (targetPath, options) => {
      const descriptor = await realOpen(targetPath, options);
      if (targetPath !== dylib) return descriptor;
      openedHandles.push(descriptor.handle);
      if (shortBytes !== undefined) {
        const nativeRead = descriptor.handle.read.bind(descriptor.handle);
        let returned = 0;
        vi.spyOn(descriptor.handle, "read").mockImplementation(((
          buffer: Buffer,
          offset: number,
          length: number,
          position: number | bigint | null,
        ) => {
          const remaining = shortBytes - returned;
          if (remaining <= 0) return Promise.resolve({ bytesRead: 0, buffer });
          returned += remaining;
          return nativeRead(
            buffer,
            offset,
            Math.min(length, remaining),
            position,
          );
        }) as typeof descriptor.handle.read);
      }
      return descriptor;
    });
  const resources = new ArtifactResourceScope();
  try {
    const access = new DylibFileAccess(resources, root);
    const entryStats = await lstat(dylib, { bigint: true });
    const outcome = await access
      .readMachoIfMagic({
        path: name,
        kind: "file",
        declaredSize: Number(entryStats.size),
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey: dylib,
        sourceIdentity: {
          device: entryStats.dev,
          inode: entryStats.ino,
          size: entryStats.size,
          mode: entryStats.mode,
          mtimeNs: entryStats.mtimeNs,
          ctimeNs: entryStats.ctimeNs,
        },
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    expect(openedHandles).toHaveLength(1);
    expect(openedHandles.every((handle) => handle.fd === -1)).toBe(true);
    return outcome;
  } finally {
    spy.mockRestore();
    await resources.close();
  }
};

it.each([0, 2] as const)(
  "classifies a %i-byte premature short magic read in readMachoIfMagic as read-coverage integrity",
  async (shortBytes) => {
    const outcome = await runMagicRead(
      `short-${String(shortBytes)}.dylib`,
      machoImage({ cpu: CPU.arm64 }),
      shortBytes,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({
        reason: "integrity",
        integrityCheck: "read-coverage",
        message: `macho read at byte offset 0 returned ${String(shortBytes)} bytes instead of 4.`,
      });
    }
  },
);

it.each([0, 2] as const)(
  "returns undefined for intact %i-byte non-Mach-O files without raising short-read errors",
  async (length) => {
    const outcome = await runMagicRead(
      `tiny-${String(length)}.bin`,
      Buffer.alloc(length, 0x41),
    );
    expect(outcome).toEqual({ ok: true, value: undefined });
  },
);

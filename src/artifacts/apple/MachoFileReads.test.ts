import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { CPU, fatImage, machoImage } from "./MachoImage.fixture.js";
import { MachOSliceArtifactReader } from "../MachOSliceArtifactReader.js";
import { openRegularFile } from "../../filesystem/RegularFile.js";
import { ok } from "../../domain/result.js";

const createFatReader = async (
  prefix: string,
  lipoStdout: string,
  installSpy: (
    source: Awaited<ReturnType<typeof openRegularFile>>,
  ) => ReturnType<typeof vi.spyOn>,
) => {
  const root = await createTestTempDirectory(prefix);
  const fat = join(root, "fat");
  const arm = machoImage({ cpu: CPU.arm64 });
  await writeFile(fat, fatImage([{ cpu: CPU.arm64, bytes: arm }]));
  const source = await openRegularFile(fat, { symlinks: "reject" });
  const spy = installSpy(source);
  const reader = new MachOSliceArtifactReader(
    fat,
    {},
    {
      run: async () =>
        ok({
          tool: "lipo",
          executable: "/usr/bin/lipo",
          executableSha256: "1".repeat(64),
          toolVersion: null,
          versionReason: "fixture",
          arguments: ["-detailed_info", fat],
          stdout: lipoStdout,
          stderr: "",
          stdoutBytes: 1,
          stderrBytes: 0,
          exitCode: 0,
          signal: null,
        }),
    },
    source,
  );
  return { arm, reader, source, spy };
};

it("keeps structural Mach-O slice inventory across short descriptor reads", async () => {
  let shortReads = 0;
  const { arm, reader, source, spy } = await createFatReader(
    "rea-macho-short-reads-",
    "architecture arm64\n cputype 16777228\n cpusubtype 0\n align 2^12 (4096)\n",
    (opened) => {
      const read = opened.handle.read.bind(opened.handle);
      return vi.spyOn(opened.handle, "read").mockImplementation((async (
        ...args: unknown[]
      ) => {
        if (typeof args[2] === "number" && args[2] > 4) {
          args[2] = 4;
          shortReads += 1;
        }
        return Reflect.apply(read, opened.handle, args);
      }) as typeof opened.handle.read);
    },
  );
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(entries).toMatchObject([
      { path: "slices/arm64", declaredSize: arm.length, byteOffset: 4096 },
    ]);
    expect(shortReads).toBeGreaterThan(4);
    expect(entries[0]?.limitations).toEqual([
      expect.stringMatching(/structural Mach.O.*lipo.*omitted/iu),
    ]);
  } finally {
    await reader.close();
    spy.mockRestore();
    await source.handle.close();
  }
});

it("classifies a premature zero-byte structural read as read-coverage integrity", async () => {
  const { reader, source, spy } = await createFatReader(
    "rea-macho-eof-reads-",
    "architecture arm64\n cputype 16777228\n cpusubtype 0\n offset 4096\n size 1\n align 2^12 (4096)\n",
    (opened) =>
      vi.spyOn(opened.handle, "read").mockImplementation((async (
        buffer: Buffer,
      ) => ({
        bytesRead: 0,
        buffer,
      })) as typeof opened.handle.read),
  );
  try {
    await expect(
      reader.entries()[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
      message: "macho read at byte offset 0 returned 0 bytes instead of 8.",
    });
  } finally {
    await reader.close();
    spy.mockRestore();
    await source.handle.close();
  }
});

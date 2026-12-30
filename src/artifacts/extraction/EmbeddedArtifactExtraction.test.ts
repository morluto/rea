import {
  appendFile,
  mkdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { renameOpenParent } from "../../../tests/fixtures/renameOpenParent.js";
import { buildGodotPck } from "../../../tests/fixtures/godotPck.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import * as RegularFile from "../../filesystem/RegularFile.js";
import { mbnElfWithHashSegment } from "../../domain/qualcommMbnImage.fixture.js";
import { GodotPckArtifactReader } from "../GodotPckArtifactReader.js";
import { NodeSeaArtifactReader } from "../NodeSeaArtifactReader.js";
import { PyInstallerArtifactReader } from "../PyInstallerArtifactReader.js";
import { cArchiveExecutable } from "../pyinstaller/CArchive.fixture.js";
import { nodeSeaElf } from "../nodeSea/NodeSea.fixture.js";
import * as cArchive from "../pyinstaller/CArchiveLayout.js";
import * as nodeSea from "../nodeSea/NodeSeaBlob.js";
import * as godot from "../GodotPckLocation.js";
import { extractArtifact } from "./ArtifactExtraction.js";

const godotPck = {
  format: "godot-pck" as const,
  inputFormat: "godot-pck" as const,
  reader: GodotPckArtifactReader as { prototype: { close(): Promise<void> } },
  bytes: () => buildGodotPck(3, [{ path: "payload.txt", data: "fixture" }]),
  member: "payload.txt",
  observe: () => vi.spyOn(godot, "locateGodotPck"),
};

const cases = [
  {
    format: "pyinstaller" as const,
    inputFormat: "pe" as const,
    reader: PyInstallerArtifactReader as {
      prototype: { close(): Promise<void> };
    },
    bytes: () =>
      cArchiveExecutable({
        carrier: "pe",
        layout: "2.1",
        pythonVersion: 314,
        members: [
          {
            name: String.raw`pkg\payload.txt`,
            typeCode: "x",
            payload: Buffer.from("fixture"),
            compress: false,
          },
        ],
      }),
    member: "pkg/payload.txt",
    observe: () => vi.spyOn(cArchive, "observePyInstallerCookie"),
  },
  {
    format: "node-sea" as const,
    inputFormat: "elf" as const,
    reader: NodeSeaArtifactReader as { prototype: { close(): Promise<void> } },
    bytes: () => nodeSeaElf({ codePath: "payload.js", main: "fixture" }),
    member: "payload.js",
    observe: () => vi.spyOn(nodeSea, "decodeNodeSeaBlob"),
  },
  godotPck,
];

it.each(cases)(
  "extracts $format using the inventory admission once",
  async ({ format, inputFormat, reader, bytes, member, observe }) => {
    const directory = await createTestTempDirectory("rea-embedded-extraction-");
    const path = join(directory, "source");
    const output = join(directory, "out");
    const carrier = bytes();
    await writeFile(path, carrier);
    const scope = new ArtifactResourceScope();
    const observation = observe();
    const close = vi.spyOn(reader.prototype, "close");
    const release = vi.spyOn(scope, "release");
    try {
      const result = await extractArtifact({
        inputPath: path,
        inputFormat,
        outputRoot: output,
        environment: {},
        integrityPolicy: "fail",
        resourceScope: scope,
        expectedRootSha256: createHash("sha256").update(carrier).digest("hex"),
        selectedPath: path,
      });
      expect(result.manifest.root_format).toBe(format);
      expect(await readFile(join(output, member), "utf8")).toBe("fixture");
      expect(observation).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(2);
      const rootRelease = release.mock.calls.findIndex(
        ([owner]) =>
          owner.kind === "file-handle" &&
          owner.resource === `root artifact descriptor for ${path}`,
      );
      expect(rootRelease).toBeGreaterThanOrEqual(0);
      expect(
        release.mock.calls
          .slice(0, rootRelease)
          .filter(([owner]) => owner.kind === "reader"),
      ).toHaveLength(2);
      expect(scope.hasPending).toBe(false);
    } finally {
      try {
        await scope.close();
      } finally {
        observation.mockRestore();
        close.mockRestore();
        release.mockRestore();
      }
    }
  },
);

it("refuses changed carrier bytes before opening the materialization reader", async () => {
  const directory = await createTestTempDirectory(
    "rea-embedded-extraction-stale-",
  );
  const path = join(directory, "source");
  const output = join(directory, "out");
  const carrier = godotPck.bytes();
  await writeFile(path, carrier);
  const scope = new ArtifactResourceScope();
  const original = godotPck.reader.prototype.close;
  const close = vi
    .spyOn(godotPck.reader.prototype, "close")
    .mockImplementationOnce(async function (this: { close(): Promise<void> }) {
      await original.call(this);
      await appendFile(path, "changed");
    });
  try {
    await expect(
      extractArtifact({
        inputPath: path,
        inputFormat: godotPck.inputFormat,
        outputRoot: output,
        environment: {},
        integrityPolicy: "fail",
        resourceScope: scope,
      }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "container-identity",
      partialObservation: {
        kind: "artifact-inventory",
        inventory: {
          manifest: {
            root_sha256: createHash("sha256").update(carrier).digest("hex"),
          },
        },
      },
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(scope.hasPending).toBe(false);
  } finally {
    close.mockRestore();
    await scope.close();
  }
});

it.each(
  cases.flatMap((fixture) => [
    { ...fixture, mode: "mixed" as const },
    ...(fixture.format === "godot-pck"
      ? [{ ...fixture, mode: "cancel" as const }]
      : []),
  ]),
)(
  "retains $format finalization semantics during $mode",
  async ({ inputFormat, reader, bytes, mode }) => {
    const directory = await createTestTempDirectory(
      "rea-embedded-extraction-cleanup-",
    );
    const path = join(directory, "source");
    const output = join(directory, "out");
    await writeFile(path, bytes());
    const scope = new ArtifactResourceScope();
    const controller = new AbortController();
    const failure = new Error("root close denied");
    const originalReaderClose = reader.prototype.close;
    let readerAttempts = 0;
    const readerClose = vi
      .spyOn(reader.prototype, "close")
      .mockImplementation(async function (this: { close(): Promise<void> }) {
        if (++readerAttempts === 2 && mode === "mixed")
          throw new Error("reader close denied");
        await originalReaderClose.call(this);
      });
    const originalRelease = scope.release.bind(scope);
    let rootAttempts = 0;
    let rootClose: { mockRestore(): void } | undefined;
    const release = vi
      .spyOn(scope, "release")
      .mockImplementation(async (owner) => {
        if (
          owner.kind === "file-handle" &&
          owner.resource === `root artifact descriptor for ${path}`
        ) {
          const originalClose = owner.handle.close.bind(owner.handle);
          rootClose = vi
            .spyOn(owner.handle, "close")
            .mockImplementation(async () => {
              rootAttempts++;
              expect(readerAttempts).toBeGreaterThanOrEqual(2);
              if (rootAttempts === 1) {
                if (mode === "cancel") controller.abort(failure);
                else throw failure;
              }
              await originalClose();
            });
        }
        return originalRelease(owner);
      });
    try {
      const execution = extractArtifact(
        {
          inputPath: path,
          inputFormat,
          outputRoot: output,
          environment: {},
          integrityPolicy: "fail",
          resourceScope: scope,
        },
        controller.signal,
      );
      if (mode === "cancel")
        await expect(execution).rejects.toMatchObject({
          reason: "cancelled",
          cause: failure,
        });
      else
        await expect(execution).rejects.toMatchObject({
          cleanup: {
            resources: expect.arrayContaining([
              `root artifact descriptor for ${path}`,
            ]),
          },
        });
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      if (mode === "mixed")
        expect(scope.cleanupResources).toEqual([
          `artifact reader for ${path}`,
          `root artifact descriptor for ${path}`,
        ]);
      else expect(scope.cleanupResources).toEqual([]);
      await scope.close();
      expect(rootAttempts).toBe(mode === "cancel" ? 1 : 2);
      expect(readerAttempts).toBe(mode === "mixed" ? 3 : 2);
      expect(scope.hasPending).toBe(false);
    } finally {
      await scope.close().catch(() => undefined);
      rootClose?.mockRestore();
      release.mockRestore();
      readerClose.mockRestore();
    }
  },
);

it.each(cases)(
  "rejects a retargeted selected path before publishing $format extraction",
  async ({ inputFormat, reader, bytes }) => {
    const directory = await createTestTempDirectory(
      "rea-embedded-extraction-selection-",
    );
    const path = join(directory, "source");
    const selectedPath = join(directory, "selected");
    const replacement = join(directory, "replacement");
    const output = join(directory, "out");
    const carrier = bytes();
    await writeFile(path, carrier);
    await writeFile(replacement, carrier);
    await symlink(path, selectedPath);
    const scope = new ArtifactResourceScope();
    const originalClose = reader.prototype.close;
    let closes = 0;
    const close = vi
      .spyOn(reader.prototype, "close")
      .mockImplementation(async function (this: { close(): Promise<void> }) {
        await originalClose.call(this);
        if (++closes === 2) {
          await unlink(selectedPath);
          await symlink(replacement, selectedPath);
        }
      });
    try {
      await expect(
        extractArtifact({
          inputPath: path,
          selectedPath,
          expectedRootSha256: createHash("sha256")
            .update(carrier)
            .digest("hex"),
          inputFormat,
          outputRoot: output,
          environment: {},
          integrityPolicy: "fail",
          resourceScope: scope,
        }),
      ).rejects.toMatchObject({ reason: "integrity" });
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect(closes).toBe(2);
      expect(scope.hasPending).toBe(false);
    } finally {
      try {
        await scope.close();
      } finally {
        close.mockRestore();
      }
    }
  },
);

it.each(
  cases.flatMap((item) => [
    { ...item, simulateWindowsRefusal: false },
    { ...item, simulateWindowsRefusal: true },
  ]),
)(
  "handles attempted replacement at the admitted $format pathname (simulated refusal: $simulateWindowsRefusal)",
  async ({ inputFormat, reader, bytes, simulateWindowsRefusal }) => {
    const directory = await createTestTempDirectory(
      "rea-embedded-extraction-replacement-",
    );
    const selectedDirectory = join(directory, "selected");
    await mkdir(selectedDirectory);
    const path = join(selectedDirectory, "source");
    const output = join(directory, "out");
    const originalBytes = bytes();
    await writeFile(path, originalBytes);
    const scope = new ArtifactResourceScope();
    const originalClose = reader.prototype.close;
    let closes = 0;
    let deniedRename: unknown;
    const close = vi
      .spyOn(reader.prototype, "close")
      .mockImplementation(async function (this: { close(): Promise<void> }) {
        await originalClose.call(this);
        if (++closes === 1) {
          const swap = await renameOpenParent(
            selectedDirectory,
            join(directory, "admitted"),
            simulateWindowsRefusal
              ? {
                  platform: "win32",
                  rename: async () => {
                    throw Object.assign(new Error("injected EPERM"), {
                      code: "EPERM",
                    });
                  },
                }
              : {},
          );
          if (swap.kind === "blocked") {
            deniedRename = swap.cause;
            throw swap.cause;
          }
          await mkdir(selectedDirectory);
          await writeFile(path, Buffer.from("replacement"));
        }
      });
    try {
      const failure = await extractArtifact({
        inputPath: path,
        inputFormat,
        outputRoot: output,
        environment: {},
        integrityPolicy: "fail",
        resourceScope: scope,
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      if (deniedRename === undefined)
        expect(failure).toMatchObject({ reason: "integrity" });
      else
        expect(failure).toMatchObject({
          reason: "io",
          message: expect.stringContaining("EPERM"),
        });
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect(closes).toBe(1);
      if (deniedRename !== undefined) {
        expect((await readFile(path)).equals(originalBytes)).toBe(true);
        expect(scope.hasPending).toBe(true);
        await scope.close();
      }
      expect(scope.hasPending).toBe(false);
    } finally {
      try {
        await scope.close();
      } finally {
        close.mockRestore();
      }
    }
  },
);

it("classifies a short Qualcomm MBN probe read during ELF extraction as read-coverage integrity", async () => {
  const root = await createTestTempDirectory("rea-extraction-qcom-short-");
  const path = join(root, "prog.elf");
  await writeFile(path, mbnElfWithHashSegment({ loads: 2 }));
  const output = join(root, "out");
  const realOpen = RegularFile.openRegularFile;
  const opened: RegularFile.StableRegularFileDescriptor["handle"][] = [];
  const openSpy = vi
    .spyOn(RegularFile, "openRegularFile")
    .mockImplementation(async (targetPath, options) => {
      const descriptor = await realOpen(targetPath, options);
      if (targetPath !== path) return descriptor;
      opened.push(descriptor.handle);
      const nativeRead = descriptor.handle.read.bind(descriptor.handle);
      let injected = false;
      vi.spyOn(descriptor.handle, "read").mockImplementation(((
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | bigint | null,
      ) => {
        if (!injected && Number(position) === 192 && length === 48) {
          injected = true;
          return nativeRead(buffer, offset, 4, position);
        }
        if (injected && Number(position) === 196 && length === 44)
          return Promise.resolve({ bytesRead: 0, buffer });
        return nativeRead(buffer, offset, length, position);
      }) as typeof descriptor.handle.read);
      return descriptor;
    });
  const resourceScope = new ArtifactResourceScope();
  try {
    await expect(
      extractArtifact({
        inputPath: path,
        inputFormat: "elf",
        outputRoot: output,
        environment: {},
        integrityPolicy: "fail",
        resourceScope,
      }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
      message:
        "qualcomm-mbn read at byte offset 192 returned 4 bytes instead of 48.",
    });
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((handle) => handle.fd === -1)).toBe(true);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    openSpy.mockRestore();
    await resourceScope.close();
  }
});

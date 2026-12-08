import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { malformedArtifact } from "../../resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../../filesystem/OwnedFileHandle.js";
import { openRegularFile } from "../../filesystem/RegularFile.js";
import {
  ZipArtifactReader,
  DirectoryArtifactReader,
} from "../../resources/index.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { asarHeaderBytes } from "../../../tests/fixtures/asarHeader.js";
import { ArtifactEmbeddedFormatProbes } from "../ArtifactEmbeddedFormatProbes.js";
import {
  fixtureCrc32,
  kaxPayload,
  peRdataCarrier,
} from "../nuitka/Nuitka.fixture.js";
import { extractArtifact } from "./ArtifactExtraction.js";

const zipBytes = async (content?: string): Promise<Buffer> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  if (content !== undefined)
    await writer.add("member.txt", new TextReader(content));
  return Buffer.from(await writer.close());
};

const zipInput = (
  path: string,
  outputRoot: string,
  resourceScope: ArtifactResourceScope,
) => ({
  inputPath: path,
  inputFormat: "zip" as const,
  outputRoot,
  environment: {},
  integrityPolicy: "fail" as const,
  resourceScope,
});

/** Intercept only the exact admitted root owner, including its later retry. */
const watchZipRootClose = (
  scope: ArtifactResourceScope,
  path: string,
  close: (original: () => Promise<void>, attempt: number) => Promise<void>,
): { readonly attempts: () => number; readonly restore: () => void } => {
  const originalRelease = scope.release.bind(scope);
  let rootCloseSpy: { mockRestore(): void } | undefined;
  let attempts = 0;
  const releaseSpy = vi
    .spyOn(scope, "release")
    .mockImplementation(async (owner) => {
      if (
        owner.kind === "file-handle" &&
        owner.resource === `root artifact descriptor for ${path}`
      ) {
        const originalClose = owner.handle.close.bind(owner.handle);
        rootCloseSpy = vi
          .spyOn(owner.handle, "close")
          .mockImplementation(() => close(originalClose, ++attempts));
      }
      return originalRelease(owner);
    });
  return {
    attempts: () => attempts,
    restore: () => {
      rootCloseSpy?.mockRestore();
      releaseSpy.mockRestore();
    },
  };
};

it.each(["archive", "directory", "missing"] as const)(
  "extracts from the inventoried ZIP descriptor when its pathname becomes %s",
  async (replacement) => {
    const directory = await createTestTempDirectory(
      "rea-zip-extraction-identity-",
    );
    const path = join(directory, "source.zip");
    const original = await zipBytes("unchanged");
    await writeFile(path, original);
    const output = join(directory, "out");
    const resourceScope = new ArtifactResourceScope();
    const open = vi.mocked(openRegularFile);
    open.mockClear();
    const directoryEntries = vi.spyOn(
      DirectoryArtifactReader.prototype,
      "entries",
    );
    const originalClose = ZipArtifactReader.prototype.close;
    let closes = 0;
    const close = vi
      .spyOn(ZipArtifactReader.prototype, "close")
      .mockImplementation(async function (this: ZipArtifactReader) {
        await originalClose.call(this);
        if (++closes !== 1) return;
        await rename(path, join(directory, "original.zip"));
        if (replacement === "directory") await mkdir(path);
        if (replacement === "archive") {
          // EOCD comment changes the carrier digest while every member stays identical.
          const changed = Buffer.from(original);
          changed.writeUInt16LE(1, changed.length - 2);
          await writeFile(path, Buffer.concat([changed, Buffer.from("B")]));
        }
      });
    try {
      const outcome = await extractArtifact(
        zipInput(path, output, resourceScope),
      )
        .then((result) => ({ kind: "completed" as const, result }))
        .catch((cause: unknown) => ({ kind: "failed" as const, cause }));
      if (outcome.kind === "failed") {
        // Renaming the admitted inode can change its ctime. Refusal is valid;
        // reading the replacement carrier or directory is not.
        expect(outcome.cause).toMatchObject({ reason: "integrity" });
        await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(outcome.result.manifest.root_format).toBe("zip");
        expect(outcome.result.artifacts).toMatchObject([
          { relative_path: "member.txt" },
        ]);
        expect(await readFile(join(output, "member.txt"), "utf8")).toBe(
          "unchanged",
        );
      }
      expect(open).toHaveBeenCalledTimes(1);
      expect(directoryEntries).not.toHaveBeenCalled();
      expect(closes).toBe(2);
    } finally {
      close.mockRestore();
      directoryEntries.mockRestore();
      await resourceScope.close();
    }
  },
);

it("preserves cancellation raised during final ZIP descriptor close", async () => {
  const directory = await createTestTempDirectory("rea-zip-extraction-cancel-");
  const path = join(directory, "empty.zip");
  const bytes = await zipBytes();
  await writeFile(path, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  const controller = new AbortController();
  const reason = new Error("cancel during root close");
  let readerCloses = 0;
  const originalReaderClose = ZipArtifactReader.prototype.close;
  const readerClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockImplementation(async function (this: ZipArtifactReader) {
      readerCloses += 1;
      await originalReaderClose.call(this);
    });
  let outputExistedAtRootClose = false;
  let readerClosesAtRootClose = 0;
  const rootClose = watchZipRootClose(resourceScope, path, async (original) => {
    outputExistedAtRootClose = await stat(output).then(
      () => true,
      () => false,
    );
    readerClosesAtRootClose = readerCloses;
    controller.abort(reason);
    await original();
  });
  try {
    await expect(
      extractArtifact(zipInput(path, output, resourceScope), controller.signal),
    ).rejects.toMatchObject({
      reason: "cancelled",
      cause: reason,
      partialObservation: {
        kind: "artifact-inventory",
        inventory: {
          manifest: { root_format: "zip", root_sha256: digest },
          coverage: { scope: "container-entries", status: "complete" },
        },
      },
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect(outputExistedAtRootClose).toBe(true);
    expect(readerClosesAtRootClose).toBe(2);
    expect(rootClose.attempts()).toBe(1);
    expect(resourceScope.hasPending).toBe(false);
  } finally {
    await resourceScope.close();
    rootClose.restore();
    readerClose.mockRestore();
  }
});

it("retains completed ZIP inventory when cancellation arrives during inventory reader close", async () => {
  const directory = await createTestTempDirectory(
    "rea-zip-inventory-close-cancel-",
  );
  const path = join(directory, "empty.zip");
  const bytes = await zipBytes();
  await writeFile(path, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  const controller = new AbortController();
  const reason = new Error("cancel during inventory reader close");
  const originalReaderClose = ZipArtifactReader.prototype.close;
  let readerCloses = 0;
  const readerClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockImplementation(async function (this: ZipArtifactReader) {
      readerCloses += 1;
      await originalReaderClose.call(this);
      if (readerCloses === 1) controller.abort(reason);
    });
  const rootClose = watchZipRootClose(resourceScope, path, (original) =>
    original(),
  );
  try {
    await expect(
      extractArtifact(zipInput(path, output, resourceScope), controller.signal),
    ).rejects.toMatchObject({
      reason: "cancelled",
      cause: reason,
      partialObservation: {
        kind: "artifact-inventory",
        inventory: {
          manifest: { root_format: "zip", root_sha256: digest },
          coverage: { scope: "container-entries", status: "complete" },
        },
      },
    });
    expect(readerCloses).toBe(1);
    expect(rootClose.attempts()).toBe(1);
    expect(resourceScope.hasPending).toBe(false);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await resourceScope.close();
    rootClose.restore();
    readerClose.mockRestore();
  }
});

it("retains and retries a failed final ZIP descriptor close", async () => {
  const directory = await createTestTempDirectory("rea-zip-extraction-close-");
  const path = join(directory, "empty.zip");
  await writeFile(path, await zipBytes());
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  const failure = new Error("root close denied");
  const rootClose = watchZipRootClose(
    resourceScope,
    path,
    (original, attempt) =>
      attempt === 1 ? Promise.reject(failure) : original(),
  );
  try {
    await expect(
      extractArtifact(zipInput(path, output, resourceScope)),
    ).rejects.toMatchObject({ cleanup: { reason: failure.message } });
    expect(resourceScope.cleanupResources).toEqual([
      `root artifact descriptor for ${path}`,
    ]);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    await resourceScope.close();
    expect(rootClose.attempts()).toBe(2);
    expect(resourceScope.hasPending).toBe(false);
  } finally {
    await resourceScope.close().catch(() => undefined);
    rootClose.restore();
  }
});

it("retains both failed ZIP inventory owners and retries only those owners", async () => {
  const directory = await createTestTempDirectory("rea-zip-inventory-close-");
  const path = join(directory, "empty.zip");
  await writeFile(path, await zipBytes());
  const resourceScope = new ArtifactResourceScope();
  const originalReaderClose = ZipArtifactReader.prototype.close;
  let readerAttempts = 0;
  const readerClose = vi
    .spyOn(ZipArtifactReader.prototype, "close")
    .mockImplementation(async function (this: ZipArtifactReader) {
      if (++readerAttempts === 1) throw new Error("reader close denied");
      await originalReaderClose.call(this);
    });
  const rootClose = watchZipRootClose(
    resourceScope,
    path,
    (original, attempt) =>
      attempt === 1
        ? Promise.reject(new Error("root close denied"))
        : original(),
  );
  try {
    await expect(
      extractArtifact(zipInput(path, join(directory, "out"), resourceScope)),
    ).rejects.toMatchObject({
      cleanup: {
        resources: [
          `artifact reader for ${path}`,
          `root artifact descriptor for ${path}`,
        ],
      },
    });
    expect(resourceScope.cleanupResources).toEqual([
      `artifact reader for ${path}`,
      `root artifact descriptor for ${path}`,
    ]);
    await resourceScope.close();
    expect(readerAttempts).toBe(2);
    expect(rootClose.attempts()).toBe(2);
  } finally {
    await resourceScope.close().catch(() => undefined);
    rootClose.restore();
    readerClose.mockRestore();
  }
});

it.each([false, true] as const)(
  "retains failed extraction reader cleanup when ZIP root close also fails: %s",
  async (failRootClose) => {
    const directory = await createTestTempDirectory(
      "rea-zip-extraction-mixed-close-",
    );
    const path = join(directory, "empty.zip");
    await writeFile(path, await zipBytes());
    const output = join(directory, "out");
    const resourceScope = new ArtifactResourceScope();
    const originalReaderClose = ZipArtifactReader.prototype.close;
    const readerFailure = new Error("extraction reader close denied");
    const rootFailure = new Error("root close denied");
    let readerAttempts = 0;
    const readerClose = vi
      .spyOn(ZipArtifactReader.prototype, "close")
      .mockImplementation(async function (this: ZipArtifactReader) {
        readerAttempts += 1;
        if (readerAttempts === 2) throw readerFailure;
        await originalReaderClose.call(this);
      });
    const rootClose = watchZipRootClose(
      resourceScope,
      path,
      (original, attempt) =>
        failRootClose && attempt === 1
          ? Promise.reject(rootFailure)
          : original(),
    );
    try {
      await expect(
        extractArtifact(zipInput(path, output, resourceScope)),
      ).rejects.toMatchObject({
        cleanup: {
          resources: failRootClose
            ? [
                `artifact reader for ${path}`,
                `root artifact descriptor for ${path}`,
              ]
            : [`artifact reader for ${path}`],
        },
      });
      expect(resourceScope.cleanupResources).toEqual(
        failRootClose
          ? [
              `artifact reader for ${path}`,
              `root artifact descriptor for ${path}`,
            ]
          : [`artifact reader for ${path}`],
      );
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
      await resourceScope.close();
      expect(readerAttempts).toBe(3);
      expect(rootClose.attempts()).toBe(failRootClose ? 2 : 1);
      expect(resourceScope.hasPending).toBe(false);
    } finally {
      await resourceScope.close().catch(() => undefined);
      rootClose.restore();
      readerClose.mockRestore();
    }
  },
);

const pyInstallerCookie = vi.hoisted<{
  value:
    | Promise<{
        readonly ok: true;
        readonly value: { readonly state: "absent" };
      }>
    | undefined;
}>(() => ({ value: undefined }));

vi.mock("../pyinstaller/CArchiveLayout.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  observePyInstallerCookie: () =>
    pyInstallerCookie.value ??
    Promise.reject(malformedArtifact("pyinstaller", "detection failed")),
}));

const nuitkaProbe = vi.hoisted<{ value: unknown }>(() => ({
  value: undefined,
}));

vi.mock("../nuitka/NuitkaStructureClassifier.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../nuitka/NuitkaStructureClassifier.js")
    >();
  return {
    ...actual,
    classifyNuitkaStructure: (async (
      ...arguments_: Parameters<typeof actual.classifyNuitkaStructure>
    ) =>
      nuitkaProbe.value === undefined
        ? actual.classifyNuitkaStructure(...arguments_)
        : (nuitkaProbe.value as Awaited<
            ReturnType<typeof actual.classifyNuitkaStructure>
          >)) as typeof actual.classifyNuitkaStructure,
  };
});

vi.mock("../../filesystem/RegularFile.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../filesystem/RegularFile.js")>();
  return { ...actual, openRegularFile: vi.fn(actual.openRegularFile) };
});

it("keeps the detection error primary and reports a failed detection close", async () => {
  const directory = await createTestTempDirectory("rea-extraction-detect-");
  const path = join(directory, "target.elf");
  await writeFile(path, Buffer.from("not an archive"));
  const resourceScope = new ArtifactResourceScope();
  const originalClose = OwnedFileHandle.prototype.close;
  const closeFailure = new Error("detection close failed");
  let attempts = 0;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      attempts += 1;
      if (attempts === 1) throw closeFailure;
      await originalClose.call(this);
    });
  try {
    await expect(
      extractArtifact({
        inputPath: path,
        inputFormat: "elf",
        outputRoot: join(directory, "out"),
        environment: process.env,
        integrityPolicy: "fail",
        resourceScope,
      }),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: "detection failed",
      cleanup: { reason: closeFailure.message },
    });
    await resourceScope.close();
    expect(attempts).toBe(2);
  } finally {
    close.mockRestore();
    await resourceScope.close().catch(() => undefined);
  }
});

it("materializes the classified ASAR instead of repeating the adapter format hint", async () => {
  const directory = await createTestTempDirectory("rea-extraction-format-");
  const path = join(directory, "source.asar");
  const content = Buffer.from("observed member");
  await writeFile(
    path,
    Buffer.concat([
      asarHeaderBytes(
        JSON.stringify({
          files: { "member.txt": { size: content.length, offset: "0" } },
        }),
      ),
      content,
    ]),
  );
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  try {
    const result = await extractArtifact(zipInput(path, output, resourceScope));
    expect(result.manifest.root_format).toBe("asar");
    expect(result.artifacts).toMatchObject([
      { relative_path: "member.txt", bytes_written: content.length },
    ]);
    expect((await readFile(join(output, "member.txt"))).equals(content)).toBe(
      true,
    );
  } finally {
    await resourceScope.close();
  }
});

it("refuses a classified non-container before publishing extraction output", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-unsupported-",
  );
  const path = join(directory, "source.zip");
  await writeFile(path, "ordinary file bytes");
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  try {
    await expect(
      extractArtifact(zipInput(path, output, resourceScope)),
    ).rejects.toMatchObject({
      operation: "extract_artifact",
      message: expect.stringContaining(
        "Artifact format has no extraction reader: file",
      ),
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await resourceScope.close();
  }
});

it("refuses an existing output root before reading the source", async () => {
  const root = await createTestTempDirectory("rea-extraction-destination-");
  const output = join(root, "existing");
  await mkdir(output);
  const resourceScope = new ArtifactResourceScope();
  try {
    // The source does not exist: only a refusal made before any source read
    // reports the destination.
    await expect(
      extractArtifact(
        zipInput(join(root, "absent.zip"), output, resourceScope),
      ),
    ).rejects.toMatchObject({
      reason: "path",
      message: "Output root already exists",
    });
  } finally {
    await resourceScope.close();
  }
});

const nuitkaProbeInput = (
  path: string,
  outputRoot: string,
  resourceScope: ArtifactResourceScope,
) => ({
  inputPath: path,
  inputFormat: "elf" as const,
  outputRoot,
  environment: {},
  integrityPolicy: "fail" as const,
  resourceScope,
});

it("refuses a confirmed metadata-only Nuitka structure instead of an empty extraction", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-metadata-only-",
  );
  const path = join(directory, "module.so");
  await writeFile(path, Buffer.from("native bytes with module metadata"));
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  nuitkaProbe.value = {
    status: "unsupported",
    message: "module metadata without payload",
  } as never;
  // The other pack formats are examined first and find nothing.
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    await expect(
      extractArtifact(nuitkaProbeInput(path, output, resourceScope)),
    ).rejects.toMatchObject({
      operation: "extract_artifact",
      message: expect.stringContaining("No extractable Nuitka payload members"),
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    pyInstallerCookie.value = undefined;
    nuitkaProbe.value = undefined;
    await resourceScope.close();
  }
});

const metadataOnlyProbe = (compileMode: "module" | "accelerated" | "unknown") =>
  ({
    status: "located",
    structure: {
      layout: "metadata-only",
      nativeFormat: "elf",
      moduleShape: compileMode === "module" ? "shared-library" : "executable",
      compileMode,
      constantsBlobOffset: 64,
      constantsBlobSize: 128,
      constantsBlobSource: "headerless-incbin",
      protection: "open-source",
      limitations: [],
      metadataBytesUsed: 512,
      expandedBytesUsed: 0,
    },
    claim: {
      format: "nuitka",
      layout: "metadata-only",
      offset: 64,
      length: 128,
      evidence: ["constants blob headerless-incbin at offset 64"],
    },
  }) as never;

it("names the metadata-only compile mode when refusing extraction", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-metadata-mode-",
  );
  const resourceScope = new ArtifactResourceScope();
  // The other pack formats are examined first and find nothing.
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    for (const compileMode of ["module" as const, "accelerated" as const]) {
      const path = join(directory, `target-${compileMode}`);
      await writeFile(path, Buffer.from("native bytes with module metadata"));
      nuitkaProbe.value = metadataOnlyProbe(compileMode);
      try {
        await expect(
          extractArtifact(
            nuitkaProbeInput(
              path,
              join(directory, `out-${compileMode}`),
              resourceScope,
            ),
          ),
        ).rejects.toMatchObject({
          operation: "extract_artifact",
          message: expect.stringContaining(`metadata-only ${compileMode}`),
        });
      } finally {
        nuitkaProbe.value = undefined;
      }
    }
  } finally {
    pyInstallerCookie.value = undefined;
    await resourceScope.close();
  }
});

it("surfaces a stopped Nuitka recognition as a reader limit instead of no pack", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-limited-",
  );
  const path = join(directory, "target.elf");
  await writeFile(path, Buffer.from("native bytes"));
  const resourceScope = new ArtifactResourceScope();
  nuitkaProbe.value = {
    status: "limited",
    limit: "artifact_limits.nuitka.metadata_read_bytes",
    message: "recognition budget exhausted",
  } as never;
  // The other pack formats are examined first and find nothing.
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    await expect(
      extractArtifact(
        nuitkaProbeInput(path, join(directory, "out"), resourceScope),
      ),
    ).rejects.toMatchObject({
      reason: "limit",
      message: expect.stringContaining("recognition budget exhausted"),
    });
  } finally {
    pyInstallerCookie.value = undefined;
    nuitkaProbe.value = undefined;
    await resourceScope.close();
  }
});

it("keeps the named Nuitka reader limit and its recovery fields", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-limit-fields-",
  );
  const path = join(directory, "target.elf");
  await writeFile(path, Buffer.from("native bytes"));
  const resourceScope = new ArtifactResourceScope();
  nuitkaProbe.value = {
    status: "limited",
    limit: "artifact_limits.nuitka.member_count",
    message: "member count budget exhausted",
  } as never;
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    await expect(
      extractArtifact(
        nuitkaProbeInput(path, join(directory, "out"), resourceScope),
      ),
    ).rejects.toMatchObject({
      reason: "limit",
      message: expect.stringContaining("member count budget exhausted"),
      readerLimit: expect.objectContaining({
        parameter: "artifact_limits.nuitka.member_count",
        effective_value: 100_000,
        unit: "count",
        can_increase: true,
      }),
    });
  } finally {
    pyInstallerCookie.value = undefined;
    nuitkaProbe.value = undefined;
    await resourceScope.close();
  }
});

it("examines the other pack formats before a stopped Nuitka recognition refuses extraction", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-limited-pack-",
  );
  const path = join(directory, "packaged.exe");
  await writeFile(path, Buffer.from("a packaged executable"));
  const resourceScope = new ArtifactResourceScope();
  nuitkaProbe.value = {
    status: "limited",
    limit: "artifact_limits.nuitka.metadata_read_bytes",
    message: "recognition budget exhausted",
  } as never;
  // Another pack format still recognizes this image.
  const sea = vi
    .spyOn(ArtifactEmbeddedFormatProbes.prototype, "nodeSea")
    .mockResolvedValue({ sentinel: "sea location" } as never);
  try {
    const outcome = await extractArtifact(
      nuitkaProbeInput(path, join(directory, "out"), resourceScope),
    ).then(
      () => "extracted",
      (cause: unknown) => cause,
    );
    expect(sea).toHaveBeenCalled();
    expect(outcome).not.toMatchObject({
      message: expect.stringContaining("Nuitka structure recognition stopped"),
    });
  } finally {
    sea.mockRestore();
    nuitkaProbe.value = undefined;
    await resourceScope.close();
  }
});

it("examines the other pack formats before a metadata-only Nuitka structure refuses extraction", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-metadata-pack-",
  );
  const path = join(directory, "packaged.exe");
  await writeFile(path, Buffer.from("a packaged executable"));
  const resourceScope = new ArtifactResourceScope();
  nuitkaProbe.value = metadataOnlyProbe("module");
  // Root classification lets a metadata-only structure own the target only
  // when no other payload claim exists; extraction must keep that priority.
  const sea = vi
    .spyOn(ArtifactEmbeddedFormatProbes.prototype, "nodeSea")
    .mockResolvedValue({ sentinel: "sea location" } as never);
  try {
    const outcome = await extractArtifact(
      nuitkaProbeInput(path, join(directory, "out"), resourceScope),
    ).then(
      () => "extracted",
      (cause: unknown) => cause,
    );
    expect(sea).toHaveBeenCalled();
    expect(outcome).not.toMatchObject({
      message: expect.stringContaining("No extractable Nuitka payload members"),
    });
  } finally {
    sea.mockRestore();
    nuitkaProbe.value = undefined;
    await resourceScope.close();
  }
});

it("keeps the native unsupported conclusion when the Nuitka probe is absent", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-absent-",
  );
  const path = join(directory, "plain.so");
  await writeFile(path, Buffer.from("native bytes without structure"));
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    await expect(
      extractArtifact(nuitkaProbeInput(path, output, resourceScope)),
    ).rejects.toMatchObject({
      operation: "extract_artifact",
      message: expect.stringContaining(
        "Artifact format has no extraction reader: elf",
      ),
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    pyInstallerCookie.value = undefined;
    await resourceScope.close();
  }
});

const crc32Hex = (value: number): string => value.toString(16).padStart(8, "0");

const mismatchedCrcCarrier = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      checksums: true,
      members: [
        {
          name: "hello.txt",
          flags: 1,
          content: Buffer.from("hello"),
          crc32: (fixtureCrc32(Buffer.from("hello")) ^ 1) >>> 0,
        },
      ],
    }),
  ).bytes;

const nuitkaExtractionInput = (
  path: string,
  outputRoot: string,
  resourceScope: ArtifactResourceScope,
  integrityPolicy: "fail" | "record-and-continue",
) => ({
  inputPath: path,
  inputFormat: "pe" as const,
  outputRoot,
  environment: {},
  integrityPolicy,
  resourceScope,
});

it("keeps mismatched Nuitka bytes as observed-untrusted under record-and-continue", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-mismatch-continue-",
  );
  const path = join(directory, "app.exe");
  await writeFile(path, mismatchedCrcCarrier());
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    const result = await extractArtifact(
      nuitkaExtractionInput(path, output, resourceScope, "record-and-continue"),
    );
    const selected = result.extraction_manifest.selected_occurrence_ids;
    expect(selected).toHaveLength(1);
    expect(result.nuitka).toEqual({
      member_checks: [
        {
          occurrence_id: selected[0],
          status: "mismatched",
          algorithm: "crc32",
        },
      ],
      limitations: [],
    });
    const contradictions = result.integrity_contradictions.filter(
      (row) => "algorithm" in row && row.algorithm === "nuitka-crc32",
    );
    // The inventory records the mismatch from the member's declared CRC32
    // and materialization confirms it on the extracted bytes; both share one
    // contradiction id, so one entry survives and carries both notes.
    expect(contradictions).toHaveLength(1);
    const contradiction = contradictions[0];
    expect(contradiction).toMatchObject({
      algorithm: "nuitka-crc32",
      declared_crc32: crc32Hex((fixtureCrc32(Buffer.from("hello")) ^ 1) >>> 0),
      observed_crc32: crc32Hex(fixtureCrc32(Buffer.from("hello"))),
      occurrence_id: selected[0],
      parent_artifact_id: result.manifest.root_artifact_id,
      logical_path: "hello.txt",
      entry_kind: "file",
      unpacked: false,
      trust: "observed-untrusted",
      provenance: "container-integrity-metadata-versus-observed-bytes",
      limitations: [expect.any(String), expect.any(String)],
    });
    expect(contradiction?.contradiction_id).toMatch(/^ic_/u);
    expect(result.limitations).toEqual(
      expect.arrayContaining([expect.stringContaining("observed-untrusted")]),
    );
    expect(result.artifacts).toMatchObject([
      { relative_path: "hello.txt", bytes_written: 5 },
    ]);
    expect(await readFile(join(output, "hello.txt"), "utf8")).toBe("hello");
  } finally {
    pyInstallerCookie.value = undefined;
    await resourceScope.close();
  }
});

it("keeps matched and not-declared Nuitka checks without contradictions", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-checks-",
  );
  const path = join(directory, "app.exe");
  await writeFile(
    path,
    peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        checksums: true,
        members: [
          { name: "hello.txt", flags: 1, content: Buffer.from("hello") },
        ],
      }),
    ).bytes,
  );
  const noCrcPath = join(directory, "plain.exe");
  await writeFile(
    noCrcPath,
    peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "raw.bin", content: Buffer.from("raw") }],
      }),
    ).bytes,
  );
  const resourceScope = new ArtifactResourceScope();
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    const matched = await extractArtifact(
      nuitkaExtractionInput(
        path,
        join(directory, "out-matched"),
        resourceScope,
        "record-and-continue",
      ),
    );
    expect(matched.nuitka).toEqual({
      member_checks: [
        {
          occurrence_id: matched.extraction_manifest.selected_occurrence_ids[0],
          status: "matched",
          algorithm: "crc32",
        },
      ],
      limitations: [],
    });
    expect(matched.integrity_contradictions).toEqual([]);

    const notDeclared = await extractArtifact(
      nuitkaExtractionInput(
        noCrcPath,
        join(directory, "out-raw"),
        resourceScope,
        "record-and-continue",
      ),
    );
    expect(notDeclared.nuitka).toEqual({
      member_checks: [
        {
          occurrence_id:
            notDeclared.extraction_manifest.selected_occurrence_ids[0],
          status: "not-declared",
          algorithm: null,
        },
      ],
      limitations: [],
    });
    expect(notDeclared.integrity_contradictions).toEqual([]);
  } finally {
    pyInstallerCookie.value = undefined;
    await resourceScope.close();
  }
});

it("fails the Nuitka CRC mismatch without residue under the default policy", async () => {
  const directory = await createTestTempDirectory(
    "rea-extraction-nuitka-mismatch-fail-",
  );
  const path = join(directory, "app.exe");
  await writeFile(path, mismatchedCrcCarrier());
  const output = join(directory, "out");
  const resourceScope = new ArtifactResourceScope();
  pyInstallerCookie.value = Promise.resolve({
    ok: true,
    value: { state: "absent" },
  });
  try {
    await expect(
      extractArtifact(
        nuitkaExtractionInput(path, output, resourceScope, "fail"),
      ),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
      details: {
        algorithm: "nuitka-crc32",
        declaredCrc32: crc32Hex((fixtureCrc32(Buffer.from("hello")) ^ 1) >>> 0),
        calculatedCrc32: crc32Hex(fixtureCrc32(Buffer.from("hello"))),
      },
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    pyInstallerCookie.value = undefined;
    await resourceScope.close();
  }
});

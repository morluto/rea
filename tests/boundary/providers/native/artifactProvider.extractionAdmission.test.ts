import { createHash } from "node:crypto";
import {
  access,
  appendFile,
  mkdir,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import * as rootHash from "../../../../src/resources/StableRootArtifact.js";
import * as pckLocation from "../../../../src/artifacts/GodotPckLocation.js";
import * as seaLocation from "../../../../src/artifacts/nodeSea/NodeSeaLocation.js";
import * as pyInstallerLocation from "../../../../src/artifacts/pyinstaller/CArchiveLayout.js";
import { nodeSeaElf } from "../../../../src/artifacts/nodeSea/NodeSea.fixture.js";
import {
  CARCHIVE_COOKIE_MAGIC,
  cArchiveExecutable,
} from "../../../../src/artifacts/pyinstaller/CArchive.fixture.js";
import type { BinaryTarget } from "../../../../src/domain/binaryTargetTypes.js";
import { artifactExtractionResultSchema } from "../../../../src/domain/artifactGraph.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { createOwnedArtifactClient } from "../../../support/artifactClientScope.js";
import { restoredAfterTest } from "../../../support/restoredAfterTest.js";
import {
  expectResultError,
  expectResultValue,
} from "../../../support/expectResultValue.js";
import { buildGodotPck, embedGodotPck } from "../../../fixtures/godotPck.js";

const ELF = {
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
} as const;

const UNSUPPORTED = "not a supported extraction container";

const pckExecutable = () =>
  embedGodotPck(
    buildGodotPck(3, [{ path: "res://main.gd", data: "extends Node\n" }]),
  );

const sourceFile = async (bytes: string | Buffer) => {
  const root = await createTestTempDirectory("rea-extraction-admission-");
  const source = join(root, "source");
  await writeFile(source, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const hash = restoredAfterTest(
    vi.spyOn(rootHash, "hashStableRootArtifactHandle"),
  );
  const extract = async (
    type:
      | typeof ELF
      | Omit<
          Extract<BinaryTarget, { kind: "executable"; format: "pe" }>,
          "path" | "sourcePath" | "sha256"
        >
      | { readonly kind: "archive"; readonly format: "dmg" } = {
      kind: "archive",
      format: "dmg",
    },
    signal?: AbortSignal,
  ) =>
    createOwnedArtifactClient({
      path: source,
      sourcePath: source,
      sha256,
      ...type,
    }).execute(
      "extract_artifact",
      { output_root: join(root, "output") },
      signal === undefined ? undefined : { signal },
    );
  const refusal = async (...args: Parameters<typeof extract>) => {
    const error = expectResultError(await extract(...args));
    await expect(access(join(root, "output"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    return error;
  };
  return { root, source, hash, extract, refusal };
};

const afterDetectionCloses = (action: () => unknown) => {
  const close = OwnedFileHandle.prototype.close;
  restoredAfterTest(
    vi.spyOn(OwnedFileHandle.prototype, "close"),
  ).mockImplementationOnce(async function (this: OwnedFileHandle) {
    await close.call(this);
    await action();
  });
};

it("refuses an unsupported source without hashing its bytes", async () => {
  const { source, hash, refusal } = await sourceFile(UNSUPPORTED);
  expect(await refusal()).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    path: source,
  });
  expect(hash).not.toHaveBeenCalled();
});

it("preserves cancellation arriving during the detection descriptor's final close", async () => {
  const { hash, refusal } = await sourceFile(UNSUPPORTED);
  const controller = new AbortController();
  const reason = new Error("cancel detection finalization");
  afterDetectionCloses(() => controller.abort(reason));
  const error = await refusal(undefined, controller.signal);
  expect(error).toMatchObject({
    _tag: "ArtifactOperationError",
    reason: "cancelled",
  });
  expect(error.cause).toBe(reason);
  expect(error.cleanupIncomplete).toBe(false);
  expect(hash).not.toHaveBeenCalled();
});

it("keeps detection I/O failure distinct from unsupported format and closes its source", async () => {
  const { hash, refusal } = await sourceFile(UNSUPPORTED);
  const failure = Object.assign(new Error("detection read failed"), {
    code: "EIO",
  });
  restoredAfterTest(
    vi.spyOn(pckLocation, "locateGodotPck"),
  ).mockRejectedValueOnce(failure);
  const close = restoredAfterTest(vi.spyOn(OwnedFileHandle.prototype, "close"));
  const error = await refusal();
  expect(error).toMatchObject({ _tag: "ArtifactOperationError", reason: "io" });
  expect(error.cause).toBe(failure);
  expect(error.cleanupIncomplete).toBe(false);
  expect(close).toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
});

it.each([
  "replacement inode",
  "changed same inode",
  "directory replacement",
] as const)(
  "refuses to reuse completed detection facts after %s before inventory output",
  async (change) => {
    const bytes = pckExecutable();
    const { root, source, hash, refusal } = await sourceFile(bytes);
    let hashesAtMutation: number | undefined;
    afterDetectionCloses(async () => {
      hashesAtMutation = hash.mock.calls.length;
      if (change === "changed same inode") await appendFile(source, "changed");
      else if (change === "directory replacement") {
        await rm(source);
        await mkdir(source);
      } else {
        await rename(source, join(root, "original"));
        await writeFile(source, bytes);
      }
    });
    expect(await refusal(ELF)).toMatchObject({
      _tag: "ArtifactOperationError",
      reason: "integrity",
    });
    expect(hashesAtMutation).toBeDefined();
    expect(hash).toHaveBeenCalledTimes(hashesAtMutation!);
  },
);

it.each([
  {
    format: "godot-pck",
    bytes: pckExecutable,
    probes: [1, 0, 0],
  },
  {
    format: "node-sea",
    bytes: () => nodeSeaElf({ main: "console.log('fixture')\n" }),
    probes: [1, 1, 0],
  },
  {
    format: "pyinstaller",
    bytes: () =>
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 314,
        pythonLibrary: "libpython3.14.so",
        members: [
          {
            name: "payload",
            typeCode: "x",
            payload: Buffer.from("fixture\n"),
            compress: false,
          },
        ],
      }),
    probes: [1, 1, 1],
  },
])(
  "reuses completed $format detection facts while classifying observed bytes independently of the caller carrier",
  async ({ format, bytes, probes }) => {
    const hashRoot = rootHash.hashStableRootArtifactHandle;
    const { hash, extract } = await sourceFile(bytes());
    const pck = restoredAfterTest(vi.spyOn(pckLocation, "locateGodotPck"));
    const sea = restoredAfterTest(vi.spyOn(seaLocation, "locateNodeSea"));
    const pyInstaller = restoredAfterTest(
      vi.spyOn(pyInstallerLocation, "observePyInstallerCookie"),
    );
    let probesBeforeHash: number[] | undefined;
    hash.mockImplementation((...arguments_) => {
      probesBeforeHash ??= [
        pck.mock.calls.length,
        sea.mock.calls.length,
        pyInstaller.mock.calls.length,
      ];
      return hashRoot(...arguments_);
    });
    const extracted = artifactExtractionResultSchema.parse(
      expectResultValue(
        await extract({
          kind: "executable",
          format: "pe",
          executableRole: "application",
          managed: false,
          architecture: "x86_64",
          availableArchitectures: ["x86_64"],
        }),
      ).result,
    );
    expect(extracted.manifest.root_format).toBe(format);
    expect(extracted.artifacts.length).toBeGreaterThan(0);
    expect(probesBeforeHash).toEqual(probes);
    if (format === "pyinstaller") expect(pyInstaller).toHaveBeenCalledTimes(1);
  },
);

const EMPTY_PYINSTALLER = {
  layout: "2.1",
  pythonVersion: 314,
  members: [],
} as const;

it("refuses an incomplete PyInstaller detection tail without reporting unsupported format", async () => {
  const { source, hash, refusal } = await sourceFile(
    cArchiveExecutable(EMPTY_PYINSTALLER),
  );
  const observe = pyInstallerLocation.observePyInstallerCookie;
  const detect = restoredAfterTest(
    vi.spyOn(pyInstallerLocation, "observePyInstallerCookie"),
  ).mockImplementation(async (...arguments_) => {
    await truncate(source, 64);
    return observe(...arguments_);
  });
  const close = restoredAfterTest(vi.spyOn(OwnedFileHandle.prototype, "close"));
  expect(await refusal(ELF)).toMatchObject({
    _tag: "ArtifactOperationError",
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
  expect(detect).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
});

it("keeps incidental rejected cookie signatures unsupported during native extraction", async () => {
  const { source, hash, refusal } = await sourceFile(
    Buffer.concat([
      cArchiveExecutable(EMPTY_PYINSTALLER).subarray(0, 64),
      CARCHIVE_COOKIE_MAGIC,
      Buffer.alloc(88),
    ]),
  );
  expect(await refusal(ELF)).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    path: source,
  });
  expect(hash).not.toHaveBeenCalled();
});

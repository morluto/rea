import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  link,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { SquashfsImageArtifactReader } from "../../../src/artifacts/SquashfsImageArtifactReader.js";
import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { squashfsCompressorLimitation } from "../../../src/domain/firmware/squashfsImage.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { scanCanonicalArtifactInventory } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execute = promisify(execFile);

const findMksquashfs = (): string | undefined => {
  if (process.platform === "win32") return undefined;
  try {
    const path = execFileSync("which", ["mksquashfs"], {
      encoding: "utf8",
    }).trim();
    return path === "" ? undefined : path;
  } catch {
    return undefined;
  }
};

const mksquashfs = findMksquashfs();
const SKIP_REASON =
  "mksquashfs is not on PATH; install squashfs-tools to run this lane";

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Bytes that do not compress, so data blocks stay distinct and full size. */
const noise = (length: number, seed: number): Buffer => {
  const out = Buffer.alloc(length);
  let state = seed >>> 0 || 1;
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[index] = state & 0xff;
  }
  return out;
};

type SourceFile = {
  readonly kind: "file";
  readonly data: Buffer;
  /** Written as a hard link to this earlier path. */
  readonly hardLinkOf?: string;
};
type SourceLink = { readonly kind: "symlink"; readonly target: string };
type SourceNode = SourceFile | SourceLink | { readonly kind: "directory" };

const BLOCK = 128 * 1024;

/**
 * A rootfs-shaped tree: nested directories, an empty directory, file and
 * directory symlinks, a hard link, an empty file, a multi-block file with a fragment tail,
 * small fragment-only files, a compressible file and a file with an all-zero
 * (sparse) block in the middle.
 */
const sourceTree = (): ReadonlyMap<string, SourceNode> =>
  new Map<string, SourceNode>([
    ["bin", { kind: "directory" }],
    ["bin/busybox", { kind: "file", data: noise(3 * BLOCK + 4321, 1) }],
    ["bin/sh", { kind: "symlink", target: "busybox" }],
    [
      "bin/vi",
      {
        kind: "file",
        data: noise(3 * BLOCK + 4321, 1),
        hardLinkOf: "bin/busybox",
      },
    ],
    ["etc", { kind: "directory" }],
    ["etc/config", { kind: "directory" }],
    [
      "etc/config/network",
      { kind: "file", data: Buffer.from("config interface 'lan'\n") },
    ],
    ["etc/empty", { kind: "file", data: Buffer.alloc(0) }],
    ["lib", { kind: "directory" }],
    ["lib/share", { kind: "symlink", target: "../usr/share" }],
    ["tmp", { kind: "directory" }],
    ["usr", { kind: "directory" }],
    ["usr/share", { kind: "directory" }],
    ["usr/share/deep", { kind: "directory" }],
    ["usr/share/deep/a", { kind: "directory" }],
    ["usr/share/deep/a/b", { kind: "directory" }],
    [
      "usr/share/deep/a/b/notes.txt",
      { kind: "file", data: Buffer.from("nested five levels down\n") },
    ],
    [
      "usr/share/words.txt",
      {
        kind: "file",
        data: Buffer.from("the quick brown fox jumps\n".repeat(12_000)),
      },
    ],
    ["var", { kind: "directory" }],
    [
      "var/sparse.bin",
      {
        kind: "file",
        data: Buffer.concat([
          noise(BLOCK, 2),
          Buffer.alloc(2 * BLOCK),
          noise(777, 3),
        ]),
      },
    ],
  ]);

const writeSourceTree = async (
  root: string,
  tree: ReadonlyMap<string, SourceNode>,
): Promise<void> => {
  await mkdir(root);
  for (const [path, node] of tree) {
    const target = join(root, path);
    if (node.kind === "directory") await mkdir(target);
    else if (node.kind === "file" && node.hardLinkOf !== undefined)
      await link(join(root, node.hardLinkOf), target);
    else if (node.kind === "file") await writeFile(target, node.data);
    else await symlink(node.target, target);
  }
};

const buildImage = async (
  compressor: string,
  blockSize: number,
  extra: readonly string[] = [],
): Promise<{ readonly image: string; readonly root: string }> => {
  const root = await createTestTempDirectory("rea-squashfs-real-");
  const source = join(root, "rootfs");
  await writeSourceTree(source, sourceTree());
  const image = join(root, "rootfs.sqfs");
  await execute(mksquashfs!, [
    source,
    image,
    "-noappend",
    "-no-progress",
    "-no-xattrs",
    "-comp",
    compressor,
    "-b",
    String(blockSize),
    ...extra,
  ]);
  return { image, root };
};

const expectReaderMatchesTree = async (image: string): Promise<void> => {
  const tree = sourceTree();
  const reader = new SquashfsImageArtifactReader(image);
  try {
    const seen = new Map<string, string>();
    for await (const entry of reader.entries()) {
      seen.set(entry.path, entry.kind);
      const node = tree.get(entry.path);
      expect(node, `unexpected entry ${entry.path}`).toBeDefined();
      if (node?.kind === "file") {
        expect(entry).toMatchObject({
          kind: "file",
          declaredSize: node.data.length,
        });
        expect(sha256(await buffer(await reader.open(entry))), entry.path).toBe(
          sha256(node.data),
        );
      } else if (node?.kind === "symlink") {
        expect(entry).toMatchObject({
          kind: "symlink",
          linkTarget: { text: node.target },
        });
      } else expect(entry.kind, entry.path).toBe("directory");
    }
    expect(Object.fromEntries(seen)).toEqual(
      Object.fromEntries([...tree].map(([path, node]) => [path, node.kind])),
    );
  } finally {
    await reader.close();
  }
};

/** Regular files under `root`, as slash-separated paths. */
const extractedFiles = async (root: string, prefix = ""): Promise<string[]> => {
  const rows: string[] = [];
  for (const name of await readdir(join(root, prefix))) {
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const stat = await lstat(join(root, path));
    if (stat.isDirectory()) rows.push(...(await extractedFiles(root, path)));
    else if (stat.isFile()) rows.push(path);
  }
  return rows;
};

const expectExtractionMatchesTree = async (
  image: string,
  root: string,
): Promise<void> => {
  const tree = sourceTree();
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: image,
      inputFormat: "squashfs",
      outputRoot: join(root, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(extracted.containment_verified).toBe(true);
    const out = extracted.output_root;
    for (const [path, node] of tree) {
      if (node.kind !== "file") continue;
      expect(sha256(await readFile(join(out, path))), path).toBe(
        sha256(node.data),
      );
    }
    // Extraction materializes regular files only; directories appear as
    // their parents, and symlinks stay inventory facts.
    expect((await extractedFiles(out)).sort()).toEqual(
      [...tree]
        .filter(([, node]) => node.kind === "file")
        .map(([path]) => path)
        .sort(),
    );
  } finally {
    await resourceScope.close();
  }
};

describe("real mksquashfs images", () => {
  it.for<[string, number, readonly string[]]>([
    ["gzip", BLOCK, []],
    ["gzip", 4096, []],
    ["gzip", BLOCK, ["-no-fragments"]],
    ["gzip", BLOCK, ["-always-use-fragments"]],
    ["lz4", BLOCK, []],
    ["zstd", BLOCK, []],
    ["zstd", 1024 * 1024, []],
  ])(
    "reads and extracts a %s image with %i-byte blocks %j",
    async ([compressor, blockSize, extra], context) => {
      if (mksquashfs === undefined) {
        context.skip(SKIP_REASON);
        return;
      }
      const { image, root } = await buildImage(compressor, blockSize, extra);
      const snapshot = await scanCanonicalArtifactInventory(image);
      expect(snapshot.manifest.root_format).toBe("squashfs");
      expect(snapshot.coverage.status).toBe("complete");
      const tree = sourceTree();
      const files = [...tree.values()].filter((n) => n.kind === "file");
      const links = [...tree.values()].filter((n) => n.kind === "symlink");
      expect(
        snapshot.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      ).toMatchObject({
        kind: "squashfs-image",
        magic: "hsqs",
        version: "4.0",
        compressor,
        block_size: blockSize,
        inventory: "available",
        file_count: files.length,
        // The root directory is the image itself, not a counted entry.
        directory_count: tree.size - files.length - links.length,
        symlink_count: links.length,
        special_count: 0,
      });
      expect(
        snapshot.occurrences
          .map((row) => row.logical_path)
          .filter((path) => path !== ".")
          .sort(),
      ).toEqual([...tree.keys()].sort());
      for (const path of ["bin/busybox", "bin/vi"])
        expect(
          snapshot.occurrences.find((row) => row.logical_path === path)
            ?.format_metadata,
          path,
        ).toMatchObject({ kind: "squashfs-entry", link_count: 2 });
      if (blockSize === BLOCK) {
        const entry = (path: string) =>
          snapshot.occurrences.find((row) => row.logical_path === path)
            ?.format_metadata;
        // mksquashfs packs a multi-block file's tail into a fragment only
        // when asked; small files always go to fragments unless disabled.
        const tails = extra.includes("-always-use-fragments");
        expect(entry("bin/busybox")).toMatchObject({
          data_block_count: tails ? 3 : 4,
          sparse_block_count: 0,
          fragment_tail_bytes: tails ? 4321 : 0,
        });
        expect(entry("var/sparse.bin")).toMatchObject({
          data_block_count: tails ? 3 : 4,
          sparse_block_count: 2,
          fragment_tail_bytes: tails ? 777 : 0,
        });
      }
      await expectReaderMatchesTree(image);
      await expectExtractionMatchesTree(image, root);
    },
  );

  it("reports a real xz image's superblock with the named limitation", async (context) => {
    if (mksquashfs === undefined) {
      context.skip(SKIP_REASON);
      return;
    }
    const { image } = await buildImage("xz", BLOCK);
    const snapshot = await scanCanonicalArtifactInventory(image);
    expect(snapshot.manifest.root_format).toBe("squashfs");
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContain(squashfsCompressorLimitation("xz"));
    expect(
      snapshot.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "squashfs-image",
      compressor: "xz",
      inventory: "unavailable",
    });
  });
});

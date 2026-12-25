import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { rewriteZipMemberName } from "../../fixtures/zipNames.js";
import type { ArtifactEntry } from "../../../src/resources/ArtifactReader.js";
import { ZipArtifactReader } from "../../../src/resources/index.js";

it("retains distinct occurrences when ZIP paths normalize to the same child", async () => {
  const root = await createTestTempDirectory("rea-zip-relative-duplicates-");
  const path = join(root, "duplicates.zip");
  await writeOrderedZip(path, ["./data.txt", "data.txt"]);

  const inventory = await inventoryArtifact(path);
  const occurrences = inventory.occurrences.filter(
    ({ logical_path }) => logical_path === "data.txt",
  );
  expect(occurrences).toHaveLength(2);
  expect(
    new Set(occurrences.map(({ occurrence_id }) => occurrence_id)).size,
  ).toBe(2);
  expect(
    occurrences.map(({ source_path, limitations }) => ({
      source_path,
      limitations,
    })),
  ).toEqual([
    { source_path: "./data.txt", limitations: [] },
    { source_path: undefined, limitations: [] },
  ]);
  expect(inventory.limitations).toContain(
    `1 ZIP member name(s) have empty or "." folder segments, such as a leading ./, omitted from their logical paths; each occurrence's source_path keeps the recorded name.`,
  );
  expect(inventory.coverage.status).toBe("complete");
});

it.each([".", "././."])(
  "rejects a non-directory ZIP entry spelled %s instead of skipping it as a root marker",
  async (name) => {
    const root = await createTestTempDirectory("rea-zip-root-file-");
    const path = join(root, "root-file.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(name, new TextReader("not a directory"));
    await writeFile(path, await writer.close());

    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "path",
    });
  },
);

it.each([
  { sourcePath: ".", path: "." },
  { sourcePath: "./", path: "" },
])(
  "does not skip a ZIP symlink spelled $sourcePath",
  async ({ sourcePath, path: logicalPath }) => {
    const root = await createTestTempDirectory("rea-zip-root-symlink-");
    const path = join(root, "root-symlink.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      msDosCompatible: false,
      versionMadeBy: 0x0314,
      externalFileAttributes: 0o120777 * 0x10000,
    });
    await writer.add(sourcePath, new TextReader("target"));
    await writeFile(path, await writer.close());

    const reader = new ZipArtifactReader(path, "zip");
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(entries).toMatchObject([
        { path: logicalPath, kind: "symlink", declaredSize: 6 },
      ]);
    } finally {
      await reader.close();
    }
  },
);

it("rejects traversal after removing harmless leading current-directory prefixes", async () => {
  const root = await createTestTempDirectory("rea-zip-relative-traversal-");
  const path = join(root, "traversal.zip");
  await writeOrderedZip(path, ["./../escape.txt"]);

  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "path",
    message: 'Artifact path is not normalized: "../escape.txt"',
  });
});

it.each(["a/.", "a/./..//b", "a//../b", "//a/b"])(
  "still rejects the ZIP file name %s",
  async (name) => {
    const root = await createTestTempDirectory("rea-zip-inner-traversal-");
    const path = join(root, "inner.zip");
    await writeOrderedZip(path, [name]);
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "path",
    });
  },
);

it("skips a POSIX root directory marker (/) and inventories the other members", async () => {
  const root = await createTestTempDirectory("rea-zip-posix-root-");
  const path = join(root, "posix-root.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("/", undefined, { directory: true });
  await writer.add("app.js", new TextReader("retained bytes"));
  await writeFile(path, await writer.close());

  const inventory = await inventoryArtifact(path);
  expect(inventory.occurrences.map(({ logical_path }) => logical_path)).toEqual(
    [".", "app.js"],
  );
  expect(inventory.coverage.status).toBe("complete");
});

it.each([
  { name: "/escape.txt", directory: false },
  { name: "/nested/", directory: true },
  { name: "//", directory: true },
])("still rejects the absolute ZIP name $name", async ({ name, directory }) => {
  const root = await createTestTempDirectory("rea-zip-absolute-");
  const path = join(root, "absolute.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  if (directory) await writer.add(name, undefined, { directory: true });
  else await writer.add(name, new TextReader("escape"));
  await writeFile(path, await writer.close());

  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "path",
  });
});

it("does not skip a ZIP symlink spelled /", async () => {
  const root = await createTestTempDirectory("rea-zip-posix-root-symlink-");
  const path = join(root, "root-symlink.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    msDosCompatible: false,
    versionMadeBy: 0x0314,
    externalFileAttributes: 0o120777 * 0x10000,
  });
  await writer.add("/", new TextReader("target"));
  await writeFile(path, await writer.close());

  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "path",
  });
});

const FAT_HOST = { msDosCompatible: true, versionMadeBy: 20 };
const writeHostZip = async (
  names: readonly string[],
  host: object = FAT_HOST,
  file = "windows.zip",
) => {
  const path = join(await createTestTempDirectory("rea-zip-windows-"), file);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const name of names)
    await writer.add(
      name,
      new TextReader(name.endsWith("\\") ? "" : "retained bytes"),
      host,
    );
  await writeFile(path, await writer.close());
  return path;
};
const memberPaths = async (path: string) => {
  const { occurrences, limitations } = await inventoryArtifact(path);
  return {
    members: occurrences
      .slice(1)
      .map(({ logical_path, source_path, entry_kind }) => ({
        logical_path,
        source_path,
        entry_kind,
      })),
    limitations: limitations.filter((text) => text.includes("member name(s)")),
  };
};
const BACKSLASH_LIMITATION =
  "ZIP member name(s) written for a FAT host use backslashes as folder separators, as Windows PowerShell 5.1 does; their logical paths use forward slashes and each occurrence's source_path keeps the recorded name.";

it("reads backslashes in names from a FAT host as folder separators", async () => {
  const names = ["plain.txt", ".hidden\\x.txt", "中文\\x.txt", "empty\\"];
  const { members, limitations } = await memberPaths(await writeHostZip(names));
  expect(members).toHaveLength(names.length);
  expect(members).toEqual(
    expect.arrayContaining([
      {
        logical_path: "plain.txt",
        source_path: undefined,
        entry_kind: "file",
      },
      {
        logical_path: ".hidden/x.txt",
        source_path: names[1],
        entry_kind: "file",
      },
      {
        logical_path: "中文/x.txt",
        source_path: names[2],
        entry_kind: "file",
      },
      { logical_path: "empty", source_path: names[3], entry_kind: "directory" },
    ]),
  );
  expect(limitations).toEqual([`3 ${BACKSLASH_LIMITATION}`]);
});

it("omits a current-directory prefix written with a backslash", async () => {
  const { members, limitations } = await memberPaths(
    await writeHostZip([".\\.\\sub\\data.txt"]),
  );
  expect(members.map(({ logical_path }) => logical_path)).toEqual([
    "sub/data.txt",
  ]);
  expect(limitations).toEqual([
    expect.stringContaining(
      `1 ZIP member name(s) have empty or "." folder segments, such as a leading .\\, omitted`,
    ),
    `1 ${BACKSLASH_LIMITATION}`,
  ]);
});

it("drops empty and dot folders inside a ZIP member name", async () => {
  const names = [
    "src/./a.txt",
    "src//b.txt",
    ".//src/c.txt",
    "src\\.\\\\d.txt",
    "src/a.txt",
  ];
  const { members, limitations } = await memberPaths(await writeHostZip(names));
  expect(
    members.map(({ logical_path, source_path }) => [logical_path, source_path]),
  ).toEqual([
    ["src/a.txt", "src/./a.txt"],
    ["src/a.txt", undefined],
    ["src/b.txt", "src//b.txt"],
    ["src/c.txt", ".//src/c.txt"],
    ["src/d.txt", "src\\.\\\\d.txt"],
  ]);
  expect(limitations).toEqual([
    expect.stringMatching(/^1 ZIP member name.*leading \.\\, omitted/u),
    `1 ${BACKSLASH_LIMITATION}`,
    expect.stringMatching(/^3 ZIP member name.*leading \.\/, omitted/u),
  ]);
});

it("counts each recorded ZIP prefix once when both spellings lead to the same member path", async () => {
  const names = ["./sub/data.txt", ".\\.\\sub\\data.txt", "sub\\data.txt"];
  const { members, limitations } = await memberPaths(await writeHostZip(names));
  expect(
    members.map(({ logical_path, source_path }) => [logical_path, source_path]),
  ).toEqual(names.map((name) => ["sub/data.txt", name]));
  expect(limitations).toEqual([
    expect.stringContaining(
      `1 ZIP member name(s) have empty or "." folder segments, such as a leading ./, omitted`,
    ),
    expect.stringContaining(
      `1 ZIP member name(s) have empty or "." folder segments, such as a leading .\\, omitted`,
    ),
    `2 ${BACKSLASH_LIMITATION}`,
  ]);
});

const UNIX_HOST = { msDosCompatible: false, versionMadeBy: 0x0314 };
it.each([
  { name: "a\\b.txt", host: UNIX_HOST, file: "unix.zip" },
  { name: "a\\b.txt", host: FAT_HOST, file: "library.jar" },
  { name: "a/b\\c.txt", host: FAT_HOST, file: "mixed.zip" },
  { name: "..\\escape.txt", host: FAT_HOST, file: "traversal.zip" },
  { name: "a\\.", host: FAT_HOST, file: "dot.zip" },
  { name: ".\\\\C:\\x.txt", host: FAT_HOST, file: "drive.zip" },
  { name: "\\root.txt", host: FAT_HOST, file: "root.zip" },
])("keeps the backslash in $name of $file", async ({ name, host, file }) => {
  const { members, limitations } = await memberPaths(
    await writeHostZip([name], host, file),
  );
  expect(members).toEqual([
    { logical_path: name, source_path: undefined, entry_kind: "file" },
  ]);
  expect(limitations).toEqual([]);
});

it("reports an absolute FAT name as recorded", async () => {
  const name = "C:\\x\\y.txt";
  await expect(memberPaths(await writeHostZip([name]))).rejects.toThrow(
    JSON.stringify(name),
  );
});

it("counts only the prefix of a name that keeps its backslash", async () => {
  const { members, limitations } = await memberPaths(
    await writeHostZip(["./a\\b.txt"]),
  );
  expect(members).toEqual([
    {
      logical_path: "a\\b.txt",
      source_path: "./a\\b.txt",
      entry_kind: "file",
    },
  ]);
  expect(limitations).toEqual([
    expect.stringMatching(/^1 ZIP .* folder segments/u),
  ]);
});

it("refuses a backslash name that needs a folder where a member is a file", async () => {
  await expect(
    memberPaths(await writeHostZip(["sub", "sub\\x.txt"])),
  ).rejects.toThrow('Artifact prefix conflict: "sub/x.txt"');
});

it("keeps recorded names for readers that look members up by exact name", async () => {
  const path = await writeHostZip(["c\\D.java", ".\\a\\b.txt"]);
  const reader = new ZipArtifactReader(path, "zip");
  try {
    const paths: string[] = [];
    for await (const entry of reader.entries()) paths.push(entry.path);
    expect(paths).toEqual(["c\\D.java", ".\\a\\b.txt"]);
  } finally {
    await reader.close();
  }
});

const writeRawNameZip = async (
  name: Buffer,
  utf8Flag: boolean,
  extraField = new Map<number, Uint8Array>(),
) => {
  const path = await writeHostZip([]);
  const placeholder = "_".repeat(name.length);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(placeholder, new TextReader("retained bytes"), {
    ...FAT_HOST,
    extraField,
  });
  const archive = Buffer.from(await writer.close());
  await writeFile(
    path,
    rewriteZipMemberName(archive, placeholder, name, { utf8Flag }),
  );
  return path;
};

it("keeps a nonempty FAT member whose name ends in a backslash", async () => {
  const path = await writeRawNameZip(Buffer.from("data\\"), true);
  expect((await memberPaths(path)).members).toEqual([
    { logical_path: "data\\", source_path: undefined, entry_kind: "file" },
  ]);
});

it.each([
  { raw: Buffer.from([0x95, 0x5c, 0x2e, 0x74]), logicalPath: "ò\\.t" },
  { raw: Buffer.from([0x95, 0x41, 0x5c, 0x74]), logicalPath: "òA/t" },
])(
  "separates a name without a declared encoding only where 0x5c cannot end a multibyte character: $logicalPath",
  async ({ raw, logicalPath }) => {
    const { members } = await memberPaths(await writeRawNameZip(raw, false));
    expect(members.map(({ logical_path }) => logical_path)).toEqual([
      logicalPath,
    ]);
  },
);

it("separates a multibyte name that has a valid Unicode Path field", async () => {
  const raw = Buffer.from([0xd6, 0xd0, 0x5c, 0x78]);
  const unicodePath = Buffer.concat([
    Buffer.from([1, 0, 0, 0, 0]),
    Buffer.from("中\\x"),
  ]);
  unicodePath.writeUInt32LE(crc32(raw), 1);
  const path = await writeRawNameZip(
    raw,
    false,
    new Map([[0x7075, unicodePath]]),
  );
  expect((await memberPaths(path)).members).toEqual([
    { logical_path: "中/x", source_path: "中\\x", entry_kind: "file" },
  ]);
});

import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { createPackage, createPackageWithOptions } from "@electron/asar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

import { scanArtifactInventory } from "../../fixtures/artifactInventory.js";
import { readJavaScriptArtifactFiles } from "../../support/javascriptApplicationScope.js";
import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { DirectoryArtifactReader } from "../../../src/resources/index.js";

const stageArchive = <T>(write: (root: string) => Promise<T>) => {
  let root = "";
  let input: T;
  beforeAll(async () => {
    root = (await createTestWorkspace("rea-ingestion-content-identity-")).root;
    input = await write(root);
  });
  afterAll(async () => {
    if (root) await removeTestWorkspace(root);
  });
  return () => input;
};

const writeContainer = async (root: string) => {
  const source = join(root, "source");
  const bundle = join(root, "bundle");
  await Promise.all([mkdir(source), mkdir(bundle)]);
  await writeFile(join(source, "main.js"), "module.exports = 42;\n");
  await writeFile(join(source, "asset.txt"), "original asset");
  const archive = join(bundle, "app.asar");
  await createPackage(source, archive);
  return { source, bundle, archive };
};

describe("JavaScript artifact ingestion content identities", () => {
  it.each([
    ["changed-asset", "directory", stageArchive(writeContainer)],
    ["added-asset", "directory", stageArchive(writeContainer)],
    ["changed-asset", "asar", stageArchive(writeContainer)],
    ["added-asset", "asar", stageArchive(writeContainer)],
  ] as const)(
    "rejects a rebuilt container with %s for a %s input and unchanged source",
    async (change, format, fixture) => {
      const { source, bundle, archive } = fixture();
      const snapshot = await scanArtifactInventory(
        format === "asar" ? archive : bundle,
      );
      await writeFile(
        join(source, change === "changed-asset" ? "asset.txt" : "new.txt"),
        "rebuilt asset",
      );
      await createPackage(source, archive);
      const reader =
        format === "asar"
          ? new AsarArtifactReader(archive)
          : new DirectoryArtifactReader(bundle);
      try {
        await expect(
          readJavaScriptArtifactFiles(reader, snapshot),
        ).rejects.toMatchObject({ reason: "integrity" });
      } finally {
        await reader.close();
      }
    },
  );

  it("rejects changed opaque native-addon bytes after inventory", async () => {
    const root = await createTestTempDirectory("rea-ingestion-native-bytes-");
    const addon = join(root, "addon.node");
    await writeFile(addon, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1]));
    const snapshot = await scanArtifactInventory(root);
    await writeFile(addon, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 2]));
    const reader = closedAfterTest(new DirectoryArtifactReader(root));
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot),
    ).rejects.toMatchObject({ reason: "integrity" });
  });

  const direct = stageArchive(writeContainer);
  it("preserves an unchanged direct ASAR raw identity and source", async () => {
    const { archive } = direct();
    const snapshot = await scanArtifactInventory(archive);
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    const files = await readJavaScriptArtifactFiles(reader, snapshot);
    expect(files.containers).toEqual([]);
    expect(files.files.find(({ path }) => path === "main.js")).toMatchObject({
      container_sha256: snapshot.manifest.root_sha256,
      text: { included: true, value: "module.exports = 42;\n" },
    });
  });

  const replacement = stageArchive(writeContainer);
  it("rejects a same-size ASAR replacement against the inventoried root digest", async () => {
    const { source, archive } = replacement();
    const snapshot = await scanArtifactInventory(archive);
    const original = await lstat(archive);
    await writeFile(join(source, "main.js"), "module.exports = 43;\n");
    await createPackage(source, archive);
    expect((await lstat(archive)).size).toBe(original.size);

    const reader = closedAfterTest(new AsarArtifactReader(archive));
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot),
    ).rejects.toMatchObject({ reason: "integrity" });
  });

  const cancellation = stageArchive(writeContainer);
  it("preserves typed cancellation when the direct ASAR filesystem stream aborts", async () => {
    const { archive } = cancellation();
    const snapshot = await scanArtifactInventory(archive);
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    const controller = new AbortController();
    const reading = readJavaScriptArtifactFiles(
      reader,
      snapshot,
      controller.signal,
    );
    controller.abort();
    await expect(reading).rejects.toMatchObject({ reason: "cancelled" });
  });

  const missing = stageArchive(writeContainer);
  it("retains filesystem error context in typed IO failures", async () => {
    const { archive } = missing();
    const snapshot = await scanArtifactInventory(archive);
    await rm(archive);
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot),
    ).rejects.toMatchObject({ reason: "io", cause: { code: "ENOENT" } });
  });

  const opaque = stageArchive(writeContainer);
  it("preserves unchanged container and opaque addon identities", async () => {
    const { bundle } = opaque();
    await writeFile(join(bundle, "addon.node"), Buffer.from([1, 2, 3]));
    const snapshot = await scanArtifactInventory(bundle);
    const reader = closedAfterTest(new DirectoryArtifactReader(bundle));
    const files = await readJavaScriptArtifactFiles(reader, snapshot);
    expect(files.containers).toHaveLength(1);
    expect(files.files.find(({ path }) => path === "addon.node")).toMatchObject(
      {
        text: { included: false, reason: "not-applicable" },
      },
    );
    expect(
      files.files.find(({ path }) => path === "app.asar/main.js")?.text,
    ).toEqual({ included: true, value: "module.exports = 42;\n" });
  });
});

describe("JavaScript artifact inventory indexing cancellation", () => {
  const preAborted = stageArchive(writeContainer);
  it("reports a pre-aborted inventory read before validating missing source paths", async () => {
    const { bundle } = preAborted();
    const snapshot = await scanArtifactInventory(bundle);
    const reader = closedAfterTest(new DirectoryArtifactReader(bundle));
    const reason = new Error("cancel before inventory indexing");
    const entries = vi.spyOn(reader, "entries");
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot, AbortSignal.abort(reason), [
        "missing.js",
      ]),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(entries).not.toHaveBeenCalled();
  });

  const interrupted = stageArchive(writeContainer);
  it("checks cancellation from the final inventory batch before validating selectors", async () => {
    const { bundle } = interrupted();
    const snapshot = await scanArtifactInventory(bundle);
    const controller = new AbortController();
    const reason = new Error("cancel during the last inventory batch");
    const occurrences = snapshot.occurrences.map((occurrence) => ({
      ...occurrence,
      get artifact_format() {
        if (occurrence.logical_path === "app.asar")
          setImmediate(() => controller.abort(reason));
        return occurrence.artifact_format;
      },
    }));
    const reader = closedAfterTest(new DirectoryArtifactReader(bundle));
    const entries = vi.spyOn(reader, "entries");
    await expect(
      readJavaScriptArtifactFiles(
        reader,
        { ...snapshot, occurrences },
        controller.signal,
        ["missing.js"],
      ),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(entries).not.toHaveBeenCalled();
  });
});

it("refuses normalized ASAR name collisions without claiming changed bytes", async () => {
  const root = await createTestTempDirectory("rea-asar-unicode-collision-");
  const archive = join(root, "twins.asar");
  const first = Buffer.from("console.log(1)\n");
  const second = Buffer.from("console.log(2)\n");
  const entry = (contents: Buffer, offset: number) => ({
    size: contents.length,
    offset: String(offset),
    integrity: {
      algorithm: "SHA256",
      hash: createHash("sha256").update(contents).digest("hex"),
    },
  });
  const header = asarHeaderBytes(
    JSON.stringify({
      files: {
        "café.js": entry(first, 0),
        "cafe\u0301.js": entry(second, first.length),
      },
    }),
  );
  const bytes = Buffer.concat([header, first, second]);
  await writeFile(archive, bytes);
  const snapshot = await scanArtifactInventory(archive);
  const occurrences = snapshot.occurrences.filter(
    ({ logical_path }) => logical_path === "café.js",
  );
  expect(occurrences).toHaveLength(2);
  expect(
    new Set(occurrences.map(({ occurrence_id }) => occurrence_id)).size,
  ).toBe(2);
  expect(
    occurrences.every(({ hash_status }) => hash_status === "verified"),
  ).toBe(true);

  const reader = new AsarArtifactReader(archive);
  try {
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot),
    ).rejects.toMatchObject({
      reason: "path",
      message: expect.stringContaining("café.js"),
      partialObservation: { kind: "artifact-inventory", inventory: snapshot },
    });
  } finally {
    await reader.close();
  }

  const changed = Buffer.from(bytes);
  changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
  await writeFile(archive, changed);
  const changedReader = closedAfterTest(new AsarArtifactReader(archive));
  await expect(
    readJavaScriptArtifactFiles(changedReader, snapshot),
  ).rejects.toMatchObject({
    reason: "integrity",
  });
});

it("does not attribute a colliding opaque path to one inventory occurrence", async () => {
  const root = await createTestTempDirectory("rea-asar-opaque-collision-");
  const archive = join(root, "opaque.asar");
  const entries = [
    ["main.js", "export const ready = true;"],
    ["café.txt", "first"],
    ["cafe\u0301.txt", "second"],
  ] as const;
  let offset = 0;
  const files = Object.fromEntries(
    entries.map(([name, text]) => {
      const bytes = Buffer.from(text);
      const entry = { size: bytes.length, offset: String(offset) };
      offset += bytes.length;
      return [name, entry];
    }),
  );
  await writeFile(
    archive,
    Buffer.concat([
      asarHeaderBytes(JSON.stringify({ files })),
      ...entries.map(([, text]) => Buffer.from(text)),
    ]),
  );
  const snapshot = await scanArtifactInventory(archive);
  const reader = closedAfterTest(new AsarArtifactReader(archive));
  const result = await readJavaScriptArtifactFiles(reader, snapshot);
  expect(result.files.map(({ path }) => path)).toContain("main.js");
  expect(result.unanalyzed_files?.get("café.txt")).toEqual({
    path: "café.txt",
    container_sha256: snapshot.manifest.root_sha256,
    sha256: null,
    bytes: null,
    inventory_artifact_id: null,
    limitations: [
      "Multiple inventory occurrences share this normalized path; content identity is unknown.",
    ],
  });
});

it.each(["unavailable", "packed-first", "packed-last"] as const)(
  "handles normalized relevant ASAR collisions with %s content",
  async (availability) => {
    const root = await createTestTempDirectory("rea-asar-missing-collision-");
    const archive = join(root, "missing.asar");
    const main = Buffer.from("export const ready = true;\n");
    const packed = Buffer.from("export const sibling = true;\n");
    const missing = { size: packed.length, unpacked: true };
    const present = { size: packed.length, offset: String(main.length) };
    const files = {
      "main.js": { size: main.length, offset: "0" },
      "cafe\u0301.js": availability === "packed-first" ? present : missing,
      "café.js": availability === "packed-last" ? present : missing,
    };
    await writeFile(
      archive,
      Buffer.concat([
        asarHeaderBytes(JSON.stringify({ files })),
        main,
        ...(availability === "unavailable" ? [] : [packed]),
      ]),
    );
    const snapshot = await scanArtifactInventory(archive);
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    const result = readJavaScriptArtifactFiles(reader, snapshot);
    if (availability === "unavailable") {
      const files = await result;
      expect(files.files.map(({ path }) => path)).toEqual(["main.js"]);
      expect(files.unanalyzed_files?.get("café.js")).toMatchObject({
        path: "café.js",
        inventory_artifact_id: null,
        sha256: null,
        limitations: [
          expect.stringContaining("Multiple inventory occurrences"),
        ],
      });
    } else {
      await expect(result).rejects.toMatchObject({
        reason: "path",
        message: expect.stringContaining("café.js"),
      });
    }
  },
);

it.each(["file-first", "link-first"] as const)(
  "rejects mixed-kind normalized ASAR collisions at inventory (%s)",
  async (order) => {
    const root = await createTestTempDirectory("rea-asar-mixed-collision-");
    const archive = join(root, "mixed.asar");
    const file = { size: 1, offset: "0" };
    const link = { link: "target.txt" };
    const files = {
      "cafe\u0301.txt": order === "file-first" ? file : link,
      "café.txt": order === "file-first" ? link : file,
    };
    await writeFile(
      archive,
      Buffer.concat([
        asarHeaderBytes(JSON.stringify({ files })),
        Buffer.from("x"),
      ]),
    );
    await expect(scanArtifactInventory(archive)).rejects.toMatchObject({
      reason: "path",
      message: expect.stringContaining("café.txt"),
    });
  },
);

const writeSelectiveArchive = async (root: string) => {
  const source = join(root, "source");
  const archive = join(root, "app.asar");
  await mkdir(source);
  const largeBody = `export const payload = "${"x".repeat(300 * 1024)}";\n`;
  await writeFile(join(source, "main.js"), "export const main = 1;\n");
  await writeFile(join(source, "unselected.js"), "export const unused = 2;\n");
  await writeFile(join(source, "small.js"), "");
  await writeFile(join(source, "large.js"), largeBody);
  await writeFile(
    join(source, "addon.node"),
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1]),
  );
  await createPackageWithOptions(source, archive, { unpack: "addon.node" });
  return { source, archive, largeBody };
};

describe("JavaScript ASAR source_paths verification", () => {
  const selection = stageArchive(writeSelectiveArchive);
  it("skips opening unselected packed entries while reading selected files and verifying unpacked binaries", async () => {
    const { archive, largeBody } = selection();
    const snapshot = await scanArtifactInventory(archive);
    const reader = new AsarArtifactReader(archive);
    const openSpy = vi.spyOn(reader, "open");
    try {
      const result = await readJavaScriptArtifactFiles(
        reader,
        snapshot,
        undefined,
        ["main.js", "large.js", "small.js"],
      );
      const openedPaths = openSpy.mock.calls.map(([entry]) => entry.path);
      expect(openedPaths).not.toContain("unselected.js");
      expect(openedPaths).toEqual(
        expect.arrayContaining([
          "main.js",
          "large.js",
          "small.js",
          "addon.node",
        ]),
      );
      expect(result.files.find(({ path }) => path === "main.js")?.text).toEqual(
        {
          included: true,
          value: "export const main = 1;\n",
        },
      );
      expect(
        result.files.find(({ path }) => path === "small.js")?.text,
      ).toEqual({
        included: true,
        value: "",
      });
      expect(
        result.files.find(({ path }) => path === "large.js")?.text,
      ).toEqual({
        included: true,
        value: largeBody,
      });
      expect(
        result.files.find(({ path }) => path === "unselected.js")?.text,
      ).toEqual({
        included: false,
        reason: "outside-analysis-scope",
      });
      expect(
        result.files.find(({ path }) => path === "addon.node")?.text,
      ).toEqual({
        included: false,
        reason: "outside-analysis-scope",
      });
      expect(result.source_selection).toEqual({
        requested_paths: ["main.js", "large.js", "small.js"],
        unselected_files: 2,
      });
    } finally {
      openSpy.mockRestore();
      await reader.close();
    }
  });

  const replacement = stageArchive(writeSelectiveArchive);
  it("rejects same-size packed archive replacement even when only main.js is selected", async () => {
    const { source, archive } = replacement();
    const snapshot = await scanArtifactInventory(archive);
    const original = await lstat(archive);
    await writeFile(
      join(source, "unselected.js"),
      "export const unused = 3;\n",
    );
    await createPackageWithOptions(source, archive, { unpack: "addon.node" });
    expect((await lstat(archive)).size).toBe(original.size);

    const reader = closedAfterTest(new AsarArtifactReader(archive));
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot, undefined, ["main.js"]),
    ).rejects.toMatchObject({ reason: "integrity" });
  });

  const sizeMismatch = stageArchive(writeSelectiveArchive);
  it("rejects unselected packed entry size mismatch against inventory under source_paths", async () => {
    const { archive } = sizeMismatch();
    const snapshot = await scanArtifactInventory(archive);
    const unselectedOccurrence = snapshot.occurrences.find(
      ({ logical_path }) => logical_path === "unselected.js",
    );
    if (
      unselectedOccurrence === undefined ||
      unselectedOccurrence.artifact_id === null
    )
      throw new Error("Expected unselected.js occurrence in snapshot");
    const tamperedSnapshot = {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.artifact_id === unselectedOccurrence.artifact_id
          ? { ...node, size: node.size + 1 }
          : node,
      ),
    };
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    await expect(
      readJavaScriptArtifactFiles(reader, tamperedSnapshot, undefined, [
        "main.js",
      ]),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "member-identity",
    });
  });

  const unpacked = stageArchive(writeSelectiveArchive);
  it("rejects mutated unpacked companion bytes even when only packed main.js is selected", async () => {
    const { archive } = unpacked();
    const snapshot = await scanArtifactInventory(archive);
    await writeFile(
      join(`${archive}.unpacked`, "addon.node"),
      Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 2]),
    );
    const reader = closedAfterTest(new AsarArtifactReader(archive));
    await expect(
      readJavaScriptArtifactFiles(reader, snapshot, undefined, ["main.js"]),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "member-identity",
    });
  });
});

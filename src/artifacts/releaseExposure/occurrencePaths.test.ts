import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  diskPath,
  isOnDiskOccurrence,
  type InventoryOccurrence,
} from "./occurrencePaths.js";

const occurrence = (
  overrides: Partial<InventoryOccurrence> & {
    readonly occurrence_id: string;
    readonly logical_path: string;
  },
): InventoryOccurrence => ({
  artifact_id: null,
  parent_occurrence_id: null,
  entry_kind: "file",
  artifact_kind: "resource",
  artifact_format: "file",
  declared_size: 16,
  compressed_size: null,
  executable: false,
  encrypted: false,
  hash_status: "verified",
  source_location: null,
  limitations: [],
  ...overrides,
});

const formatOf = (item: InventoryOccurrence): string => item.artifact_format;

describe("occurrencePaths", () => {
  it.each([
    "squashfs",
    "romfs",
    "iso9660",
    "tar",
    "wxapkg",
    "android-super-image",
    "asar",
  ] as const)(
    "refuses host disk paths for members inside a %s container even with absolute source_path",
    (containerFormat) => {
      const rootPath = resolve("/tmp/container-image.bin");
      const hostTarget = resolve("/tmp/outside-host-file.txt");
      const root = occurrence({
        occurrence_id: "root",
        logical_path: ".",
        entry_kind: "file",
        artifact_kind: "container",
        artifact_format: containerFormat,
      });
      const dir = occurrence({
        occurrence_id: "dir",
        parent_occurrence_id: "root",
        logical_path: "entry-0",
        entry_kind: "directory",
        artifact_kind: "container",
        artifact_format: "directory",
        source_path: "C:",
      });
      const child = occurrence({
        occurrence_id: "child",
        parent_occurrence_id: "dir",
        logical_path: "entry-0/secret.txt",
        source_path: hostTarget,
      });
      const byId = new Map([
        [root.occurrence_id, root],
        [dir.occurrence_id, dir],
        [child.occurrence_id, child],
      ]);
      const input = { path: rootPath, directory: false };

      expect(isOnDiskOccurrence(input, root, byId, formatOf)).toBe(true);
      expect(diskPath(input, root, byId, formatOf)).toBe(rootPath);
      expect(isOnDiskOccurrence(input, child, byId, formatOf)).toBe(false);
      expect(diskPath(input, child, byId, formatOf)).toBeNull();
    },
  );

  it("refuses host disk paths for members inside a non-EXTRACTABLE container nested under a directory", () => {
    const rootPath = resolve("/tmp/release");
    const hostTarget = resolve("/tmp/outside-host-file.txt");
    const root = occurrence({
      occurrence_id: "root",
      logical_path: ".",
      entry_kind: "directory",
      artifact_kind: "container",
      artifact_format: "directory",
    });
    const image = occurrence({
      occurrence_id: "image",
      parent_occurrence_id: "root",
      logical_path: "rootfs.sqfs",
      entry_kind: "file",
      artifact_kind: "container",
      artifact_format: "squashfs",
    });
    const child = occurrence({
      occurrence_id: "child",
      parent_occurrence_id: "image",
      logical_path: "rootfs.sqfs/entry-0",
      source_path: hostTarget,
    });
    const byId = new Map([
      [root.occurrence_id, root],
      [image.occurrence_id, image],
      [child.occurrence_id, child],
    ]);
    const input = { path: rootPath, directory: true };

    expect(isOnDiskOccurrence(input, image, byId, formatOf)).toBe(true);
    expect(diskPath(input, image, byId, formatOf)).toBe(
      join(rootPath, "rootfs.sqfs"),
    );
    expect(isOnDiskOccurrence(input, child, byId, formatOf)).toBe(false);
    expect(diskPath(input, child, byId, formatOf)).toBeNull();
  });

  it("resolves normal on-disk directory members and fails closed on unresolved parents", () => {
    const rootPath = resolve("/tmp/release");
    const root = occurrence({
      occurrence_id: "root",
      logical_path: ".",
      entry_kind: "directory",
      artifact_kind: "container",
      artifact_format: "directory",
    });
    const framework = occurrence({
      occurrence_id: "fw",
      parent_occurrence_id: "root",
      logical_path: "App.framework",
      entry_kind: "directory",
      artifact_kind: "framework",
      artifact_format: "directory",
    });
    const normal = occurrence({
      occurrence_id: "normal",
      parent_occurrence_id: "fw",
      logical_path: "App.framework/notes.txt",
    });
    const orphan = occurrence({
      occurrence_id: "orphan",
      parent_occurrence_id: null,
      logical_path: "ambiguous/notes.txt",
      source_path: resolve("/tmp/outside-host-file.txt"),
    });
    const byId = new Map([
      [root.occurrence_id, root],
      [framework.occurrence_id, framework],
      [normal.occurrence_id, normal],
      [orphan.occurrence_id, orphan],
    ]);
    const input = { path: rootPath, directory: true };

    expect(isOnDiskOccurrence(input, normal, byId, formatOf)).toBe(true);
    expect(diskPath(input, normal, byId, formatOf)).toBe(
      join(rootPath, "App.framework", "notes.txt"),
    );
    expect(isOnDiskOccurrence(input, orphan, byId, formatOf)).toBe(false);
    expect(diskPath(input, orphan, byId, formatOf)).toBeNull();
  });
});

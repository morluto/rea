import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import {
  admitGhidraLanguageOverride,
  readGhidraLanguageCatalog,
} from "./GhidraLanguageCatalog.js";

const ldefs = (name: string): string =>
  `<language_definitions><language id="${name}:LE:32:default"><compiler id="default"/></language></language_definitions>`;

// The header macOS writes for a file's extended attributes on a foreign
// volume or in a tar archive: not XML.
const APPLE_DOUBLE = Buffer.concat([
  Buffer.from("0005160700020000", "hex"),
  Buffer.from("Mac OS X        "),
  Buffer.alloc(32),
]);

const write = async (
  root: string,
  path: string,
  content: string | Buffer,
): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
};

const catalogNames = async (root: string): Promise<string[]> => {
  const resources = new ArtifactResourceScope();
  try {
    const catalog = await readGhidraLanguageCatalog(root, resources);
    return catalog.definitions.map(({ id }) => id.split(":")[0]!);
  } finally {
    await resources.close();
  }
};

describe("Ghidra language catalog discovery", () => {
  it("skips an AppleDouble ._ file beside a valid .ldefs, as Ghidra does", async () => {
    const root = await createTestTempDirectory("rea-ghidra-catalog-dot-");
    await write(root, "Ghidra/Processors/A/Module.manifest", "");
    await write(root, "Ghidra/Processors/A/data/languages/a.ldefs", ldefs("A"));
    await write(
      root,
      "Ghidra/Processors/A/data/languages/._a.ldefs",
      APPLE_DOUBLE,
    );
    const resources = new ArtifactResourceScope();
    try {
      const catalog = await readGhidraLanguageCatalog(root, resources);
      expect(catalog.definitions.map(({ ldefsPath }) => ldefsPath)).toEqual([
        join(root, "Ghidra/Processors/A/data/languages/a.ldefs"),
      ]);
      // REA_GHIDRA_LANGUAGE_ID reads the same catalog.
      expect(
        admitGhidraLanguageOverride(
          { languageId: "A:LE:32:default" },
          catalog,
          root,
          "12.2",
        ),
      ).toBeNull();
    } finally {
      await resources.close();
    }
  });

  it("finds the .ldefs files of installation modules by Ghidra's search", async () => {
    const root = await createTestTempDirectory("rea-ghidra-catalog-modules-");
    const module = async (path: string, manifest = "") =>
      write(root, `${path}/Module.manifest`, manifest);
    await module("GPL/G");
    await write(root, "GPL/G/data/languages/g.ldefs", ldefs("Gpl"));
    // A module three levels below Ghidra; four is too deep.
    await module("Ghidra/Extensions/Group/Deep");
    await write(
      root,
      "Ghidra/Extensions/Group/Deep/data/d.ldefs",
      ldefs("Deep"),
    );
    await module("Ghidra/a/b/c/TooDeep");
    await write(root, "Ghidra/a/b/c/TooDeep/data/t.ldefs", ldefs("TooDeep"));
    // The module search skips build folders and folders without a manifest.
    await module("Ghidra/build/Built");
    await write(root, "Ghidra/build/Built/data/b.ldefs", ldefs("BuildFolder"));
    await write(
      root,
      "Ghidra/Processors/None/data/languages/n.ldefs",
      ldefs("NoManifest"),
    );
    // Data and build/data are searched at any depth, without excluded names.
    await module("Ghidra/Processors/A");
    await write(root, "Ghidra/Processors/A/data/languages/a.ldefs", ldefs("A"));
    await write(
      root,
      "Ghidra/Processors/A/data/languages/old/nested.ldefs",
      ldefs("Nested"),
    );
    await write(root, "Ghidra/Processors/A/data/test/x.ldefs", ldefs("Test"));
    await write(
      root,
      "Ghidra/Processors/A/build/data/languages/built.ldefs",
      ldefs("Built"),
    );
    await write(root, "Ghidra/Processors/A/Inner/data/i.ldefs", ldefs("Inner"));
    await write(root, "Ghidra/Processors/A/data/upper.LDEFS", ldefs("Upper"));
    await module("Ghidra/Processors/B", "DATA SEARCH IGNORE DIR: skip\n");
    await write(root, "Ghidra/Processors/B/data/skip/s.ldefs", ldefs("Skip"));
    await write(root, "Ghidra/Processors/B/data/kept/k.ldefs", ldefs("Kept"));
    expect(await catalogNames(root)).toEqual([
      "Gpl",
      "Deep",
      "A",
      "Nested",
      "Built",
      "Kept",
    ]);
  });

  it("reads a manifest's ignored folders as Ghidra's ModuleManifestFile does", async () => {
    const root = await createTestTempDirectory("rea-ghidra-catalog-manifest-");
    // Java trims code units up to U+0020 and splits lines on CR, LF or CRLF;
    // a BOM is kept, so the first line names no folder.
    await write(
      root,
      "Ghidra/Processors/T/Module.manifest",
      "﻿DATA SEARCH IGNORE DIR: bom\r\n\tDATA SEARCH IGNORE DIR:  tab \rDATA SEARCH IGNORE DIR: cr\n",
    );
    for (const name of ["bom", "tab", "cr"])
      await write(
        root,
        `Ghidra/Processors/T/data/${name}/${name}.ldefs`,
        ldefs(name),
      );
    // A license line without a space-separated value discards the manifest.
    await write(
      root,
      "Ghidra/Processors/U/Module.manifest",
      "DATA SEARCH IGNORE DIR: kept\nMODULE FILE LICENSE: lib/only.jar\n",
    );
    await write(root, "Ghidra/Processors/U/data/kept/u.ldefs", ldefs("U"));
    expect(await catalogNames(root)).toEqual(["bom", "U"]);
  });

  it.skipIf(process.platform === "win32")(
    "follows symbolic links to module and data folders",
    async () => {
      const root = await createTestTempDirectory("rea-ghidra-catalog-links-");
      const outside = await createTestTempDirectory(
        "rea-ghidra-catalog-linked-",
      );
      await write(outside, "Linked/Module.manifest", "");
      await write(outside, "Linked/data/l.ldefs", ldefs("LinkedModule"));
      await write(outside, "languages/f.ldefs", ldefs("LinkedFolder"));
      await mkdir(join(root, "Ghidra/Processors/A/data"), { recursive: true });
      await write(root, "Ghidra/Processors/A/Module.manifest", "");
      await symlink(
        join(outside, "languages"),
        join(root, "Ghidra/Processors/A/data/languages"),
      );
      await symlink(
        join(outside, "Linked"),
        join(root, "Ghidra/Processors/Linked"),
      );
      expect(await catalogNames(root)).toEqual([
        "LinkedFolder",
        "LinkedModule",
      ]);
    },
  );
});

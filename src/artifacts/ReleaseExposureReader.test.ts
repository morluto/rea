import { WEB_SOURCE_MAP_LIMITS } from "../domain/sourceMapLimits.js";
import { sourceMapFixture } from "../../scripts/fixtures/releaseExposure.mjs";
import { writeMinimalElfHeader } from "../../tests/fixtures/nativeHeaders.js";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { deflateRawSync, deflateSync } from "node:zlib";
import type { Dirent } from "node:fs";
import { mkdir, readdir, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { pe } from "../domain/binaryTarget.fixture.js";
import { buildSquashfsImage } from "../domain/firmware/squashfsImage.fixture.js";
import { nodeSeaElf } from "./nodeSea/NodeSea.fixture.js";
import * as nodeSeaLocation from "./nodeSea/NodeSeaLocation.js";
import * as bunLayout from "./bun/BunModuleGraphLayout.js";
import { artifactReaderLimitFailure } from "../resources/index.js";
import {
  bunModuleGraphPayload,
  bunPrefixedPayload,
  elfBunSection,
} from "./bun/BunStandalone.fixture.js";
import { dotnetBundleFixture } from "./dotnet/DotnetBundle.fixture.js";
import {
  cArchiveExecutable,
  type CArchiveFixtureMember,
  storedPyzMember,
  PYTHON_39_MAGIC,
} from "./pyinstaller/CArchive.fixture.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { asarHeaderBytes } from "../../tests/fixtures/asarHeader.js";
import { binaryPlistFromObjects } from "../../tests/fixtures/binaryPlistObjectTable.js";
import { javaClassFile } from "../../tests/fixtures/javaClassFile.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { universalMacho } from "../../tests/fixtures/universalMacho.js";
import {
  controlledCleanup,
  phaseGate,
} from "../../tests/support/lifecycleHarness.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
  malformedArtifact,
} from "../resources/ArtifactReader.js";
import {
  assembleReleaseExposureReport,
  MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
  MAX_RELEASE_EXPOSURE_INVENTORY_ENTRIES,
  MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
  MAX_RELEASE_EXPOSURE_NATIVE_IMAGES,
  MAX_RELEASE_EXPOSURE_PACKAGED_PE_BYTES,
  MAX_RELEASE_EXPOSURE_MAP_TARGET_BYTES,
  MAX_RELEASE_EXPOSURE_SCRIPT_TARGET_BYTES,
  MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES,
  MAX_RELEASE_EXPOSURE_SOURCE_MAPS,
  MAX_RELEASE_EXPOSURE_TEXT_BYTES,
  MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES,
  PACKAGED_NATIVE_IMAGES,
  type ReleaseExposureScan,
} from "../domain/releaseExposure.js";
import { HTML_INLINE_SCRIPT_LOCATION_LIMIT } from "../domain/javascript/htmlArtifactReferences.js";
import { ReleaseExposureReader } from "./ReleaseExposureReader.js";
import { RegularFileChangedError } from "../filesystem/RegularFile.js";
import { AsarArtifactReader } from "./AsarArtifactReader.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { withArtifactInventoryMembersInScope } from "./inventory/ArtifactInventory.js";
import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";

const python310Archive = (
  carrier: "elf" | "pe",
  members: readonly CArchiveFixtureMember[],
) =>
  cArchiveExecutable({ carrier, layout: "2.1", pythonVersion: 310, members });

const stableRead = vi.hoisted(() => ({
  impl: undefined as
    | undefined
    | ((
        ...args: Parameters<
          typeof import("../resources/readStableArtifact.js").readStableArtifact
        >
      ) => ReturnType<
        typeof import("../resources/readStableArtifact.js").readStableArtifact
      >),
}));

vi.mock("../resources/readStableArtifact.js", async () => {
  const actual = await vi.importActual<
    typeof import("../resources/readStableArtifact.js")
  >("../resources/readStableArtifact.js");
  stableRead.impl = actual.readStableArtifact;
  return {
    ...actual,
    readStableArtifact: (
      ...args: Parameters<typeof actual.readStableArtifact>
    ) => (stableRead.impl ?? actual.readStableArtifact)(...args),
  };
});

const inventoryRead = vi.hoisted(() => ({
  impl: undefined as
    | undefined
    | ((
        ...args: Parameters<
          typeof import("./inventory/ArtifactInventory.js").inventoryArtifactInScope
        >
      ) => ReturnType<
        typeof import("./inventory/ArtifactInventory.js").inventoryArtifactInScope
      >),
}));

const inventoryMemberWrap = vi.hoisted(() => ({
  wrap: undefined as
    | undefined
    | ((
        members: import("./inventory/types.js").ArtifactInventoryMemberAccess,
      ) => import("./inventory/types.js").ArtifactInventoryMemberAccess),
  transformInventory: undefined as
    | undefined
    | ((
        inventory: import("../domain/artifactGraph.js").ArtifactInventoryResult,
      ) => import("../domain/artifactGraph.js").ArtifactInventoryResult),
}));

vi.mock("./inventory/ArtifactInventory.js", async () => {
  const actual = await vi.importActual<
    typeof import("./inventory/ArtifactInventory.js")
  >("./inventory/ArtifactInventory.js");
  return {
    ...actual,
    inventoryArtifactInScope: (
      ...args: Parameters<typeof actual.inventoryArtifactInScope>
    ) => (inventoryRead.impl ?? actual.inventoryArtifactInScope)(...args),
    withArtifactInventoryMembersInScope: async <T>(
      ...args: Parameters<typeof actual.withArtifactInventoryMembersInScope<T>>
    ): Promise<T> => {
      const [inputPath, options, consume] = args;
      if (inventoryRead.impl !== undefined) {
        const inventory = await inventoryRead.impl(inputPath, options);
        return consume(inventory, {
          entryForOccurrence: () => undefined,
          releaseResources: () => Promise.resolve([]),
        });
      }
      return actual.withArtifactInventoryMembersInScope(
        inputPath,
        options,
        (inventory, members) =>
          consume(
            inventoryMemberWrap.transformInventory === undefined
              ? inventory
              : inventoryMemberWrap.transformInventory(inventory),
            inventoryMemberWrap.wrap === undefined
              ? members
              : inventoryMemberWrap.wrap(members),
          ),
      );
    },
  };
});

const createdReaders = vi.hoisted(() => ({
  wrap: undefined as
    | undefined
    | ((reader: ArtifactReader, path: string) => ArtifactReader),
}));

vi.mock("./createArtifactReader.js", async () => {
  const actual = await vi.importActual<
    typeof import("./createArtifactReader.js")
  >("./createArtifactReader.js");
  return {
    ...actual,
    createArtifactReader: (
      ...args: Parameters<typeof actual.createArtifactReader>
    ) => {
      const reader = actual.createArtifactReader(...args);
      if (reader === undefined || createdReaders.wrap === undefined)
        return reader;
      return createdReaders.wrap(reader, args[0]);
    },
  };
});

const regularFiles = vi.hoisted(() => ({
  failClose: undefined as undefined | ((path: string) => boolean),
  failUntil: 1,
  closes: 0,
}));

vi.mock("../filesystem/RegularFile.js", async () => {
  const actual = await vi.importActual<
    typeof import("../filesystem/RegularFile.js")
  >("../filesystem/RegularFile.js");
  return {
    ...actual,
    openRegularFile: async (
      ...args: Parameters<typeof actual.openRegularFile>
    ) => {
      const opened = await actual.openRegularFile(...args);
      const close = opened.handle.close.bind(opened.handle);
      opened.handle.close = async () => {
        if (regularFiles.failClose?.(args[0]) === true) {
          regularFiles.closes += 1;
          if (regularFiles.closes <= regularFiles.failUntil)
            throw new Error(`close failed: ${args[0]}`);
        }
        await close();
      };
      return opened;
    },
  };
});

const directoryReads = vi.hoisted(() => ({
  count: 0,
  afterRead: undefined as (() => void) | undefined,
  failClose: false,
  failedHandle: undefined as undefined | object,
  closeHandles: [] as object[],
}));

vi.mock("node:fs/promises", async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const directory = await actual.opendir(...args);
      const read = directory.read.bind(
        directory,
      ) as () => Promise<Dirent | null>;
      const close = directory.close.bind(directory);
      Object.assign(directory, {
        close: async () => {
          directoryReads.closeHandles.push(directory);
          if (directoryReads.failClose) {
            directoryReads.failedHandle = directory;
            await close();
            throw new Error("sibling directory close failed");
          }
          await close();
        },
        read: async () => {
          directoryReads.count += 1;
          const entry = await read();
          directoryReads.afterRead?.();
          return entry;
        },
      });
      return directory;
    },
  };
});

const PLANTED_SOURCE = "release-exposure-planted-secret-7c2e9a";
const PLANTED_KEY = "AKIAPLANT9EXPOSUREXX";
const ignoreText = (): void => undefined;
const INLINE_MAP_PREFIX = "# sourceMappingURL=data:application/json;base64,";

it.each([80, 200])(
  "keeps a PE header truncated at %s bytes unclassified with PDB coverage unresolved",
  async (length) => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-truncated-header-",
    );
    const path = join(root, "app.exe");
    const bytes = pe(0x8664, 64, 0x0002, false, { pdbPath: "app.pdb" });
    await writeFile(path, bytes.subarray(0, length));
    for (const input of [root, path]) {
      const scanned = await inspect(input);
      expect(scanned.native_images).toEqual([]);
      expect(scanned.pdb).toMatchObject({
        examined: 0,
        failed: 1,
        paths: [],
      });
      expect(scanned.limitations).toContain(
        `Could not decode the PE header in ${path} to inspect debug records.`,
      );
    }
  },
);

describe("ReleaseExposureReader inline base64 map URLs", () => {
  const encoded = embeddedSourceMap().toString("base64").replace(/=+$/u, "");

  it.each([
    { separator: "%0A", suffix: "", exposed: true },
    { separator: "", suffix: "#", exposed: true },
    { separator: "", suffix: "#ignored,fragment", exposed: true },
    { separator: "!", suffix: "", exposed: false },
    { separator: "%21", suffix: "", exposed: false },
    { separator: "%23", suffix: "#ignored", exposed: false },
    { separator: "", suffix: "?body#ignored", exposed: false },
  ])(
    "treats separator '$separator' and suffix '$suffix' as exposed=$exposed",
    async ({ separator, suffix, exposed }) => {
      const root = await createTestTempDirectory("rea-release-inline-map-url-");
      const path = join(root, "app.js");
      await writeFile(
        path,
        `//${INLINE_MAP_PREFIX}${encoded.slice(0, 4)}${separator}${encoded.slice(4)}${suffix}\n`,
      );
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({
        embedded: exposed ? 1 : 0,
        unparsed: exposed ? 0 : 1,
      });
      expect(sourceMapSourcesStatus(scanned)).toBe(
        exposed ? "exposed" : "unknown",
      );
    },
  );
});

describe("ReleaseExposureReader review regressions", () => {
  it("keeps inline CSS source-map coverage unknown in files and packages", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-css-");
    const source = `body { color: red; }\n/*# sourceMappingURL=data:application/json;base64,${embeddedSourceMap().toString("base64")} */`;
    const path = join(root, "app.css");
    await writeFile(path, source);
    for (const target of [path, root]) {
      expect((await inspect(target)).source_maps).toMatchObject({
        embedded: 0,
        skipped: 1,
      });
    }
    const archive = join(root, "app.asar");
    await writeFile(
      archive,
      asarArchive([{ name: "app.css", bytes: Buffer.from(source) }]),
    );
    expect((await inspect(archive)).source_maps.skipped).toBe(1);
    await writeFile(
      path,
      Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
    );
    expect((await inspect(path)).source_maps.skipped).toBe(1);
  });

  it.each(["data", "DATA"])(
    "inspects embedded sources in inline JavaScript maps with a %s: scheme",
    async (scheme) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-inline-",
      );
      const source = `const value = 1;\n//# sourceMappingURL=${scheme}:application/json;base64,${embeddedSourceMap().toString("base64")}`;
      await writeFile(join(root, "app.js"), source);
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
      expect(scanned.source_maps.embedded_paths).toEqual([
        join(root, "app.js"),
      ]);
      await writeFile(
        join(root, "app.asar"),
        asarArchive([{ name: "app.js", bytes: Buffer.from(source) }]),
      );
      const packaged = await inspect(join(root, "app.asar"));
      expect(packaged.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    },
  );

  it.each([520, 550])(
    "preserves CodeView data truncated at %s bytes as unresolved",
    async (length) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-truncated-",
      );
      const bytes = pe(0x8664, 64, 0x0002, false, {
        pdbPath: "C:\\build\\app.pdb",
      });
      await writeFile(join(root, "app.exe"), bytes.subarray(0, length));
      const scanned = await inspect(root);
      expect(scanned.native_images).toMatchObject([
        { path: join(root, "app.exe"), format: "pe" },
      ]);
      expect(scanned.pdb).toMatchObject({ examined: 1, failed: 1, paths: [] });
    },
  );

  it("distinguishes an absent CodeView directory from an out-of-bounds record", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-codeview-",
    );
    const path = join(root, "app.exe");
    await writeFile(path, pe(0x8664));
    expect((await inspect(path)).pdb).toMatchObject({
      examined: 1,
      failed: 0,
      paths: [],
    });
    const bytes = pe(0x8664, 64, 0x0002, false, { pdbPath: "app.pdb" });
    bytes.writeUInt32LE(bytes.length + 100, 512 + 24);
    await writeFile(path, bytes);
    expect((await inspect(path)).pdb).toMatchObject({
      examined: 1,
      failed: 1,
      paths: [],
    });
  });

  it.each(["base64", "percent"])(
    "inspects inline maps without sources using %s encoding",
    async (encoding) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-plain-inline-",
      );
      const map = JSON.stringify({
        version: 3,
        sources: ["app.js"],
        names: [],
        mappings: "",
      });
      const url =
        encoding === "base64"
          ? `data:application/json;base64,${Buffer.from(map).toString("base64")}`
          : `data:application/json,${encodeURIComponent(map)}`;
      const path = join(root, "app.js");
      await writeFile(path, `/*# sourceMappingURL=${url} */`);
      expect((await inspect(path)).source_maps).toMatchObject({
        without_sources: 1,
        embedded: 0,
      });
      await writeFile(
        path,
        `const documentation = ${JSON.stringify(`//# sourceMappingURL=${url}`)};`,
      );
      expect((await inspect(path)).source_maps).toMatchObject({
        without_sources: 0,
        embedded: 0,
      });
    },
  );

  it.each(["n%2;", "100%", "n%zz", "%%41"])(
    "keeps a raw percent sign in a percent-encoded inline map body: %s",
    async (content) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-raw-percent-",
      );
      const map = JSON.stringify({
        version: 3,
        sources: ["app.js"],
        sourcesContent: [content],
        names: [],
        mappings: "AAAA",
      });
      const path = join(root, "app.js");
      await writeFile(
        path,
        `const value = 1;\n//# sourceMappingURL=data:application/json,${map}\n`,
      );
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({
        embedded: 1,
        unparsed: 0,
        skipped: 0,
      });
      expect(scanned.source_maps.embedded_paths).toEqual([path]);
    },
  );

  it("preserves unknown coverage for malformed inline maps and skipped JavaScript", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-inline-unknown-",
    );
    const path = join(root, "app.js");
    await writeFile(
      path,
      "//# sourceMappingURL=data:application/json;base64,bm90IGpzb24=",
    );
    expect((await inspect(path)).source_maps.unparsed).toBe(1);
    await writeFile(
      path,
      Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
    );
    expect((await inspect(path)).source_maps.skipped).toBe(1);
  });
});

describe("ReleaseExposureReader", () => {
  it("counts embedded sources and markers without retaining their bytes", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-read-");
    const source = `export const token = "${PLANTED_SOURCE}";\n`;
    await writeFile(
      join(root, "app.js.map"),
      JSON.stringify({
        version: 3,
        file: "app.js",
        sources: ["app.js"],
        names: [],
        mappings: "",
        sourcesContent: [source],
      }),
    );
    await writeFile(join(root, "app.js"), "export const token = 1;\n");
    await writeFile(join(root, "app.pdb"), "pdb");
    await writeFile(
      join(root, "notes.txt"),
      `-----BEGIN PRIVATE KEY-----\n${PLANTED_KEY}\n-----END PRIVATE KEY-----\n`,
    );
    const reader = new ReleaseExposureReader();
    try {
      const visited = new Map<string, string>();
      const result = await reader.inspect(
        { path: root },
        undefined,
        (text, location) => visited.set(location, text),
      );
      if (!result.ok) throw result.error;
      expect(result.value.source_maps.embedded).toBe(1);
      expect(
        result.value.debug_companions.paths.some((path) =>
          path.endsWith(".pdb"),
        ),
      ).toBe(true);
      expect(visited.get(join(root, "notes.txt"))).toContain(PLANTED_KEY);
      const serialized = JSON.stringify(result.value);
      expect(serialized).not.toContain(PLANTED_SOURCE);
      expect(serialized).not.toContain(PLANTED_KEY);
      expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    } finally {
      await reader.close();
    }
  });

  it("reads a source map inside an ASAR, including one stored under a directory", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-asar-");
    const archive = sourceMapArchive();
    await writeFile(join(root, "app.asar"), archive);
    const selected = await inspect(join(root, "app.asar"));
    expect(selected.source_maps.embedded).toBe(1);
    expect(selected.extractable.formats).toContain("asar");
    expect(selected.extractable.readable_members).toBeGreaterThan(0);
    expect(selected.textLocations).toContain("dist/notes.txt");
    expect(JSON.stringify(selected)).not.toContain(PLANTED_SOURCE);
    expect(JSON.stringify(selected)).not.toContain(PLANTED_KEY);

    const bundled = await createTestTempDirectory("rea-release-exposure-app-");
    await mkdir(join(bundled, "resources"), { recursive: true });
    await writeFile(join(bundled, "resources", "app.asar"), archive);
    const directory = await inspect(bundled);
    expect(directory.source_maps.embedded).toBe(1);
    expect(directory.extractable.formats).toContain("asar");
    expect(directory.extractable.readable_members).toBeGreaterThan(0);
    expect(directory.textLocations).toContain(
      "resources/app.asar/dist/notes.txt",
    );
    expect(JSON.stringify(directory)).not.toContain(PLANTED_SOURCE);
    expect(JSON.stringify(directory)).not.toContain(PLANTED_KEY);
  });

  it("keeps exact native digests for sampling and attributes the PE debug record", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-native-");
    const makeElf = (index: number) => {
      const bytes = Buffer.alloc(
        index === 0 ? MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1 : 64,
        index,
      );
      writeMinimalElfHeader(bytes);
      return { name: `native-${String(index)}.so`, format: "elf", bytes };
    };
    const pdbPath = "C:\\build\\app.pdb";
    const images = [
      {
        name: "app.exe",
        format: "pe",
        bytes: Buffer.concat([
          pe(0x8664, 64, 0x0002, false, { pdbPath }),
          Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1),
        ]),
      },
      ...Array.from(
        { length: MAX_RELEASE_EXPOSURE_NATIVE_IMAGES },
        (_, index) => makeElf(index),
      ),
    ];
    const expected = [];
    for (const { name, format, bytes } of images) {
      const path = join(root, name);
      await writeFile(path, bytes);
      expected.push({
        path,
        format,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    const scanned = await inspect(root);
    expect(scanned.native_images).toEqual(expected);
    expect(scanned.text_members).toEqual({ scanned: 0, skipped: 0 });
    expect(
      scanned.omitted.some(({ subject }) => subject === "native images"),
    ).toBe(false);
    expect(scanned.pdb).toMatchObject({
      examined: 1,
      failed: 0,
      paths: [pdbPath],
      image_paths: [join(root, "app.exe")],
    });
    const selected = join(root, "native-0.so");
    expect((await inspect(selected)).native_images).toEqual([
      expected.find(({ path }) => path === selected),
    ]);
  });
});

describe("ReleaseExposureReader member reads", () => {
  it("reads an uncompressed member from a package larger than 8 MiB", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-bundle-");
    const bundle = dotnetBundleFixture([
      { path: "app.js", bytes: Buffer.from("console.log(1)\n") },
    ]);
    await writeFile(
      join(root, "app.dll"),
      Buffer.concat([bundle.bytes, Buffer.alloc(8 * 1024 * 1024)]),
    );
    const scanned = await inspect(root);
    expect(scanned.extractable.formats).toContain("dotnet-bundle");
    expect(scanned.extractable.readable_members).toBeGreaterThan(0);
  });

  it("inflates a compressed source map instead of scanning compressed bytes", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-deflate-");
    const map = embeddedSourceMap();
    const bundle = dotnetBundleFixture([
      { path: "app.js.map", bytes: map, compressed: true },
    ]);
    await writeFile(join(root, "app.dll"), bundle.bytes);
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(1);
    expect(JSON.stringify(scanned)).not.toContain(PLANTED_SOURCE);
  });

  it("leaves a corrupt JavaScript source map unparsed", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-broken-");
    await writeFile(join(root, "broken.js.map"), "{not json");
    const scanned = await inspect(root);
    expect(scanned.source_maps.unparsed).toBe(1);
    expect(scanned.source_maps.embedded).toBe(0);
    expect(scanned.source_maps.without_sources).toBe(0);
    expect(
      scanned.debug_companions.paths.some((path) =>
        path.endsWith("broken.js.map"),
      ),
    ).toBe(false);
  });

  it("counts an unreadable map or text member as skipped", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-unreadable-",
    );
    await writeFile(join(root, "broken.js.map"), "{}\n");
    await writeFile(join(root, "notes.txt"), "hello\n");
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      const path = String(args[0]);
      if (path.endsWith("broken.js.map") || path.endsWith("notes.txt"))
        throw new Error("unreadable member");
      if (real === undefined) throw new Error("missing stable read");
      return real(...args);
    };
    try {
      const scanned = await inspect(root);
      expect(scanned.source_maps.skipped).toBeGreaterThan(0);
      expect(scanned.text_members.skipped).toBeGreaterThan(0);
      expect(scanned.omitted.map((item) => item.subject)).toEqual(
        expect.arrayContaining(["source maps", "text members"]),
      );
    } finally {
      stableRead.impl = real;
    }
  });

  it("keeps a linker map out of the JavaScript source-map counts", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-link-");
    await writeFile(
      join(root, "foo.map"),
      "Archive member included to satisfy linker\n",
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.unparsed).toBe(0);
    expect(
      scanned.debug_companions.paths.some((path) => path.endsWith("foo.map")),
    ).toBe(true);
  });

  it.each(["external section", "decoder limit"])(
    "keeps a generic map with an unsupported %s unresolved",
    async (scenario) => {
      const root = await createTestTempDirectory("rea-release-exposure-map-");
      let map: unknown = { version: 3, sources: [], mappings: "" };
      if (scenario === "external section")
        map = {
          version: 3,
          sections: [{ offset: { line: 0, column: 0 }, url: "external.map" }],
        };
      else
        for (let depth = 0; depth < 66; depth += 1)
          map = {
            version: 3,
            sections: [{ offset: { line: 0, column: 0 }, map }],
          };
      await writeFile(join(root, "bundle.map"), JSON.stringify(map));
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({
        unparsed: 1,
        embedded: 0,
        without_sources: 0,
      });
      expect(scanned.debug_companions.paths).toEqual([]);
    },
  );

  it("does not treat a Java class file as a universal Mach-O", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-class-");
    await writeFile(join(root, "Main.class"), javaClassFile());
    const scanned = await inspect(root);
    expect(scanned).toMatchObject({
      coverage: "complete",
      native_images: [],
      limitations: [],
      omitted: [],
    });
  });

  it("refuses a directory member whose bytes change after inventory", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-stable-");
    await writeFile(join(root, "notes.txt"), "plain text\n");
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      if (real === undefined) throw new Error("missing stable read");
      const snapshot = await real(...args);
      if (args[0].endsWith("notes.txt"))
        return { bytes: snapshot.bytes, sha256: "ff".repeat(32) };
      return snapshot;
    };
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: root },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
    } finally {
      stableRead.impl = real;
      await reader.close();
    }
  });
});

it("keeps observed embedded sources when generated coordinates exceed their budget", async () => {
  const root = await createTestTempDirectory("rea-release-exposure-offset-");
  const map = {
    version: 3,
    sections: [
      {
        offset: { line: WEB_SOURCE_MAP_LIMITS.decodedRows - 1, column: 0 },
        map: {
          version: 3,
          sources: ["src/app.ts"],
          sourcesContent: ["export {};"],
          mappings: ";",
        },
      },
    ],
  };
  await writeFile(join(root, "app.js.map"), JSON.stringify(map));
  const scanned = await inspect(root);
  expect(scanned.source_maps).toMatchObject({
    embedded: 1,
    unparsed: 1,
    without_sources: 0,
    embedded_paths: [join(root, "app.js.map")],
  });
  expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
});

describe("ReleaseExposureReader limits", () => {
  it("counts sourcesContent nested past the old depth-8 walker", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-depth-");
    let map: unknown = {
      version: 3,
      file: "leaf.js",
      sources: ["leaf.js"],
      names: [],
      mappings: "",
      sourcesContent: ["const leaf = 1;\n"],
    };
    for (let depth = 0; depth < 9; depth += 1)
      map = {
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, map }],
      };
    await writeFile(join(root, "deep.js.map"), JSON.stringify(map));
    await writeFile(
      join(root, "trailing.js.map"),
      JSON.stringify({
        version: 3,
        file: "a.js",
        sources: ["a.js"],
        names: [],
        mappings: "",
        sourcesContent: [null, "ignored because it is past sources"],
      }),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(1);
    expect(scanned.source_maps.without_sources).toBe(1);
  });

  it("caps reported limitations when many members cannot be read", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-cap-");
    for (let index = 0; index < 12; index += 1)
      await writeFile(join(root, `note-${String(index)}.txt`), "text\n");
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      if (String(args[0]).endsWith(".txt"))
        throw new Error("unreadable member");
      if (real === undefined) throw new Error("missing stable read");
      return real(...args);
    };
    try {
      const scanned = await inspect(root);
      expect(scanned.limitations).toHaveLength(8);
      expect(scanned.omitted).toContainEqual(
        expect.objectContaining({ subject: "limitations", count: 4 }),
      );
    } finally {
      stableRead.impl = real;
    }
  });

  it("refuses a file whose inventory reports the bytes changed", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-integrity-",
    );
    const target = join(root, "app.bin");
    await writeFile(target, "stable\n");
    inventoryRead.impl = () => {
      throw new ArtifactReaderFailure(
        "integrity",
        `Artifact changed during inventory: ${target}`,
        { integrityCheck: "container-identity" },
      );
    };
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: target },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
    } finally {
      inventoryRead.impl = undefined;
      await reader.close();
    }
  });

  it(
    "counts members past the package entry cap and marks coverage unknown",
    { tags: ["long-running"] },
    async () => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-entries-",
      );
      const files = [
        ...Array.from({ length: 4096 }, (_, index) => ({
          path: `f${String(index)}.bin`,
          bytes: Buffer.from("x"),
        })),
        { path: "hidden.js.map", bytes: Buffer.from("{not json") },
        { path: "secret.txt", bytes: Buffer.from("hello\n") },
      ];
      await writeFile(join(root, "app.dll"), dotnetBundleFixture(files).bytes);
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.source_maps.skipped).toBeGreaterThan(0);
      expect(scanned.text_members.skipped).toBeGreaterThan(0);
      expect(scanned.omitted.map((item) => item.subject)).toEqual(
        expect.arrayContaining(["source maps", "text members"]),
      );
    },
  );
});

describe("ReleaseExposureReader unpacked ASAR members", () => {
  it("rejects an unpacked ASAR companion replaced after inventory", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-unpacked-",
    );
    const archive = join(root, "app.asar");
    const companion = join(`${archive}.unpacked`, "dist", "notes.txt");
    const notes = Buffer.from(
      `-----BEGIN PRIVATE KEY-----\n${PLANTED_KEY}\n-----END PRIVATE KEY-----\n`,
    );
    await writeFile(
      archive,
      asarHeaderBytes(
        JSON.stringify({
          files: {
            dist: {
              files: { "notes.txt": { size: notes.length, unpacked: true } },
            },
          },
        }),
      ),
    );
    await mkdir(dirname(companion), { recursive: true });
    await writeFile(companion, notes);
    expect((await inspect(archive)).textLocations).toContain("dist/notes.txt");

    const actual = await vi.importActual<
      typeof import("./inventory/ArtifactInventory.js")
    >("./inventory/ArtifactInventory.js");
    inventoryRead.impl = async (...args) => {
      const inventory = await actual.inventoryArtifactInScope(...args);
      await writeFile(companion, Buffer.alloc(notes.length, 0x61));
      return inventory;
    };
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: archive },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "artifact_changed",
        details: { integrity_check: "member-identity" },
      });
      expect(result.error.message).toContain("dist/notes.txt");
    } finally {
      inventoryRead.impl = undefined;
      await reader.close();
    }
  });
  it("does not read an oversized unpacked ASAR companion past its allowance", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-unpacked-large-",
    );
    const archive = join(root, "app.asar");
    const size = 8 * 1024 * 1024;
    const companion = join(`${archive}.unpacked`, "native", "module.bin");
    await writeFile(
      archive,
      asarHeaderBytes(
        JSON.stringify({
          files: {
            native: {
              files: { "module.bin": { size, unpacked: true } },
            },
          },
        }),
      ),
    );
    await mkdir(dirname(companion), { recursive: true });
    await writeFile(companion, Buffer.alloc(size));

    const actual = await vi.importActual<
      typeof import("./inventory/ArtifactInventory.js")
    >("./inventory/ArtifactInventory.js");
    let scanning = false;
    inventoryRead.impl = async (...args) => {
      const inventory = await actual.inventoryArtifactInScope(...args);
      scanning = true;
      return inventory;
    };
    const pulled: number[] = [];
    const open = AsarArtifactReader.prototype.open;
    const spy = vi
      .spyOn(AsarArtifactReader.prototype, "open")
      .mockImplementation(async function (this: AsarArtifactReader, ...args) {
        const stream = await open.apply(this, args);
        if (!scanning) return stream;
        const index = pulled.push(0) - 1;
        const counted = Readable.from(
          (async function* () {
            for await (const chunk of stream) {
              pulled[index] = (pulled[index] ?? 0) + (chunk as Buffer).length;
              yield chunk as Buffer;
            }
          })(),
          { objectMode: false },
        );
        counted.once("close", () => stream.destroy());
        return counted;
      });
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: archive },
        undefined,
        ignoreText,
      );
      if (!result.ok) throw result.error;
      expect(pulled.length).toBeGreaterThan(0);
      for (const bytes of pulled) expect(bytes).toBeLessThan(1024 * 1024);
    } finally {
      inventoryRead.impl = undefined;
      spy.mockRestore();
      await reader.close();
    }
  });
});

it("does not treat a decoding replacement as observed embedded source", async () => {
  const root = await createTestTempDirectory("rea-release-lossy-map-");
  await writeFile(
    join(root, "app.js.map"),
    Buffer.concat([
      Buffer.from('{"version":3,"sources":["a.js"],"sourcesContent":["'),
      Buffer.from([0xff]),
      Buffer.from('"],"mappings":""}'),
    ]),
  );
  const scanned = await inspect(root);
  expect(scanned.source_maps).toMatchObject({
    embedded: 0,
    without_sources: 0,
    unparsed: 1,
  });
  expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
});

describe("ReleaseExposureReader package carrier identity", () => {
  it.each([
    {
      case: "replacement on first verification",
      replaced: true,
      interrupted: false,
    },
    {
      case: "replacement on verification retry",
      replaced: true,
      interrupted: true,
    },
    {
      case: "original archive on verification retry",
      replaced: false,
      interrupted: true,
    },
  ])(
    "checks the $case and releases its reader",
    async ({ replaced, interrupted }) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-replaced-",
      );
      const archive = join(root, "app.asar");
      const packageWithText = (prefix: string) =>
        asarArchive([
          { name: "a.txt", bytes: Buffer.from(prefix + " first member") },
          { name: "b.txt", bytes: Buffer.from(prefix + " second member") },
        ]);
      await writeFile(archive, packageWithText("original"));
      const reader = new ReleaseExposureReader();
      const observed: string[] = [];
      let released = false;
      try {
        const result = await withPostInventoryFallbackArchive(
          archive,
          (source) => {
            const prepare = source.prepareContainer?.bind(source);
            if (prepare === undefined)
              throw new Error("Expected digest binding");
            let initialPreparation = true;
            source.prepareContainer = async (...args) => {
              if (initialPreparation) {
                initialPreparation = false;
                if (replaced)
                  await writeFile(archive, packageWithText("replacement"));
                if (interrupted)
                  throw Object.assign(
                    new Error("temporary digest read failure"),
                    { code: "EIO" },
                  );
              }
              await prepare(...args);
            };
            const close = source.close.bind(source);
            source.close = async () => {
              await close();
              released = true;
            };
            return source;
          },
          () =>
            reader.inspect({ path: root }, undefined, (text) => {
              observed.push(text);
            }),
        );
        if (replaced) {
          if (result.ok)
            throw new Error(
              "Expected changed artifact. Examined: " +
                JSON.stringify(observed),
            );
          expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
          expect(observed).toEqual([]);
        } else {
          if (!result.ok) throw result.error;
          expect(observed).toEqual(["original second member"]);
          expect(result.value.coverage).toBe("unknown");
        }
        expect(released).toBe(true);
      } finally {
        await reader.close();
      }
    },
  );
});

it("names the path to correct for a missing artifact", async () => {
  const root = await createTestTempDirectory("rea-release-exposure-missing-");
  const reader = new ReleaseExposureReader();
  try {
    const result = await reader.inspect(
      { path: join(root, "missing.asar") },
      undefined,
      ignoreText,
    );
    if (result.ok) throw new Error("Expected a missing artifact refusal.");
    const projected = projectAnalysisError(result.error);
    expect(projected.recovery).toBeUndefined();
    expect(projected.remediation.action).toBe(
      "Select an existing, readable regular file as path, then retry.",
    );
  } finally {
    await reader.close();
  }
});

describe("ReleaseExposureReader package cleanup", () => {
  it.each(["completed scan", "changed artifact", "late cancellation"] as const)(
    "retains failed package cleanup after %s",
    async (scenario) => {
      const root = await createTestTempDirectory("rea-release-exposure-close-");
      const archive = join(root, "app.asar");
      await writeFile(archive, sourceMapArchive());
      const reader = new ReleaseExposureReader();
      const gate = phaseGate();
      const cleanup = controlledCleanup({ refused: true });
      const controller = new AbortController();
      const reason = { phase: "release of inventoried package" };
      const primary = new AnalysisArtifactChangedError(
        "audit_release_exposure",
        archive,
        "scan target changed",
      );
      const interrupted: ReleaseExposureScan[] = [];
      await withPostInventoryArchive(
        archive,
        (source) => {
          const close = source.close.bind(source);
          source.close = async () => {
            await gate.hold();
            await cleanup.close(close);
          };
          return source;
        },
        async () => {
          const audit = reader.inspect(
            { path: archive },
            { signal: controller.signal },
            scenario === "changed artifact"
              ? () => {
                  throw primary;
                }
              : ignoreText,
            (scan) => interrupted.push(scan),
          );
          try {
            await gate.reached(audit, "first package close");
            if (scenario !== "completed scan") controller.abort(reason);
            gate.release();
            const result = await audit;
            if (result.ok) throw new Error("Expected a failed audit.");
            expect(result.error.cleanupIncomplete).toBe(true);
            expect(result.error.cleanupResources).toEqual([archive]);
            expect(cleanup.attempts).toBe(1);
            if (scenario === "changed artifact") {
              expect(result.error.cleanupPrimary).toBe(primary);
            } else {
              expect(interrupted).toMatchObject([
                { coverage: "unknown", source_maps: { embedded: 1 } },
              ]);
              if (scenario === "late cancellation") {
                const cancellation = result.error.cleanupPrimary;
                expect(cancellation).toBeInstanceOf(AnalysisCancelledError);
                expect(cancellation?.cause).toBe(reason);
              } else {
                expect(result.error.diagnostics?.primary_error).toMatchObject({
                  details: {
                    diagnostics: { scan: { source_maps: { embedded: 1 } } },
                  },
                });
              }
            }
            await expect(reader.close()).rejects.toMatchObject({
              cleanupResources: [archive],
            });
            expect(cleanup.attempts).toBe(2);
            cleanup.allow();
            await reader.close();
            expect(cleanup.attempts).toBe(3);
            expect(result.error.cleanupIncomplete).toBe(false);
          } finally {
            gate.release();
            cleanup.allow();
            await audit;
            await reader.close();
          }
        },
      );
    },
  );

  it("keeps the cancelled sibling listing owned after its package closes on retry", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-sibling-and-package-",
    );
    const archive = join(root, "app.asar");
    const directory = `directory beside the selected file: ${root}`;
    await writeFile(archive, sourceMapArchive());
    const reader = new ReleaseExposureReader();
    const controller = new AbortController();
    const reason = { phase: "sibling directory read" };
    const packageCleanup = controlledCleanup({ refused: true });
    directoryReads.closeHandles = [];
    directoryReads.afterRead = () => controller.abort(reason);
    directoryReads.failClose = true;
    try {
      const result = await withPostInventoryArchive(
        archive,
        (source) => {
          const close = source.close.bind(source);
          source.close = () => packageCleanup.close(close);
          return source;
        },
        () =>
          reader.inspect(
            { path: archive },
            { signal: controller.signal },
            ignoreText,
          ),
      );
      if (result.ok) throw new Error("Expected retained cleanup");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toEqual(
        expect.arrayContaining([archive, directory]),
      );
      expect(packageCleanup.attempts).toBe(1);
      packageCleanup.allow();
      await expect(reader.close()).rejects.toMatchObject({
        cleanupResources: [directory],
      });
      expect(packageCleanup.attempts).toBe(2);
      expect(result.error.cleanupResources).toEqual([directory]);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupPrimary).toBeInstanceOf(
        AnalysisCancelledError,
      );
      expect(result.error.cleanupPrimary?.cause).toBe(reason);
      directoryReads.failClose = false;
      await expect(reader.close()).rejects.toMatchObject({
        cleanupResources: [directory],
      });
      expect(directoryReads.closeHandles).toEqual([
        directoryReads.failedHandle,
      ]);
      expect(packageCleanup.attempts).toBe(2);
    } finally {
      directoryReads.afterRead = undefined;
      directoryReads.failClose = false;
      directoryReads.failedHandle = undefined;
      directoryReads.closeHandles = [];
      packageCleanup.allow();
      await reader.close().catch(() => undefined);
    }
  });
});

describe("ReleaseExposureReader replaced native images", () => {
  it("rejects a native image replaced after inventory before clearing its package probe", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-replaced-image-",
    );
    const image = join(root, "app");
    const executable = python310Archive("elf", [
      {
        name: "app.js.map",
        typeCode: "x",
        compress: true,
        payload: embeddedSourceMap(),
      },
    ]);
    await writeFile(image, executable);
    const actual = await vi.importActual<
      typeof import("./inventory/ArtifactInventory.js")
    >("./inventory/ArtifactInventory.js");
    inventoryRead.impl = async (...args) => {
      const inventory = await actual.inventoryArtifactInScope(...args);
      await writeFile(image, executable.subarray(0, 64));
      return inventory;
    };
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: root },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
    } finally {
      inventoryRead.impl = undefined;
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader package allowances", () => {
  it("stops probing on-disk images after the embedded-package allowance", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-containers-",
    );
    for (let index = 0; index < 9; index += 1) {
      const bundle = dotnetBundleFixture([
        { path: "app.js", bytes: Buffer.from("console.log(1)\n") },
      ]);
      await writeFile(join(root, `app-${String(index)}.dll`), bundle.bytes);
    }
    const scanned = await inspect(root);
    expect(scanned.extractable.readable_members).toBe(8);
    expect(scanned.extractable.unreadable_members).toBeGreaterThan(0);
    expect(scanned.coverage).toBe("unknown");
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "embedded package probes", count: 1 }),
    );
  });
});

describe("ReleaseExposureReader mixed maps and sibling paths", () => {
  it.each([false, true])(
    "retains embedded sources beside an external section (external first: %s)",
    async (externalFirst) => {
      const root = await createTestTempDirectory("rea-release-mixed-map-");
      const path = join(root, "app.js.map");
      const sections = [
        { map: JSON.parse(embeddedSourceMap().toString("utf8")) as unknown },
        { url: "external.map" },
      ];
      if (externalFirst) sections.reverse();
      await writeFile(
        path,
        JSON.stringify({
          version: 3,
          sections: sections.map((section, line) => ({
            offset: { line, column: 0 },
            ...section,
          })),
        }),
      );
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({
        embedded: 1,
        embedded_paths: [path],
        without_sources: 0,
        unparsed: 1,
      });
    },
  );

  it.each([
    {
      name: "a truncated mapping segment",
      root: {},
      second: { offset: { line: 1, column: 0 }, map: malformedLeaf("AA") },
    },
    {
      name: "a schema-invalid mappings string",
      root: {},
      second: { offset: { line: 1, column: 0 }, map: malformedLeaf("!") },
    },
    {
      name: "a schema-invalid section offset",
      root: {},
      second: { offset: { line: "1" }, map: malformedLeaf("AAAA") },
    },
    {
      name: "a schema-invalid root field",
      root: { file: 5 },
      second: { offset: { line: 1, column: 0 }, map: malformedLeaf("AAAA") },
    },
  ])(
    "keeps an embedded leaf beside $name",
    async ({ root: fields, second }) => {
      const root = await createTestTempDirectory("rea-release-malformed-leaf-");
      const path = join(root, "app.js.map");
      await writeFile(
        path,
        JSON.stringify({
          version: 3,
          ...fields,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: JSON.parse(embeddedSourceMap().toString("utf8")) as unknown,
            },
            second,
          ],
        }),
      );
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({
        embedded: 1,
        embedded_paths: [path],
        unparsed: 1,
      });
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );

  it("does not expand sections past the decoder depth budget", async () => {
    const root = await createTestTempDirectory("rea-release-deep-map-");
    const path = join(root, "app.js.map");
    const leaf = JSON.parse(embeddedSourceMap().toString("utf8")) as unknown;
    let deep: unknown = leaf;
    for (let depth = 0; depth < 70; depth += 1)
      deep = {
        version: 3,
        sections: [{ offset: { line: 0, column: 0 }, map: deep }],
      };
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        sections: [
          { offset: { line: 0, column: 0 }, map: deep },
          { offset: { line: 1, column: 0 }, map: leaf },
        ],
      }),
    );
    const scanned = await inspect(path);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      embedded_paths: [path],
      unparsed: 1,
    });
    await writeFile(path, JSON.stringify(deep));
    expect((await inspect(path)).source_maps).toMatchObject({
      embedded: 0,
      unparsed: 1,
    });
  });

  it.skipIf(process.platform === "win32")(
    "preserves symlink/.. traversal for linker maps and named companions",
    async () => {
      const root = await createTestTempDirectory("rea-release-sibling-path-");
      await mkdir(join(root, "actual", "child"), { recursive: true });
      await symlink(join(root, "actual", "child"), join(root, "link"));
      await writeFile(join(root, "actual", "app"), "plain file");
      await writeFile(join(root, "actual", "app.map"), "Linker map\n");
      await writeFile(join(root, "actual", "app.pdb"), "debug companion");
      const parent = `${root}/link/..`;
      const scanned = await inspect(`${parent}/app`);
      expect(scanned.debug_companions).toEqual({
        paths: expect.arrayContaining([
          `${parent}/app.map`,
          `${parent}/app.pdb`,
        ]),
        skipped: 0,
      });
      expect(scanned.debug_companions.paths).toHaveLength(2);
    },
  );

  it.skipIf(process.platform === "win32")(
    "names a symlinked sibling companion without following it",
    async () => {
      const root = await createTestTempDirectory("rea-release-sibling-link-");
      await writeFile(join(root, "app"), "plain file");
      await writeFile(join(root, "symbols"), "debug companion");
      await symlink(join(root, "symbols"), join(root, "app.pdb"));
      await symlink(join(root, "missing"), join(root, "app.debug"));
      await symlink(join(root, "app"), join(root, "plain-link"));
      const expected = [join(root, "app.debug"), join(root, "app.pdb")];
      const selected = await inspect(join(root, "app"));
      expect([...selected.debug_companions.paths].sort()).toEqual(expected);
      expect(selected.debug_companions.skipped).toBe(0);
      const directory = await inspect(root);
      expect([...directory.debug_companions.paths].sort()).toEqual(expected);
    },
  );
});

describe("ReleaseExposureReader generic map links", () => {
  it.skipIf(process.platform === "win32")(
    "keeps debug companion coverage unresolved for a generic .map link",
    async () => {
      const root = await createTestTempDirectory("rea-release-map-link-");
      await writeFile(join(root, "payload"), "not a map\n");
      await symlink("payload", join(root, "symbols.map"));
      const scanned = await inspect(root);
      expect(scanned.debug_companions.skipped).toBe(1);
      expect(debugCompanionsStatus(scanned)).toBe("unknown");
      expect(scanned.source_maps.skipped).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps debug companion coverage unresolved for a .map link beside a selected file",
    async () => {
      const root = await createTestTempDirectory("rea-release-sibling-link-");
      await writeFile(join(root, "app"), "plain file");
      await writeFile(join(root, "payload"), "not a map\n");
      await symlink("payload", join(root, "symbols.map"));
      await symlink("payload", join(root, "app.js.map"));
      const scanned = await inspect(join(root, "app"));
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
      expect(debugCompanionsStatus(scanned)).toBe("unknown");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a declared .map link beside a selected script a source map",
    async () => {
      const root = await createTestTempDirectory("rea-release-declared-link-");
      await writeFile(
        join(root, "app.js"),
        "const value = 1;\n//# sourceMappingURL=symbols.map\n",
      );
      await writeFile(join(root, "payload"), "not a map\n");
      await symlink("payload", join(root, "symbols.map"));
      const scanned = await inspect(join(root, "app.js"));
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
      expect(scanned.source_maps.skipped).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves debug companions alone for a JavaScript map link",
    async () => {
      const root = await createTestTempDirectory("rea-release-map-link-");
      await writeFile(join(root, "payload"), "{}");
      await symlink("payload", join(root, "app.js.map"));
      const scanned = await inspect(root);
      expect(scanned.debug_companions.skipped).toBe(0);
    },
  );
});

describe("ReleaseExposureReader sibling map identity", () => {
  it("does not report a sibling .map a selected page loads as a script as a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-script-");
    await writeFile(
      join(root, "index.html"),
      '<html><script src="boot.map"></script></html>',
    );
    await writeFile(join(root, "boot.map"), "console.log('boot');\n");
    const scanned = await inspect(join(root, "index.html"));
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
    expect(debugCompanionsStatus(scanned)).not.toBe("exposed");
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
  });

  it("keeps a linker map beside a script declared by lossy HTML", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-sibling-");
    const page = join(root, "index.html");
    const linkerMap = join(root, "linker.map");
    await writeFile(
      page,
      Buffer.concat([
        Buffer.from("<!--"),
        Buffer.from([0xff]),
        Buffer.from('--><script src="boot.map"></script>'),
      ]),
    );
    await writeFile(join(root, "boot.map"), "console.log('boot');\n");
    await writeFile(
      linkerMap,
      "Linker script and memory map\n\n.text 0x0000000000401000 0x10 main.o\n",
    );

    const scanned = await inspect(page);
    expect(scanned.debug_companions.paths).toEqual([linkerMap]);
    expect(debugCompanionsStatus(scanned)).toBe("exposed");
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("does not report a native image beside a selected file as a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-native-");
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    await writeFile(join(root, "release.map"), elf);
    await writeFile(join(root, "app"), "plain file");
    const scanned = await inspect(join(root, "app"));
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
    expect(debugCompanionsStatus(scanned)).not.toBe("exposed");
  });

  it("keeps a large PE beside a selected file with a late header unknown", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-pe-");
    const image = Buffer.alloc(2 * 1024 * 1024);
    image.write("MZ", 0, "latin1");
    image.writeUInt32LE(8192, 60);
    image.write("PE\0\0", 8192, "latin1");
    await writeFile(join(root, "payload.map"), image);
    await writeFile(join(root, "app"), "plain file");
    const scanned = await inspect(join(root, "app"));
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
    expect(debugCompanionsStatus(scanned)).not.toBe("exposed");
  });

  it("does not report a Node script beside a selected file as a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-shebang-");
    await writeFile(
      join(root, "runner.map"),
      "#!/usr/bin/env node\nrequire('./main');\n",
    );
    await writeFile(join(root, "app"), "plain file");
    const scanned = await inspect(join(root, "app"));
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
    expect(debugCompanionsStatus(scanned)).not.toBe("exposed");
  });
});

describe("ReleaseExposureReader acquisition and sibling review regressions", () => {
  it.each(["external section", "decoder limit", "malformed JSON"])(
    "keeps a sibling map with an unsupported %s unresolved",
    async (scenario) => {
      const root = await createTestTempDirectory("rea-release-sibling-map-");
      let map: unknown = { version: 3, sources: [], mappings: "" };
      if (scenario === "external section")
        map = {
          version: 3,
          sections: [{ offset: { line: 0, column: 0 }, url: "external.map" }],
        };
      else if (scenario === "decoder limit")
        for (let depth = 0; depth < 66; depth += 1)
          map = {
            version: 3,
            sections: [{ offset: { line: 0, column: 0 }, map }],
          };
      await writeFile(
        join(root, "bundle.map"),
        scenario === "malformed JSON" ? "{broken" : JSON.stringify(map),
      );
      await writeFile(join(root, "app"), "plain file");
      const scanned = await inspect(join(root, "app"));
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
      expect(scanned.source_maps).toMatchObject({
        embedded: 0,
        without_sources: 0,
        unparsed: 0,
        skipped: 0,
        samples: [],
      });
    },
  );
  it("bounds package inventory acquisition before hashing members past the entry cap", async () => {
    const entryCap = 3;
    const root = await createTestTempDirectory(
      "rea-release-inventory-entries-",
    );
    const archive = join(root, "app.asar");
    await writeFile(
      archive,
      asarArchive(
        Array.from({ length: entryCap + 1 }, (_, index) => ({
          name: `member${String(index)}.bin`,
          bytes: Buffer.from("x"),
        })),
      ),
    );
    let opened = 0;
    const actual = await vi.importActual<
      typeof import("./inventory/ArtifactInventory.js")
    >("./inventory/ArtifactInventory.js");
    const acquire = vi.fn<typeof actual.inventoryArtifactInScope>(
      (path, options) =>
        actual.inventoryArtifactInScope(path, {
          ...options,
          acquisitionLimits: {
            maximumEntries: entryCap,
            maximumBytes: MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
          },
        }),
    );
    inventoryRead.impl = acquire;
    let inventoryReader: ArtifactReader | undefined;
    createdReaders.wrap = (source) => {
      if (inventoryReader !== undefined) return source;
      inventoryReader = source;
      const open = source.open.bind(source);
      source.open = (...args) => {
        opened += 1;
        return open(...args);
      };
      return source;
    };
    try {
      const scanned = await inspect(archive);
      expect(acquire).toHaveBeenCalledExactlyOnceWith(
        archive,
        expect.objectContaining({
          acquisitionLimits: {
            maximumEntries: MAX_RELEASE_EXPOSURE_INVENTORY_ENTRIES,
            maximumBytes: MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
          },
        }),
      );
      expect(opened).toBe(entryCap);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations.join("\n")).toContain(
        "acquisition allowance exhausted",
      );
    } finally {
      inventoryRead.impl = undefined;
      createdReaders.wrap = undefined;
    }
  });

  it("bounds directory inventory bytes before opening an oversized member", async () => {
    const root = await createTestTempDirectory("rea-release-inventory-bytes-");
    await writeFile(join(root, "large.bin"), "");
    await truncate(
      join(root, "large.bin"),
      MAX_RELEASE_EXPOSURE_INVENTORY_BYTES + 1,
    );
    const reader = new ReleaseExposureReader();
    let opened = 0;
    createdReaders.wrap = (source) => {
      const open = source.open.bind(source);
      source.open = (...args) => {
        opened += 1;
        return open(...args);
      };
      return source;
    };
    try {
      const result = await reader.inspect(
        { path: root },
        undefined,
        ignoreText,
      );
      if (!result.ok) throw result.error;
      expect(opened).toBe(0);
      expect(result.value.coverage).toBe("unknown");
      expect(result.value.limitations.join("\n")).toContain(
        "acquisition allowance exhausted",
      );
    } finally {
      createdReaders.wrap = undefined;
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader member allowances", () => {
  it.each(["unrelated.js.map", "unrelated.map"])(
    "keeps sibling source map %s out of the selected artifact's counts",
    async (name) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-sibling-",
      );
      await writeFile(join(root, "app"), "plain file");
      await writeFile(join(root, name), embeddedSourceMap());
      const scanned = await inspect(join(root, "app"));
      expect(scanned.source_maps).toMatchObject({
        embedded: 0,
        without_sources: 0,
        unparsed: 0,
        skipped: 0,
        samples: [],
      });
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
      expect(scanned.coverage).toBe("complete");
    },
  );

  it("keeps later text and maps readable after large ASAR binary members", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-budget-");
    const binary = Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES);
    const binaryCount = MAX_RELEASE_EXPOSURE_TEXT_BYTES / binary.length + 1;
    const path = join(root, "app.asar");
    await writeFile(
      path,
      asarArchive([
        ...Array.from({ length: binaryCount }, (_, index) => ({
          name: `a${String(index)}.bin`,
          bytes: binary,
        })),
        {
          name: "b.js",
          bytes: Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
        },
        { name: "z.txt", bytes: Buffer.from("release notes\n") },
        { name: "z.js.map", bytes: embeddedSourceMap() },
      ]),
    );

    const scanned = await inspect(path);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      embedded_paths: ["z.js.map"],
      skipped: 1,
    });
    expect(scanned.textLocations).toEqual(["z.js.map", "z.txt"]);
    expect(scanned.text_members).toEqual({ scanned: 2, skipped: 1 });
    expect(scanned.extractable).toMatchObject({
      readable_members: binaryCount + 3,
      unreadable_members: 0,
    });
  });

  it("reports an oversized linker map as a debug companion wherever it ships", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-link-");
    const linkerMap = Buffer.alloc(
      MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES + 1,
      0x20,
    );
    linkerMap.write("Archive member included to satisfy reference\n");
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "app.map"), linkerMap);
    await writeFile(join(root, "bin", "app"), "not a package");
    const directory = await inspect(join(root, "bin"));
    expect(directory.debug_companions.paths).toEqual([
      expect.stringMatching(/bin[\\/]app\.map$/u),
    ]);
    expect(directory.source_maps.skipped).toBe(0);

    const selected = await inspect(join(root, "bin", "app"));
    expect(selected.debug_companions.paths).toEqual([
      join(root, "bin", "app.map"),
    ]);
    expect(selected.source_maps.skipped).toBe(0);

    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "app.map", bytes: linkerMap }]),
    );
    const packaged = await inspect(join(root, "app.asar"));
    expect(packaged.debug_companions.paths).toEqual(["app.map"]);
    expect(packaged.source_maps.skipped).toBe(0);
  });

  it("keeps oversized generic maps with JSON or whitespace prefixes unresolved", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-json-");
    const json = embeddedSourceMap();
    const whitespace = Buffer.alloc(
      MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES,
      0x20,
    );
    await writeFile(join(root, "json.map"), Buffer.concat([json, whitespace]));
    await writeFile(
      join(root, "spaces.map"),
      Buffer.concat([whitespace, json]),
    );

    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 0,
      unparsed: 0,
      skipped: 2,
    });
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 2 });
    expect(scanned.text_members.skipped).toBe(2);
  });

  it("does not spend the source-map allowance reading a JavaScript map past the count", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-count-");
    const map = embeddedSourceMap();
    for (let index = 0; index < 33; index += 1)
      await writeFile(join(root, `m${String(index)}.js.map`), map);
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(32);
    expect(scanned.source_maps.skipped).toBe(1);
    expect(scanned.text_members.skipped).toBe(1);
  });
});

describe("ReleaseExposureReader native member names", () => {
  it("inspects a packaged PE whose name reads as text", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-name-");
    await writeFile(
      join(root, "app.asar"),
      asarArchive([
        {
          name: "payload.json",
          bytes: pe(0x8664, 64, 0x0002, false, {
            pdbPath: "C:\\build\\named.pdb",
          }),
        },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.pdb.paths).toContain("C:\\build\\named.pdb");
    expect(scanned.omitted.map(({ subject }) => subject)).toContain(
      "packaged native images",
    );
  });
});

describe("ReleaseExposureReader nested packages in a host", () => {
  it("leaves coverage unknown for an ASAR a PyInstaller host carries", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-nest-");
    await writeFile(
      join(root, "app.exe"),
      python310Archive("pe", [
        {
          name: "resources",
          typeCode: "x",
          compress: true,
          payload: asarArchive([
            { name: "app.js.map", bytes: Buffer.from("{}") },
          ]),
        },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.coverage).toBe("unknown");
    expect(scanned.extractable.formats).toContain("asar");
    expect(scanned.limitations.join("\n")).toContain("was not expanded");
  });

  it.each([
    [
      "PyInstaller",
      python310Archive("elf", [
        {
          name: "app.js.map",
          typeCode: "x",
          compress: true,
          payload: embeddedSourceMap(),
        },
      ]),
    ],
    [
      "Bun",
      elfBunSection(
        bunPrefixedPayload(
          bunModuleGraphPayload({
            modules: [
              {
                name: "/$bunfs/root/main.js",
                contents: Buffer.from("run();\n"),
                sourcemap: embeddedSourceMap(),
              },
            ],
          }),
        ),
      ),
    ],
    ["Node SEA", nodeSeaElf()],
    [
      ".NET",
      dotnetBundleFixture([{ path: "app.js.map", bytes: embeddedSourceMap() }])
        .bytes,
    ],
  ])("keeps a %s executable in an ASAR unknown", async (_, executable) => {
    const root = await createTestTempDirectory("rea-release-nested-exe-");
    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "tool", bytes: executable }]),
    );
    const scanned = await inspect(join(root, "app.asar"));
    expect(scanned.source_maps.embedded).toBe(0);
    expect(scanned.coverage).toBe("unknown");
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    expect(scanned.limitations.join("\n")).toContain("was not expanded");
    expect(scanned.extractable.readable_members).toBe(1);
  });

  it.each([
    ["an inflated", false, "complete"],
    ["a corrupt", true, "unknown"],
  ])(
    "settles coverage for %s compressed text member of a host",
    async (_, corrupt, coverage) => {
      const root = await createTestTempDirectory("rea-release-exposure-zlib-");
      const payload = Buffer.from('{"name":"app"}\n');
      const executable = python310Archive("pe", [
        { name: "payload.json", typeCode: "x", compress: true, payload },
      ]);
      const stream = executable.indexOf(deflateSync(payload));
      if (corrupt) executable[stream + 2] = 0xff;
      await writeFile(join(root, "app.exe"), executable);
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe(coverage);
      expect(scanned.text_members.skipped).toBe(corrupt ? 1 : 0);
    },
  );

  it("keeps coverage complete past a packaged image with no package", async () => {
    const root = await createTestTempDirectory("rea-release-plain-exe-");
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "addon.node", bytes: elf }]),
    );
    const scanned = await inspect(join(root, "app.asar"));
    expect(scanned.coverage).toBe("complete");
    expect(sourceMapSourcesStatus(scanned)).toBe("not_observed");
  });

  it("keeps a packaged image past the byte allowance unknown", async () => {
    const root = await createTestTempDirectory("rea-release-large-exe-");
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    await writeFile(
      join(root, "app.asar"),
      asarArchive([
        { name: "first.node", bytes: elf },
        { name: "second.node", bytes: elf },
      ]),
    );
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: root, max_file_bytes: 96 },
        undefined,
        () => undefined,
      );
      if (!result.ok) throw result.error;
      expect(result.value.coverage).toBe("unknown");
      expect(result.value.omitted).toContainEqual(
        expect.objectContaining({ subject: "embedded package probes" }),
      );
    } finally {
      await reader.close();
    }
  });
});

const withPostInventoryArchive = async <T>(
  _archive: string,
  wrap: (reader: ArtifactReader) => ArtifactReader,
  run: () => Promise<T>,
): Promise<T> => {
  const wrappedReaders = new WeakMap<ArtifactReader, ArtifactReader>();
  const wrapOnce = (reader: ArtifactReader): ArtifactReader => {
    const cached = wrappedReaders.get(reader);
    if (cached !== undefined) return cached;
    const wrapped = wrap(reader);
    wrappedReaders.set(reader, wrapped);
    return wrapped;
  };
  inventoryMemberWrap.wrap = (members) => ({
    ...members,
    entryForOccurrence: (occurrenceId) => {
      const bound = members.entryForOccurrence(occurrenceId);
      if (bound === undefined) return undefined;
      return { reader: wrapOnce(bound.reader), entry: bound.entry };
    },
  });
  try {
    return await run();
  } finally {
    inventoryMemberWrap.wrap = undefined;
  }
};

const withPostInventoryFallbackArchive = async <T>(
  archive: string,
  wrap: (reader: ArtifactReader) => ArtifactReader,
  run: () => Promise<T>,
): Promise<T> => {
  const actual = await vi.importActual<
    typeof import("./inventory/ArtifactInventory.js")
  >("./inventory/ArtifactInventory.js");
  let inventoried = false;
  inventoryRead.impl = async (...args) => {
    const inventory = await actual.inventoryArtifactInScope(...args);
    inventoried = true;
    return inventory;
  };
  createdReaders.wrap = (reader, path) =>
    path === archive && inventoried ? wrap(reader) : reader;
  try {
    return await run();
  } finally {
    inventoryRead.impl = undefined;
    createdReaders.wrap = undefined;
  }
};

describe("ReleaseExposureReader packaged probe allowance", () => {
  it("keeps probing after a zero-byte unread packaged image", async () => {
    const root = await createTestTempDirectory("rea-release-unread-probe-");
    const broken = Buffer.alloc(8192);
    writeMinimalElfHeader(broken);
    const archive = join(root, "app.asar");
    await writeFile(
      archive,
      asarArchive([
        { name: "01-broken.node", bytes: broken },
        { name: "02-embedded", bytes: nodeSeaElf() },
      ]),
    );
    let brokenOpens = 0;
    const scanned = await withPostInventoryArchive(
      archive,
      (reader) => {
        const open = reader.open.bind(reader);
        reader.open = (entry, signal) => {
          if (!entry.path.endsWith("01-broken.node")) {
            return open(entry, signal);
          }
          brokenOpens += 1;
          return brokenOpens === 1
            ? open(entry, signal)
            : Promise.reject(new Error("member read failed"));
        };
        return reader;
      },
      () => inspect(root),
    );
    expect(brokenOpens).toBe(2);
    expect(scanned.coverage).toBe("unknown");
    expect(scanned.limitations).toContainEqual(
      expect.stringMatching(
        /^Did not probe .*01-broken\.node for an embedded package\.$/u,
      ),
    );
    expect(scanned.limitations).not.toContainEqual(
      expect.stringMatching(
        /^Did not probe .*02-embedded for an embedded package\.$/u,
      ),
    );
    expect(scanned.limitations.join("\n")).toContain("was not expanded");
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "embedded package probes", count: 1 }),
    );
  });

  it("charges partial unread bytes to the packaged allowance", async () => {
    const root = await createTestTempDirectory("rea-release-partial-probe-");
    const elf = (size: number): Buffer => {
      const bytes = Buffer.alloc(size);
      writeMinimalElfHeader(bytes);
      return bytes;
    };
    const archive = join(root, "app.asar");
    await writeFile(
      archive,
      asarArchive([
        { name: "01-first.node", bytes: elf(8192) },
        { name: "02-second.node", bytes: elf(5000) },
      ]),
    );
    let firstOpens = 0;
    let secondOpens = 0;
    const reader = new ReleaseExposureReader();
    try {
      const result = await withPostInventoryArchive(
        archive,
        (source) => {
          const open = source.open.bind(source);
          source.open = (entry, signal) => {
            if (entry.path.endsWith("01-first.node")) {
              firstOpens += 1;
              if (firstOpens > 1) {
                return Promise.resolve(
                  Readable.from(
                    (function* (): Generator<Buffer> {
                      yield Buffer.alloc(4096);
                      throw new Error("damaged image");
                    })(),
                  ),
                );
              }
            }
            if (entry.path.endsWith("02-second.node")) secondOpens += 1;
            return open(entry, signal);
          };
          return source;
        },
        () =>
          reader.inspect(
            { path: root, max_file_bytes: 8192 },
            undefined,
            () => undefined,
          ),
      );
      if (!result.ok) throw result.error;
      expect(firstOpens).toBe(2);
      expect(secondOpens).toBe(2);
      expect(result.value.limitations).toContainEqual(
        expect.stringMatching(
          /^Did not probe .*01-first\.node for an embedded package\.$/u,
        ),
      );
      expect(result.value.limitations).toContainEqual(
        expect.stringMatching(
          /^Did not probe .*02-second\.node for an embedded package\.$/u,
        ),
      );
      expect(result.value.omitted).toContainEqual(
        expect.objectContaining({
          subject: "embedded package probes",
          count: 2,
        }),
      );
    } finally {
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader unread packaged maps", () => {
  it.each(["payload.map", "payload.js.map"])(
    "keeps coverage unknown for a corrupt compressed %s in an ELF host",
    async (name) => {
      const root = await createTestTempDirectory("rea-release-exposure-zlib-");
      const payload = Buffer.from('{"version":3}\n');
      const executable = python310Archive("elf", [
        { name, typeCode: "x", compress: true, payload },
      ]);
      executable[executable.indexOf(deflateSync(payload)) + 2] = 0xff;
      await writeFile(join(root, "app"), executable);
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContain(
        `Could not read ${join(root, "app")}/${name} to rule out a native image or package.`,
      );
    },
  );
});

describe("ReleaseExposureReader undecided PE members", () => {
  it("keeps a malformed complete member separate from an unexamined header", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-pe-");
    const bytes = pe(0x8664, 64, 0x0002, false, { pdbPath: "app.pdb" });
    const image = Buffer.concat([bytes, Buffer.alloc(2 * 1024 * 1024)]);
    image.writeUInt16LE(0, 64 + 24);
    await writeFile(
      join(root, "app.exe"),
      python310Archive("pe", [
        {
          name: "malformed.bin",
          typeCode: "x",
          compress: false,
          payload: image,
        },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.pdb).toMatchObject({ examined: 1, failed: 1, paths: [] });
    expect(scanned.omitted).not.toContainEqual(
      expect.objectContaining({ subject: PACKAGED_NATIVE_IMAGES }),
    );
    expect(scanned.limitations.join("\n")).toContain(
      "malformed.bin to inspect debug records.",
    );
  });

  it.each(["payload.map", "payload.bin", "payload.json"])(
    "keeps a large PE member named %s with a late header undecided",
    async (name) => {
      const root = await createTestTempDirectory("rea-release-exposure-pe-");
      const image = Buffer.alloc(2 * 1024 * 1024);
      image.write("MZ", 0, "latin1");
      image.writeUInt32LE(8192, 60);
      image.write("PE\0\0", 8192, "latin1");
      await writeFile(
        join(root, "app.exe"),
        python310Archive("pe", [
          { name, typeCode: "x", compress: false, payload: image },
        ]),
      );
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(
        scanned.debug_companions.paths.some((path) => path.endsWith(name)),
      ).toBe(false);
    },
  );
});

describe("ReleaseExposureReader undecided PE text", () => {
  it("still scans the text of a small undecided PE map member", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-pe-");
    const payload = Buffer.from(
      `MZ${"a".repeat(80)}\n-----BEGIN PRIVATE KEY-----\n${PLANTED_KEY}\n-----END PRIVATE KEY-----\n`,
      "latin1",
    );
    const target = join(root, "app.exe");
    await writeFile(
      target,
      python310Archive("pe", [
        { name: "payload.map", typeCode: "x", compress: false, payload },
      ]),
    );
    const reader = new ReleaseExposureReader();
    try {
      const texts: string[] = [];
      const result = await reader.inspect(
        { path: target },
        undefined,
        (text) => {
          texts.push(text);
        },
      );
      if (!result.ok) throw result.error;
      expect(result.value.coverage).toBe("unknown");
      expect(texts.some((text) => text.includes("BEGIN PRIVATE KEY"))).toBe(
        true,
      );
    } finally {
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader source-map count", () => {
  it.each([
    [
      "dotnet-bundle",
      (bytes: Buffer, paths: readonly string[]): Buffer =>
        dotnetBundleFixture(
          paths.map((path) => ({ path, bytes, compressed: true })),
        ).bytes,
    ],
    [
      "pyinstaller-carchive",
      (bytes: Buffer, paths: readonly string[]): Buffer =>
        python310Archive(
          "pe",
          paths.map((name) => ({
            name,
            typeCode: "x",
            compress: true,
            payload: bytes,
          })),
        ),
    ],
  ])(
    "charges an oversized %s map to the map count before opening it",
    async (_format, archive) => {
      const root = await createTestTempDirectory("rea-release-exposure-over-");
      const count = MAX_RELEASE_EXPOSURE_SOURCE_MAPS + 8;
      const oversized = Buffer.alloc(
        MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES + 1,
        0x20,
      );
      const paths = Array.from(
        { length: count },
        (_, index) => `m${String(index)}.js.map`,
      );
      const target = join(root, "app.dll");
      await writeFile(target, archive(oversized, paths));
      let opened = 0;
      createdReaders.wrap = (reader, path) => {
        if (path !== target) return reader;
        const open = reader.open.bind(reader);
        reader.open = (entry, signal) => {
          if (entry.path.endsWith(".js.map")) opened += 1;
          return open(entry, signal);
        };
        return reader;
      };
      try {
        const scanned = await inspect(root);
        expect(opened).toBe(MAX_RELEASE_EXPOSURE_SOURCE_MAPS);
        expect(scanned.source_maps).toMatchObject({
          embedded: 0,
          skipped: count,
        });
        expect(scanned.text_members.skipped).toBe(count);
      } finally {
        createdReaders.wrap = undefined;
      }
    },
  );

  it("keeps a linker map's outcome past the count once oversized maps use it", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-spent-");
    const oversized = Buffer.alloc(
      MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES + 1,
      0x20,
    );
    oversized.write("Archive member included to satisfy reference\n");
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture(
        Array.from(
          { length: MAX_RELEASE_EXPOSURE_SOURCE_MAPS + 1 },
          (_, index) => ({
            path: `m${String(index)}.map`,
            bytes: oversized,
            compressed: true,
          }),
        ),
      ).bytes,
    );
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toHaveLength(
      MAX_RELEASE_EXPOSURE_SOURCE_MAPS + 1,
    );
    expect(scanned.source_maps.skipped).toBe(0);
  });
});

describe("ReleaseExposureReader sibling map allowance", () => {
  const countSiblingReads = async (
    run: () => Promise<ReleaseExposureScan>,
  ): Promise<{ scanned: ReleaseExposureScan; budgets: number[] }> => {
    const budgets: number[] = [];
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      if (real === undefined) throw new Error("stable read is not installed");
      if (args[0].endsWith(".map")) budgets.push(args[1]);
      return real(...args);
    };
    try {
      return { scanned: await run(), budgets };
    } finally {
      stableRead.impl = real;
    }
  };

  it("stops full sibling map reads at the map count", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-budget-");
    const extra = 3;
    const count = MAX_RELEASE_EXPOSURE_SOURCE_MAPS + extra;
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        writeFile(
          join(root, `s${String(index)}.map`),
          JSON.stringify({ version: 3, sources: [], mappings: "" }),
        ),
      ),
    );
    await writeFile(join(root, "app"), "plain file");
    const { scanned, budgets } = await countSiblingReads(() =>
      inspect(join(root, "app")),
    );
    expect(budgets).toHaveLength(count);
    expect(
      budgets.filter(
        (bytes) => bytes === MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES,
      ),
    ).toHaveLength(MAX_RELEASE_EXPOSURE_SOURCE_MAPS);
    expect(
      budgets.filter(
        (bytes) => bytes === MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
      ),
    ).toHaveLength(extra);
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: extra });
    expect(scanned.source_maps).toMatchObject({ skipped: 0, samples: [] });
  });

  it("settles sibling maps from the probe once the selected file spends the count", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-spent-");
    const map = Buffer.from(
      JSON.stringify({ version: 3, sources: [], mappings: "" }),
    );
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture(
        Array.from(
          { length: MAX_RELEASE_EXPOSURE_SOURCE_MAPS },
          (_, index) => ({
            path: `m${String(index)}.js.map`,
            bytes: map,
            compressed: true,
          }),
        ),
      ).bytes,
    );
    const pastProbe = MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES + 1;
    const linker = "Archive member included to satisfy reference\n";
    await writeFile(join(root, "short-linker.map"), linker);
    await writeFile(
      join(root, "long-linker.map"),
      linker.padEnd(pastProbe, " "),
    );
    await writeFile(join(root, "short-json.map"), map);
    await writeFile(join(root, "long-json.map"), "{".padEnd(pastProbe, " "));
    await writeFile(
      join(root, "split-utf8.map"),
      Buffer.concat([
        Buffer.from(
          linker.padEnd(MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES - 1, " "),
        ),
        Buffer.from("é"),
      ]),
    );
    await writeFile(
      join(root, "invalid-prefix.map"),
      Buffer.concat([
        Buffer.from([0xff]),
        Buffer.from(linker),
        Buffer.alloc(pastProbe, 0x20),
      ]),
    );
    const { scanned, budgets } = await countSiblingReads(() =>
      inspect(join(root, "app.dll")),
    );
    expect(budgets).toEqual(
      Array.from({ length: 6 }, () => MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES),
    );
    expect([...scanned.debug_companions.paths].sort()).toEqual([
      join(root, "long-linker.map"),
      join(root, "short-linker.map"),
      join(root, "split-utf8.map"),
    ]);
    expect(scanned.debug_companions.skipped).toBe(3);
    expect(scanned.source_maps.skipped).toBe(0);
  });
});

const bundled = async (
  files: readonly { path: string; bytes: Buffer }[],
): Promise<string> => {
  const root = await createTestTempDirectory("rea-release-exposure-bundle-");
  await writeFile(join(root, "app.dll"), dotnetBundleFixture(files).bytes);
  return root;
};

const binaryPlist = (key: string, value: Buffer): Buffer =>
  binaryPlistFromObjects([
    Buffer.from([0xd1, 1, 2]),
    Buffer.concat([Buffer.from([0x50 | key.length]), Buffer.from(key)]),
    value,
  ]);
const plistObject = (type: number, length: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([(type << 4) | 0x0f, 0x10, length]), body]);

const emptyModuleSourceMap = (): Buffer =>
  Buffer.from(
    JSON.stringify({
      version: 3,
      sources: ["src/app.ts"],
      sourcesContent: ["export {};"],
      mappings: "",
    }),
  );

const textEncodingFixture = () => {
  const marker = "-----BEGIN PRIVATE KEY-----\n";
  const inlineMap = `//${INLINE_MAP_PREFIX}${emptyModuleSourceMap().toString("base64")}`;

  const utf16 = (text: string, order: "le" | "be"): Buffer => {
    const little = Buffer.from(`\ufeff${text}`, "utf16le");
    return order === "le" ? little : Buffer.from(little).swap16();
  };

  const visited = async (path: string) => {
    const reader = new ReleaseExposureReader();
    try {
      const texts: string[] = [];
      const result = await reader.inspect({ path }, undefined, (text) => {
        texts.push(text);
      });
      if (!result.ok) throw result.error;
      return { texts, members: result.value.text_members };
    } finally {
      await reader.close();
    }
  };

  return { marker, inlineMap, utf16, visited };
};

describe("ReleaseExposureReader text encodings incomplete reads", () => {
  const { marker, inlineMap, utf16, visited } = textEncodingFixture();

  it("keeps malformed UTF-8 text unassessed while retaining visible markers", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-text-");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([
        Buffer.from(`const key = \`${marker}\`;\n`),
        Buffer.from([0xff]),
      ]),
    );
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members).toEqual({ scanned: 0, skipped: 1 });
  });

  it("keeps a malformed UTF-16 member unassessed", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-text-");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([utf16(marker, "le"), Buffer.from([0x61])]),
    );
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members).toEqual({ scanned: 0, skipped: 1 });
  });

  it("keeps a lossy compressed package member unassessed", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-package-");
    const bytes = Buffer.concat([Buffer.from(marker), Buffer.from([0xff])]);
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture([{ path: "app.js", bytes, compressed: true }]).bytes,
    );
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members.skipped).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "keeps a malformed source map unparsed and preserves embedded sources (%s)",
    async (embedded) => {
      const root = await createTestTempDirectory("rea-release-lossy-map-");
      const before = '{"version":3,"sources":["src/';
      const after = embedded
        ? '"],"sourcesContent":["export {};"],"mappings":""}'
        : '"],"mappings":""}';
      await writeFile(
        join(root, "app.js.map"),
        Buffer.concat([
          Buffer.from(before),
          Buffer.from([0xff]),
          Buffer.from(after),
        ]),
      );
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({
        embedded: embedded ? 1 : 0,
        without_sources: 0,
        unparsed: 1,
      });
      expect(sourceMapSourcesStatus(scanned)).toBe(
        embedded ? "exposed" : "unknown",
      );
    },
  );

  it("does not infer absent maps from a lossy script", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-script-");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([
        Buffer.from('const x = "'),
        Buffer.from([0xff]),
        Buffer.from('";'),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.text_members).toEqual({ scanned: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("retains a visible inline map when its script is lossy", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-script-");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([
        Buffer.from('const x = "'),
        Buffer.from([0xff]),
        Buffer.from(`";\n${inlineMap}\n`),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });
});

describe("ReleaseExposureReader lossy source-map URL suffixes", () => {
  const badByte = Buffer.from([0xff]);

  it.each([
    {
      name: "malformed UTF-8 confined to the fragment",
      prefix: Buffer.alloc(0),
      fragment: badByte,
    },
    {
      name: "a literal replacement character and unrelated malformed UTF-8",
      prefix: Buffer.concat([
        Buffer.from('const value = "'),
        badByte,
        Buffer.from('";\n'),
      ]),
      fragment: Buffer.from("\ufffd"),
    },
  ])("retains an inline map with $name", async ({ prefix, fragment }) => {
    const root = await createTestTempDirectory("rea-release-inline-fragment-");
    const path = join(root, "app.js");
    const encoded = embeddedSourceMap().toString("base64");
    await writeFile(
      path,
      Buffer.concat([
        prefix,
        Buffer.from(`//${INLINE_MAP_PREFIX}${encoded}#`),
        fragment,
        Buffer.from("\n"),
      ]),
    );
    const scanned = await inspect(path);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it.each(["base64", "percent"] as const)(
    "retains an inline %s map with an undecodable MIME parameter",
    async (encoding) => {
      const root = await createTestTempDirectory("rea-release-inline-mime-");
      const path = join(root, "app.js");
      const map = embeddedSourceMap();
      const body =
        encoding === "base64"
          ? `;base64,${map.toString("base64")}`
          : `,${encodeURIComponent(map.toString("utf8"))}`;
      await writeFile(
        path,
        Buffer.concat([
          Buffer.from("//# sourceMappingURL=data:application/json;name="),
          badByte,
          Buffer.from(`${body}\n`),
        ]),
      );
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 1 });
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );

  it.each([
    { form: "relative", delimiter: "?" },
    { form: "file:", delimiter: "#" },
  ])(
    "resolves a $form map when malformed UTF-8 is in its '$delimiter' suffix",
    async ({ form, delimiter }) => {
      const root = await createTestTempDirectory("rea-release-map-suffix-");
      const mapPath = join(root, "debug.json");
      const reference =
        form === "relative" ? "debug.json" : pathToFileURL(mapPath).href;
      await writeFile(mapPath, embeddedSourceMap());
      await writeFile(
        join(root, "app.js"),
        Buffer.concat([
          Buffer.from(`//# sourceMappingURL=${reference}${delimiter}`),
          badByte,
          Buffer.from("\n"),
        ]),
      );
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 1 });
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );
});

describe("ReleaseExposureReader lossy HTML script URLs", () => {
  it.each([
    {
      field: "script fragment",
      before: '<script src="z.payload#',
      after: '"></script>',
      target: "z.payload",
      status: "exposed",
    },
    {
      field: "base query",
      before: '<base href="nested/?v=',
      after: '"><script src="z.payload"></script>',
      target: "nested/z.payload",
      status: "exposed",
    },
    {
      field: "script path",
      before: '<script src="z',
      after: '.payload#ignored"></script>',
      target: "z\ufffd.payload",
      status: "unknown",
    },
    {
      field: "base path",
      before: '<base href="nested',
      after: '/?v=1"><script src="z.payload"></script>',
      target: "nested\ufffd/z.payload",
      status: "unknown",
    },
    {
      field: "base path with an explicit file authority",
      before: '<base href="nested',
      after: '/"><script src="FILE_URL"></script>',
      target: "z.payload",
      status: "exposed",
    },
    {
      field: "base path with a file-scheme relative reference",
      before: '<base href="nested',
      after: '/"><script src="file:z.payload"></script>',
      target: "nested\ufffd/z.payload",
      status: "unknown",
    },
  ] as const)(
    "reports $status when an HTML $field contains undecodable bytes",
    async ({ before, after, target, status }) => {
      const root = await createTestTempDirectory("rea-release-html-loss-");
      const script = join(root, target);
      await mkdir(dirname(script), { recursive: true });
      await writeFile(
        script,
        `//${INLINE_MAP_PREFIX}${embeddedSourceMap().toString("base64")}\n`,
      );
      await writeFile(
        join(root, "a.html"),
        Buffer.concat([
          Buffer.from(before),
          Buffer.from([0xff]),
          Buffer.from(after.replace("FILE_URL", pathToFileURL(script).href)),
        ]),
      );
      const scanned = await inspect(root);
      expect(scanned.text_members.skipped).toBe(1);
      expect(scanned.source_maps).toMatchObject({
        embedded: status === "exposed" ? 1 : 0,
        skipped: 1,
      });
      expect(sourceMapSourcesStatus(scanned)).toBe(status);
    },
  );
});

describe("ReleaseExposureReader text encodings address identity", () => {
  it.each(["javascript", "html"])(
    "does not turn a lossy %s declaration into another file's path",
    async (kind) => {
      const root = await createTestTempDirectory("rea-release-lossy-path-");
      const companion = join(root, "bad\ufffd.map");
      await writeFile(companion, "linker map\n");
      const before =
        kind === "javascript"
          ? `//# ${"sourceMappingURL"}=bad`
          : '<script src="bad';
      const after = kind === "javascript" ? ".map\n" : '.map"></script>';
      await writeFile(
        join(root, kind === "javascript" ? "app.js" : "index.html"),
        Buffer.concat([
          Buffer.from(before),
          Buffer.from([0xff]),
          Buffer.from(after),
        ]),
      );
      const scanned = await inspect(root);
      expect(scanned.debug_companions.paths).toContain(companion);
      expect(scanned.source_maps.skipped).toBeGreaterThan(0);
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    },
  );

  it("does not parse an inline map whose URL contains a decoding replacement", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-inline-url-");
    const encoded = Buffer.from(embeddedSourceMap()).toString("base64");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([
        Buffer.from(`//${INLINE_MAP_PREFIX}${encoded.slice(0, 12)}`),
        Buffer.from([0xff]),
        Buffer.from(`${encoded.slice(12)}\n`),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(0);
    expect(scanned.source_maps.skipped).toBeGreaterThan(0);
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("retains embedded sources in a lossy inline map", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-map-");
    const bytes = Buffer.concat([
      Buffer.from('{"version":3,"sources":["src/'),
      Buffer.from([0xff]),
      Buffer.from('"],"sourcesContent":["export {};"],"mappings":""}'),
    ]);
    await writeFile(
      join(root, "app.js"),
      `//${INLINE_MAP_PREFIX}${bytes.toString("base64")}\n`,
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      unparsed: 1,
      without_sources: 0,
    });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("keeps a lossy map loaded as a script unparsed", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-map-");
    await writeFile(
      join(root, "index.html"),
      '<script src="main.map"></script>',
    );
    await writeFile(
      join(root, "main.map"),
      Buffer.concat([
        Buffer.from('{"version":3,"sources":["src/'),
        Buffer.from([0xff]),
        Buffer.from('"],"sourcesContent":["export {};"],"mappings":""}'),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      unparsed: 1,
      without_sources: 0,
    });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("keeps a lossy generic map's companion classification unknown", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-map-");
    await writeFile(
      join(root, "debug.map"),
      Buffer.concat([
        Buffer.from('{"version":3,"sources":["'),
        Buffer.from([0xff]),
        Buffer.from('"],"mappings":""}'),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.unparsed).toBe(1);
    expect(scanned.debug_companions.skipped).toBe(1);
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "debug companions", count: 1 }),
    );
    expect(debugCompanionsStatus(scanned)).toBe("unknown");
  });
});

describe("ReleaseExposureReader text encodings roles and identity", () => {
  const { visited } = textEncodingFixture();

  it("retains an observed linker-map prefix when later text is lossy", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-map-");
    const path = join(root, "debug.map");
    await writeFile(
      path,
      Buffer.concat([Buffer.from("linker map "), Buffer.from([0xff])]),
    );
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toContain(path);
    expect(debugCompanionsStatus(scanned)).toBe("exposed");
    expect(scanned.text_members.skipped).toBe(1);
  });

  it("retains a visible linker prefix after a complete XSSI envelope", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-map-");
    const path = join(root, "debug.map");
    await writeFile(
      path,
      Buffer.concat([Buffer.from(")]}'\nlinker map "), Buffer.from([0xff])]),
    );
    expect((await inspect(root)).debug_companions.paths).toContain(path);
  });

  it("keeps a package owner's lossy JavaScript .map as a script", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-bun-");
    const contents = Buffer.concat([
      Buffer.from('{"version":3,"sources":["src/'),
      Buffer.from([0xff]),
      Buffer.from('"],"sourcesContent":["export {};"],"mappings":""}'),
    ]);
    await writeFile(
      join(root, "app"),
      elfBunSection(
        bunPrefixedPayload(
          bunModuleGraphPayload({
            modules: [{ name: "/$bunfs/root/main.map", loader: 1, contents }],
          }),
        ),
      ),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, unparsed: 1 });
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
  });

  it("keeps valid UTF-8 replacement characters complete", async () => {
    const root = await createTestTempDirectory("rea-release-valid-utf8-");
    await writeFile(join(root, "app.js"), 'const replacement = "\ufffd";');
    expect((await visited(root)).members).toEqual({ scanned: 1, skipped: 0 });
  });

  it("keeps each lossy same-path package occurrence unresolved", async () => {
    const root = await createTestTempDirectory("rea-release-lossy-duplicates-");
    const map = Buffer.concat([
      Buffer.from('{"version":3,"sources":["'),
      Buffer.from([0xff]),
      Buffer.from('"],"mappings":""}'),
    ]);
    await writeFile(
      join(root, "app.exe"),
      python310Archive("pe", [
        { name: "debug.map", typeCode: "x", compress: false, payload: map },
        { name: "debug.map", typeCode: "x", compress: false, payload: map },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.unparsed).toBe(2);
    expect(scanned.debug_companions.skipped).toBe(2);
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "debug companions", count: 2 }),
    );
  });

  it.each(["before", "after"])(
    "keeps duplicate lossy package members ambiguous when declared %s",
    async (order) => {
      const root = await createTestTempDirectory(
        "rea-release-lossy-duplicates-",
      );
      const map = Buffer.concat([
        Buffer.from('{"version":3,"sources":["'),
        Buffer.from([0xff]),
        Buffer.from('"],"mappings":""}'),
      ]);
      const maps = [
        { name: "debug.map", typeCode: "x", compress: false, payload: map },
        { name: "debug.map", typeCode: "x", compress: false, payload: map },
      ];
      const script = {
        name: "app.js",
        typeCode: "x",
        compress: false,
        payload: Buffer.from(`//# ${"sourceMappingURL"}=debug.map\n`),
      };
      await writeFile(
        join(root, "app.exe"),
        python310Archive(
          "pe",
          order === "before" ? [script, ...maps] : [...maps, script],
        ),
      );
      const scanned = await inspect(root);
      expect(scanned.source_maps.unparsed).toBe(2);
      expect(scanned.debug_companions.skipped).toBe(2);
      expect(debugCompanionsStatus(scanned)).toBe("unknown");
    },
  );
});

describe("ReleaseExposureReader text encodings declaration order", () => {
  it.each(["map first", "declaration first"])(
    "retracts only the declared lossy map's uncertain companion role (%s)",
    async (order) => {
      const root = await createTestTempDirectory("rea-release-lossy-map-role-");
      const declared = order === "map first" ? "a.map" : "z.map";
      const other = order === "map first" ? "b.map" : "y.map";
      const script = order === "map first" ? "z.js" : "a.js";
      const map = Buffer.concat([
        Buffer.from('{"version":3,"sources":["'),
        Buffer.from([0xff]),
        Buffer.from('"],"mappings":""}'),
      ]);
      await writeFile(join(root, declared), map);
      await writeFile(join(root, other), map);
      const directive = `//# ${"sourceMappingURL"}=${declared}\n`;
      await writeFile(join(root, script), directive.repeat(2));
      const scanned = await inspect(root);
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
      expect(scanned.omitted).toContainEqual(
        expect.objectContaining({ subject: "debug companions", count: 1 }),
      );
      expect(debugCompanionsStatus(scanned)).toBe("unknown");
    },
  );

  it("keeps an unsupported UTF-32 generic map's companion classification unknown", async () => {
    const root = await createTestTempDirectory("rea-release-undecodable-map-");
    await writeFile(
      join(root, "debug.map"),
      Buffer.from([0xff, 0xfe, 0, 0, 0x7b, 0, 0, 0]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ unparsed: 1, embedded: 0 });
    expect(scanned.debug_companions.paths).toEqual([]);
    expect(scanned.debug_companions.skipped).toBe(1);
    expect(debugCompanionsStatus(scanned)).toBe("unknown");
  });
});

describe("ReleaseExposureReader text encodings existing encodings", () => {
  const { marker, inlineMap, utf16, visited } = textEncodingFixture();

  it.each(["le", "be"] as const)(
    "decodes UTF-16 %s members instead of scanning NUL-interleaved bytes",
    async (order) => {
      const root = await createTestTempDirectory("rea-release-exposure-text-");
      const plist = `<?xml version="1.0" encoding="UTF-16"?><plist><string>${marker}</string></plist>`;
      await writeFile(join(root, "Info.plist"), utf16(plist, order));
      await writeFile(join(root, "credentials"), utf16(marker, order));
      const { texts, members } = await visited(root);
      expect(texts.sort()).toEqual([marker, plist].sort());
      expect(members).toEqual({ scanned: 2, skipped: 0 });
    },
  );

  it("counts wide text it cannot decode as skipped, whatever the member declares", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const wide = Buffer.from(marker, "utf16le");
    await writeFile(join(root, "bomless.plist"), wide);
    await writeFile(join(root, "bomless.js"), wide);
    await writeFile(
      join(root, "wide.plist"),
      Buffer.concat([
        Buffer.from([0xff, 0xfe, 0, 0]),
        Buffer.from(
          [...marker].flatMap((char) => [char.charCodeAt(0), 0, 0, 0]),
        ),
      ]),
    );
    const { texts, members } = await visited(root);
    expect(texts).toEqual([]);
    expect(members).toEqual({ scanned: 0, skipped: 3 });
  });

  it("scans UTF-8 that holds a NUL, with its inline maps", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const script = `const sep = "\0";\nconst key = \`${marker}\`;\n${inlineMap}\n`;
    await writeFile(join(root, "app.js"), script);
    const scanned = await inspect(root);
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect((await visited(root)).texts).toEqual([script]);
  });

  it("does not read NUL-bearing bytes that are not UTF-8 as complete text", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(
      join(root, "app.js"),
      Buffer.concat([
        Buffer.from(`const sep = "\0";\n`),
        Buffer.from([0xff]),
        Buffer.alloc(64, 0x20),
      ]),
    );
    const { texts, members } = await visited(root);
    expect(texts).toEqual([]);
    expect(members).toEqual({ scanned: 0, skipped: 1 });
  });

  it.each([
    ["ASCII", plistObject(5, marker.length, Buffer.from(marker))],
    [
      "UTF-16BE",
      plistObject(
        6,
        `clé: ${marker}`.length,
        utf16(`clé: ${marker}`, "be").subarray(2),
      ),
    ],
    ["data", plistObject(4, marker.length, Buffer.from(marker))],
  ])("scans a binary plist's %s value", async (_encoding, value) => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(join(root, "Info.plist"), binaryPlist("key", value));
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members).toEqual({ scanned: 1, skipped: 0 });
  });

  it("scans a binary plist a package member's name does not announce as text", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const wide = plistObject(6, marker.length, utf16(marker, "be").subarray(2));
    await writeFile(
      join(root, "app.exe"),
      python310Archive("pe", [
        {
          name: "Localizable.strings",
          typeCode: "x",
          compress: true,
          payload: binaryPlist("key", wide),
        },
      ]),
    );
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members).toEqual({ scanned: 1, skipped: 0 });
  });

  it("keeps an undecodable binary plist's bytes in the scan, unassessed", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const bytes = Buffer.concat([
      Buffer.from("bplist00"),
      Buffer.from([0]),
      Buffer.from(marker),
    ]);
    await writeFile(join(root, "Info.plist"), bytes);
    const { texts, members } = await visited(root);
    expect(texts.join("")).toContain(marker);
    expect(members).toEqual({ scanned: 0, skipped: 1 });
  });

  it("reads an inline map from a UTF-16 script", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(
      join(root, "app.js"),
      utf16(`console.log(1);\n${inlineMap}\n`, "le"),
    );
    const scanned = await inspect(root);
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
  });
});

describe("ReleaseExposureReader text recognition", () => {
  const marker = "-----BEGIN PRIVATE KEY-----\n";

  it("scans a text file whose name is outside the extension list", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(join(root, ".env.production"), marker);
    await writeFile(join(root, "server.key"), marker);
    await writeFile(join(root, "credentials"), marker);
    await writeFile(
      join(root, "image.dat"),
      Buffer.concat([Buffer.from("PNG"), Buffer.alloc(16)]),
    );
    await writeFile(join(root, "empty"), "");
    const scanned = await inspect(root);
    expect(scanned.textLocations.sort()).toEqual([
      join(root, ".env.production"),
      join(root, "credentials"),
      join(root, "server.key"),
    ]);
    expect(scanned.text_members).toEqual({ scanned: 3, skipped: 0 });
  });

  it("scans text past the probe prefix and counts text past the member allowance", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(
      join(root, "long"),
      Buffer.alloc(MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES * 2, 0x20),
    );
    await writeFile(
      join(root, "oversized"),
      Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
    );
    const scanned = await inspect(root);
    expect(scanned.textLocations).toEqual([join(root, "long")]);
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 1 });
  });

  it("recognizes a package member by content", async () => {
    const root = await bundled([
      { path: "credentials", bytes: Buffer.from(marker) },
      { path: "payload", bytes: Buffer.alloc(32) },
    ]);
    const scanned = await inspect(root);
    const host = join(root, "app.dll");
    expect(scanned.textLocations).toContain(`${host}/credentials`);
    expect(scanned.textLocations).not.toContain(`${host}/payload`);
  });

  it("leaves text undecided when a file could not be probed", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const opaque = join(root, "credentials");
    await writeFile(opaque, marker);
    const reader = new ReleaseExposureReader();
    let denied = 0;
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      const [path] = args;
      if (path !== opaque && real !== undefined) return real(...args);
      denied += 1;
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    try {
      const result = await reader.inspect(
        { path: root },
        undefined,
        ignoreText,
      );
      if (!result.ok) throw result.error;
      expect(denied).toBe(1);
      expect(result.value.text_members.skipped).toBe(1);
    } finally {
      stableRead.impl = real;
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader nested ASAR admission", () => {
  it("keeps a nested ASAR past the header admission unknown", async () => {
    const root = await createTestTempDirectory(
      "rea-release-nested-asar-limit-",
    );
    const map = embeddedSourceMap();
    const json = JSON.stringify({
      files: { "app.js.map": { size: map.length, offset: "0" } },
    });
    const inner = Buffer.concat([
      asarHeaderBytes(`${" ".repeat(1100)}${json}`),
      map,
    ]);
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture([{ path: "payload.json", bytes: inner }]).bytes,
    );
    const scanned = await inspect(join(root, "app.dll"), {
      maximumBytes: 1024,
      source: "runtime",
    });
    expect(scanned.coverage).toBe("unknown");
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    expect(scanned.limitations).toContain(
      "Could not decide whether payload.json holds an ASAR within the header admission.",
    );
  });

  it("refuses a selected ASAR past the header admission with its recovery", async () => {
    const root = await createTestTempDirectory(
      "rea-release-selected-asar-limit-",
    );
    const json = JSON.stringify({ files: {} });
    await writeFile(
      join(root, "app.asar"),
      asarHeaderBytes(`${" ".repeat(1100)}${json}`),
    );
    const reader = new ReleaseExposureReader({
      maximumBytes: 1024,
      source: "runtime",
    });
    try {
      const result = await reader.inspect(
        { path: join(root, "app.asar") },
        undefined,
        () => undefined,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
      expect(result.error.limit).toMatchObject({
        setting: "asar.max_header_bytes",
        effective_value: 1024,
      });
    } finally {
      await reader.close();
    }
  });
});

describe("ReleaseExposureReader source spellings", () => {
  const decomposed = "caf\u0065\u0301";
  const key = "-----BEGIN PRIVATE KEY-----\n";

  it("reopens a decomposed ASAR member through its source spelling", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-nfd-");
    await writeFile(
      join(root, "app.asar"),
      asarArchive([
        { name: `${decomposed}.js.map`, bytes: embeddedSourceMap() },
        { name: `${decomposed}.txt`, bytes: Buffer.from(key) },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    expect(scanned.text_members.scanned).toBeGreaterThan(0);
    expect(scanned.text_members.skipped).toBe(0);
    expect(scanned.extractable).toMatchObject({ unreadable_members: 0 });
  });

  it("follows a percent-encoded decomposed map name in an ASAR", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-nfd-map-");
    await writeFile(
      join(root, "app.asar"),
      asarArchive([
        {
          name: "app.js",
          bytes: Buffer.from(
            "const value = 1;\n//# sourceMappingURL=cafe%CC%81.json\n",
          ),
        },
        { name: `${decomposed}.json`, bytes: embeddedSourceMap() },
      ]),
    );
    const scanned = await inspect(join(root, "app.asar"));
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(scanned.source_maps.embedded_paths).toHaveLength(1);
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("keeps a nested ASAR that was not expanded unknown", async () => {
    const root = await createTestTempDirectory("rea-release-nested-asar-");
    const inner = asarArchive([
      { name: "app.js.map", bytes: embeddedSourceMap() },
    ]);
    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "inner.asar", bytes: inner }]),
    );
    const scanned = await inspect(join(root, "app.asar"));
    expect(scanned.source_maps.embedded).toBe(0);
    expect(scanned.coverage).toBe("unknown");
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    expect(scanned.extractable.readable_members).toBe(1);
    expect(scanned.extractable.samples).toEqual([
      expect.stringContaining("inner.asar"),
    ]);
  });

  it.each(["payload.json", "payload.map", "payload.js.map"])(
    "keeps a nested ASAR an ASAR lists as %s unknown",
    async (name) => {
      const root = await createTestTempDirectory("rea-release-nested-asar-");
      const inner = asarArchive([
        { name: "app.js.map", bytes: embeddedSourceMap() },
      ]);
      await writeFile(
        join(root, "app.asar"),
        asarArchive([{ name, bytes: inner }]),
      );
      const scanned = await inspect(join(root, "app.asar"));
      expect(scanned.source_maps).toMatchObject({ embedded: 0, unparsed: 0 });
      expect(scanned.coverage).toBe("unknown");
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
      expect(scanned.limitations).toContain(
        `Nested package ${name} was not expanded.`,
      );
    },
  );

  it("reopens a decomposed compressed .NET member", async () => {
    const stored = deflateRawSync(Buffer.from(key));
    const root = await createTestTempDirectory("rea-release-exposure-nfd-");
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture([
        {
          path: `${decomposed}.txt`,
          bytes: Buffer.from(key),
          compressed: true,
          storedBytes: stored,
        },
      ]).bytes,
    );
    const scanned = await inspect(join(root, "app.dll"));
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
    expect(scanned.extractable).toMatchObject({
      readable_members: 1,
      unreadable_members: 0,
    });
  });

  it("finds a compressed member whose source name differs from its path", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-src-");
    const file = join(root, "app.exe");
    await writeFile(
      file,
      python310Archive("pe", [
        {
          name: "docs\\notes.txt",
          typeCode: "x",
          compress: true,
          payload: Buffer.from(key),
        },
      ]),
    );
    const scanned = await inspect(file);
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
    expect(scanned.extractable).toMatchObject({
      readable_members: 1,
      unreadable_members: 0,
    });
  });

  it("reads a decomposed directory member by its source spelling", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-nfd-");
    await mkdir(join(root, "nested"));
    const name = join(root, "nested", `${decomposed}.txt`);
    await writeFile(name, key);
    const scanned = await inspect(root);
    expect(scanned.textLocations).toEqual([name]);
    expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
  });

  it.skipIf(process.platform === "win32")(
    "preserves POSIX symlink parent traversal in a selected directory path",
    async () => {
      const root = await createTestTempDirectory("rea-release-exposure-link-");
      await mkdir(join(root, "real", "child"), { recursive: true });
      await writeFile(join(root, "real", "notes.txt"), key);
      await writeFile(join(root, "notes.txt"), "decoy\n");
      await symlink(join(root, "real", "child"), join(root, "link"));
      const selected = `${root}/link/..`;
      const scanned = await inspect(selected);
      expect(scanned.textLocations).toEqual([`${selected}/notes.txt`]);
      expect(scanned.text_members).toEqual({ scanned: 1, skipped: 0 });
    },
  );
});

describe("ReleaseExposureReader package traversal coverage", () => {
  it("keeps a package reader's unknown coverage for an unexpanded member", async () => {
    const root = await bundled([
      { path: "notes.txt", bytes: Buffer.from("plain\n") },
    ]);
    const opaque = "An opaque archive was not expanded.";
    const actual = await vi.importActual<
      typeof import("./inventory/ArtifactInventory.js")
    >("./inventory/ArtifactInventory.js");
    let inventoried = false;
    inventoryRead.impl = async (...args) => {
      const inventory = await actual.inventoryArtifactInScope(...args);
      inventoried = true;
      return inventory;
    };
    let reported = 0;
    createdReaders.wrap = (source) => {
      const entries = source.entries.bind(source);
      source.entries = (signal, options) => {
        if (inventoried) {
          reported += 1;
          options?.onCoverage?.({ status: "unknown", limitations: [opaque] });
        }
        return entries(signal, options);
      };
      return source;
    };
    try {
      const scanned = await inspect(root);
      expect(reported).toBeGreaterThan(0);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContain(opaque);
    } finally {
      inventoryRead.impl = undefined;
      createdReaders.wrap = undefined;
    }
  });
});

describe("ReleaseExposureReader unexpanded packages", () => {
  it("counts over-allowance package members as readable and only the script as skipped text", async () => {
    const root = await bundled([
      {
        path: "Large.bin",
        bytes: Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1),
      },
      {
        path: "large.js",
        bytes: Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
      },
    ]);
    const scanned = await inspect(root);
    expect(scanned.extractable).toMatchObject({
      readable_members: 2,
      unreadable_members: 0,
    });
    expect(scanned.text_members.skipped).toBe(1);
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "text members", count: 1 }),
    );
  });

  it("attributes unexpanded package text, source maps and debug records to their host", async () => {
    const binaries = [
      { name: "Small.dll", pdbPath: "C:\\build\\small.pdb" },
      { name: "payload.json", pdbPath: "C:\\build\\payload.pdb" },
    ];
    const root = await bundled([
      { path: "notes.txt", bytes: Buffer.from("plain\n") },
      { path: "plain.json", bytes: Buffer.from('{"plain":true}') },
      { path: "app.js.map", bytes: embeddedSourceMap() },
      { path: "App.pdb", bytes: Buffer.from("x") },
      ...binaries.map(({ name, pdbPath }) => ({
        path: name,
        bytes: pe(0x8664, 64, 0x0002, false, { pdbPath }),
      })),
    ]);
    const scanned = await inspect(root);
    const host = join(root, "app.dll");
    expect(scanned.native_images.map(({ path }) => path)).toEqual([host]);
    expect(scanned.textLocations).toEqual([
      `${host}/notes.txt`,
      `${host}/plain.json`,
      `${host}/app.js.map`,
      `${host}/App.pdb`,
    ]);
    expect(scanned.text_members).toMatchObject({ skipped: 0 });
    expect(scanned.source_maps.embedded_paths).toEqual([`${host}/app.js.map`]);
    expect(scanned.extractable.samples).toContain(`${host}/notes.txt`);
    expect(scanned.debug_companions.paths).toEqual([`${host}/App.pdb`]);
    expect(scanned.pdb).toMatchObject({
      examined: 3,
      failed: 0,
      paths: binaries.map(({ pdbPath }) => pdbPath),
      image_paths: binaries.map(({ name }) => `${host}/${name}`),
    });
  });

  it("leaves a PE too large to read undecided instead of absent", async () => {
    const image = Buffer.concat([
      pe(0x8664, 64, 0x0002, false, { pdbPath: "C:\\build\\app.pdb" }),
      Buffer.alloc(MAX_RELEASE_EXPOSURE_PACKAGED_PE_BYTES),
    ]);
    const root = await bundled([{ path: "Large.dll", bytes: image }]);
    const scanned = await inspect(root);
    expect(scanned.pdb.failed).toBe(1);
    expect(scanned.pdb.paths).toEqual([]);
    expect(scanned.limitations.join("\n")).toContain("Large.dll");
    expect(scanned.extractable.unreadable_members).toBe(0);
  });

  it("reads CodeView when a compressed PE exceeds only the embedded-probe allowance", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-pe-dual-allowance-",
    );
    const host = join(root, "app.dll");
    const pdbPath = "C:\\build\\bounded.pdb";
    const raw = Buffer.concat([
      pe(0x8664, 64, 0x0002, false, { pdbPath }),
      Buffer.alloc(8192),
    ]);
    const maxFileBytes = 4096;
    const bundle = dotnetBundleFixture([
      { path: "bounded.dll", bytes: raw, compressed: true },
    ]).bytes;
    expect(bundle.length).toBeLessThan(maxFileBytes);
    await writeFile(host, bundle);
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: root, max_file_bytes: maxFileBytes },
        undefined,
        ignoreText,
      );
      if (!result.ok) throw result.error;
      expect(result.value.coverage).toBe("unknown");
      expect(result.value.omitted).toContainEqual(
        expect.objectContaining({
          subject: "embedded package probes",
          count: 1,
        }),
      );
      expect(result.value.pdb).toMatchObject({
        examined: 2,
        failed: 0,
        paths: [pdbPath],
        image_paths: [`${host}/bounded.dll`],
      });
    } finally {
      await reader.close();
    }
  });

  it("keeps a packaged PE header beyond the probe unresolved", async () => {
    const original = pe(0x8664, 64, 0x0002, false, {
      pdbPath: "C:\\build\\delayed.pdb",
    });
    const image = Buffer.alloc(8192 + 512);
    original.copy(image);
    original.subarray(64, 512).copy(image, 8192);
    image.writeUInt32LE(8192, 60);
    const root = await bundled([{ path: "Delayed.dll", bytes: image }]);
    const scanned = await inspect(root);
    expect(scanned.pdb).toMatchObject({ failed: 1, paths: [] });
    expect(scanned.limitations.join("\n")).toContain("Delayed.dll");
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: PACKAGED_NATIVE_IMAGES, count: 1 }),
    );
    expect(scanned.coverage).toBe("unknown");
  });
});

describe("ReleaseExposureReader native members named as maps", () => {
  it("keeps a selected or listed native image named release.map out of map routing", async () => {
    const root = await createTestTempDirectory("rea-release-map-selected-");
    const elf = Buffer.alloc(80);
    writeMinimalElfHeader(elf);
    elf.write("not a map\n", 64);
    const file = join(root, "release.map");
    await writeFile(file, elf);
    for (const scanned of [await inspect(file), await inspect(root)]) {
      expect(scanned.native_images).toMatchObject([
        { path: file, format: "elf" },
      ]);
      expect(scanned.debug_companions.paths).toEqual([]);
      expect(scanned.source_maps).toMatchObject({
        embedded: 0,
        skipped: 0,
        unparsed: 0,
      });
      expect(debugCompanionsStatus(scanned)).toBe("not_observed");
    }
  });

  it("keeps a selected package executable named release.map out of map routing", async () => {
    const root = await createTestTempDirectory("rea-release-map-package-");
    const file = join(root, "release.map");
    await writeFile(
      file,
      python310Archive("elf", [
        {
          name: "notes",
          typeCode: "x",
          compress: false,
          payload: Buffer.from("plain\n"),
        },
      ]),
    );
    const scanned = await inspect(file);
    expect(scanned.native_images).toMatchObject([
      { path: file, format: "elf" },
    ]);
    expect(scanned.debug_companions.paths).toEqual([]);
    expect(debugCompanionsStatus(scanned)).toBe("not_observed");
  });

  it.each([
    ["a JavaScript map name", "payload.js.map"],
    ["a linker map name", "payload.map"],
  ])("reads a native member with %s by its bytes", async (_, name) => {
    const root = await createTestTempDirectory("rea-release-map-native-");
    const file = join(root, "app");
    await writeFile(
      file,
      python310Archive("elf", [
        {
          name,
          typeCode: "x",
          compress: true,
          payload: pe(0x8664, 64, 0x0002, false, {
            pdbPath: "C:\\build\\payload.pdb",
          }),
        },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.pdb).toMatchObject({
      examined: 1,
      failed: 0,
      paths: ["C:\\build\\payload.pdb"],
    });
    expect(scanned.pdb.image_paths).toEqual([`${file}/${name}`]);
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: PACKAGED_NATIVE_IMAGES, count: 1 }),
    );
    expect(scanned.source_maps.unparsed).toBe(0);
    expect(scanned.debug_companions.paths).toEqual([]);
  });

  it.each([
    [
      "a script's declared map",
      "loader.js",
      "//# sourceMappingURL=payload.dat\n",
    ],
    ["a page's script", "index.html", '<script src="payload.dat"></script>'],
  ])(
    "reads a native member named as %s by its bytes",
    async (_, name, text) => {
      const root = await bundled([
        { path: name, bytes: Buffer.from(text) },
        {
          path: "payload.dat",
          bytes: pe(0x8664, 64, 0x0002, false, {
            pdbPath: "C:\\build\\target.pdb",
          }),
        },
      ]);
      const scanned = await inspect(root);
      expect(scanned.pdb.paths).toContain("C:\\build\\target.pdb");
      expect(scanned.source_maps.skipped).toBe(0);
    },
  );

  it("reads short text that begins like a DOS header as text", async () => {
    const root = await bundled([
      { path: "note.txt", bytes: Buffer.from(`MZ${"a".repeat(80)}`) },
    ]);
    const scanned = await inspect(root);
    expect(scanned.textLocations).toEqual([
      `${join(root, "app.dll")}/note.txt`,
    ]);
    expect(scanned.pdb).toMatchObject({ failed: 0, paths: [] });
  });
});

it("retains distinct decoded and opaque paths from same-name compressed PE members", async () => {
  const root = await createTestTempDirectory("rea-release-duplicate-pe-");
  const paths = ["C:\\build\\first.pdb", "C:\\build\\second.pdb"];
  const opaque = ["433a5ce92e706462", "433a5cea2e706462"] as const;
  const firstOpaque = Buffer.from(opaque[0], "hex");
  const records = [
    { name: "other.dll", pdbPath: firstOpaque },
    ...[...paths, firstOpaque, firstOpaque, Buffer.from(opaque[1], "hex")].map(
      (pdbPath) => ({ name: "same.dll", pdbPath }),
    ),
  ];
  const file = join(root, "app");
  await writeFile(
    file,
    cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 310,
      members: records.map(({ name, pdbPath }) => ({
        name,
        typeCode: "b",
        compress: true,
        payload: Buffer.concat([
          pe(0x8664, 64, 0x0002, false, { pdbPath }),
          Buffer.alloc(4096),
        ]),
      })),
    }),
  );
  const scanned = await inspect(file);
  expect(scanned.pdb.paths).toEqual(paths);
  expect(scanned.pdb).toMatchObject({
    examined: 6,
    failed: 0,
    image_paths: ["other.dll", "same.dll"],
  });
  expect(scanned.pdb.path_bytes).toEqual([
    { image_path: "other.dll", bytes_hex: opaque[0], encoding: "unknown" },
    ...opaque.map((bytes_hex) => ({
      image_path: "same.dll",
      bytes_hex,
      encoding: "unknown",
    })),
  ]);
  expect(scanned.extractable).toMatchObject({
    readable_members: 6,
    unreadable_members: 0,
  });
});

describe("ReleaseExposureReader unexpanded package PE reads", () => {
  it.each(["payload.json", "payload.js.map"])(
    "keeps a nested ASAR named %s unknown",
    async (name) => {
      const inner = asarArchive([
        { name: "app.js.map", bytes: embeddedSourceMap() },
      ]);
      const root = await bundled([{ path: name, bytes: inner }]);
      const scanned = await inspect(root);
      expect(scanned.source_maps.embedded).toBe(0);
      expect(scanned.coverage).toBe("unknown");
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
      expect(scanned.limitations).toContain(
        `Nested package ${join(root, "app.dll")}/${name} was not expanded.`,
      );
    },
  );

  it("omits a packaged native image from the language readers visibly", async () => {
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    const root = await bundled([{ path: "libnative.so", bytes: elf }]);
    const scanned = await inspect(root);
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({
        subject: PACKAGED_NATIVE_IMAGES,
        count: 1,
      }),
    );
    expect(scanned.native_images.map((image) => image.path)).toEqual([
      join(root, "app.dll"),
    ]);
  });

  it("leaves member coverage unknown when a packaged native image cannot be read", async () => {
    const root = await createTestTempDirectory("rea-release-unread-native-");
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "native.node", bytes: elf }]),
    );
    const wrappedReaders = new WeakMap<ArtifactReader, ArtifactReader>();
    const wrapAsarReader = (reader: ArtifactReader): ArtifactReader => {
      const existing = wrappedReaders.get(reader);
      if (existing !== undefined) return existing;
      const open = reader.open.bind(reader);
      reader.open = (entry, signal) =>
        entry.path.endsWith("native.node")
          ? Promise.reject(new Error("member read failed"))
          : open(entry, signal);
      wrappedReaders.set(reader, reader);
      return reader;
    };
    inventoryMemberWrap.wrap = (members) => ({
      ...members,
      entryForOccurrence: (occurrenceId) => {
        const bound = members.entryForOccurrence(occurrenceId);
        if (bound === undefined) return undefined;
        return { reader: wrapAsarReader(bound.reader), entry: bound.entry };
      },
    });
    createdReaders.wrap = (reader, path) =>
      path === join(root, "app.asar") ? wrapAsarReader(reader) : reader;
    try {
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContain(
        "Did not probe app.asar/native.node for an embedded package.",
      );
      expect(scanned.extractable.unreadable_members).toBe(1);
    } finally {
      inventoryMemberWrap.wrap = undefined;
      createdReaders.wrap = undefined;
    }
  });

  it("leaves member coverage unknown when an unclassified packaged member cannot be read", async () => {
    const root = await bundled([
      { path: "payload.bin", bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46]) },
    ]);
    createdReaders.wrap = (reader, path) => {
      if (!path.endsWith("app.dll")) return reader;
      const open = reader.open.bind(reader);
      reader.open = (entry, signal) =>
        entry.path.endsWith("payload.bin")
          ? Promise.reject(new Error("member read failed"))
          : open(entry, signal);
      return reader;
    };
    try {
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContain(
        `Could not read ${join(root, "app.dll")}/payload.bin to rule out a native image or package.`,
      );
    } finally {
      createdReaders.wrap = undefined;
    }
  });

  it("leaves member coverage unknown when a package cannot be listed", async () => {
    const root = await bundled([{ path: "app.js", bytes: Buffer.from("1") }]);
    createdReaders.wrap = (reader, path) => {
      if (path.endsWith("app.dll"))
        reader.entries = async function* () {
          yield* [];
          throw new Error("listing failed");
        };
      return reader;
    };
    try {
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.extractable.unreadable_members).toBeGreaterThan(0);
    } finally {
      createdReaders.wrap = undefined;
    }
  });
});

it("keeps encrypted text-named PyInstaller members unclassified", async () => {
  const root = await createTestTempDirectory("rea-encrypted-data-");
  const path = join(root, "app");
  await writeFile(
    path,
    cArchiveExecutable({
      layout: "2.1",
      pythonVersion: 309,
      members: [
        {
          name: "pyimod00_crypto_key",
          typeCode: "m",
          payload: Buffer.from("key"),
          compress: false,
        },
        storedPyzMember({
          magic: PYTHON_39_MAGIC,
          modules: [
            {
              name: "payload.json",
              typeCode: 2,
              body: Buffer.from("opaque"),
            },
          ],
        }),
      ],
    }),
  );
  const scanned = await inspect(path);
  expect(scanned.coverage).toBe("unknown");
  expect(scanned.extractable.unreadable_members).toBeGreaterThan(0);
});

describe("ReleaseExposureReader probed FAT identity", () => {
  const omittedNative = async (bytes: Buffer): Promise<number | undefined> => {
    const root = await bundled([{ path: "member.bin", bytes }]);
    const scanned = await inspect(root);
    return scanned.omitted.find(
      (item) => item.subject === PACKAGED_NATIVE_IMAGES,
    )?.count;
  };

  it("keeps a JVM class past the probe out of the packaged native images", async () => {
    const bytes = javaClassFile(MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES);
    expect(bytes.length).toBeGreaterThan(
      MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
    );
    await expect(omittedNative(bytes)).resolves.toBeUndefined();
  });

  it("counts a universal image whose slice headers sit past the probe", async () => {
    const slice = Buffer.alloc(64);
    slice.writeUInt32BE(0xcffaedfe, 0);
    const { bytes, slices } = universalMacho([
      { bytes: slice, cpuType: 0x0100000c, cpuSubtype: 0 },
    ]);
    expect(slices[0]?.offset).toBeGreaterThanOrEqual(
      MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
    );
    await expect(omittedNative(bytes)).resolves.toBe(1);
  });
});

describe("ReleaseExposureReader bounded listing and cleanup", () => {
  it("reports sibling close failure with the completed scan and retains its owner", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-sibling-close-",
    );
    const selected = join(root, "app.js");
    const companion = join(root, "app.pdb");
    await writeFile(selected, "const value = 1;");
    await writeFile(companion, "debug");
    const reader = new ReleaseExposureReader();
    directoryReads.closeHandles = [];
    directoryReads.failClose = true;
    try {
      const result = await reader.inspect(
        { path: selected },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(
        `directory beside the selected file: ${root}`,
      );
      expect(result.error.diagnostics?.primary_error).toMatchObject({
        details: {
          diagnostics: { scan: { debug_companions: { paths: [companion] } } },
        },
      });
      const handle = directoryReads.failedHandle;
      expect(handle).toBeDefined();
      await expect(reader.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
      directoryReads.failClose = false;
      await expect(reader.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
      expect(directoryReads.closeHandles).toEqual([handle]);
      expect(result.error.cleanupIncomplete).toBe(true);
    } finally {
      directoryReads.failClose = false;
      directoryReads.failedHandle = undefined;
      directoryReads.closeHandles = [];
      await reader.close().catch(() => undefined);
    }
  });

  it("applies the caller's byte ceiling to on-disk PE reads", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-ceiling-");
    await writeFile(
      join(root, "app.exe"),
      pe(0x8664, 64, 0x0002, false, { pdbPath: "C:\\build\\app.pdb" }),
    );
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: root, max_file_bytes: 64 },
        undefined,
        ignoreText,
      );
      if (!result.ok) throw result.error;
      expect(result.value.pdb).toMatchObject({ failed: 1, paths: [] });
      expect(result.value.coverage).toBe("unknown");
    } finally {
      await reader.close();
    }
  });

  it("stops reading a large parent directory at the sibling allowance", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-listing-");
    await Promise.all(
      Array.from({ length: 4100 }, (_, index) =>
        writeFile(join(root, `f${String(index)}.dat`), ""),
      ),
    );
    await writeFile(join(root, "app"), "selected");
    directoryReads.count = 0;
    const scanned = await inspect(join(root, "app"));
    expect(directoryReads.count).toBeLessThanOrEqual(4097);
    expect(scanned.debug_companions.skipped).toBe(1);
  });

  it.each([
    {
      name: "an embedded-package probe",
      selected: "lib.so",
      write: async (root: string) => {
        const elf = Buffer.alloc(64);
        writeMinimalElfHeader(elf);
        await writeFile(join(root, "lib.so"), elf);
      },
    },
    {
      name: "reading an oversized map prefix",
      selected: "bundle.map",
      write: async (root: string) => {
        await writeFile(
          join(root, "bundle.map"),
          Buffer.alloc(MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES + 1, 0x20),
        );
      },
    },
  ])(
    "reports and retains a descriptor whose close failed after $name",
    async ({ selected, write }) => {
      const root = await createTestTempDirectory("rea-release-exposure-fd-");
      await write(root);
      const actual = await vi.importActual<
        typeof import("./inventory/ArtifactInventory.js")
      >("./inventory/ArtifactInventory.js");
      inventoryRead.impl = async (...args) => {
        const inventory = await actual.inventoryArtifactInScope(...args);
        regularFiles.failClose = (path) => path.endsWith(selected);
        return inventory;
      };
      regularFiles.closes = 0;
      const reader = new ReleaseExposureReader();
      try {
        const result = await reader.inspect(
          { path: root },
          undefined,
          ignoreText,
        );
        if (result.ok) throw new Error("expected cleanup-incomplete failure");
        expect(result.error.cleanupIncomplete).toBe(true);
        expect(result.error.cleanupResources.join("\n")).toContain(selected);
        regularFiles.failUntil = regularFiles.closes + 1;
        await expect(reader.close()).rejects.toSatisfy(
          (error: unknown) =>
            (error as { cleanupResources?: readonly string[] }).cleanupResources
              ?.join("\n")
              .includes(selected) === true,
        );
        await reader.close();
      } finally {
        inventoryRead.impl = undefined;
        regularFiles.failClose = undefined;
        regularFiles.failUntil = 1;
        await reader.close().catch(() => undefined);
      }
    },
  );
});

describe("ReleaseExposureReader cleanup-bearing read failures", () => {
  const cleanupFailure = (
    reason: "limit" | "malformed",
    resource: string,
  ): ArtifactReaderFailure =>
    ArtifactReaderFailure.withCleanup(
      reason === "malformed"
        ? malformedArtifact("source-map", `${reason} failure: ${resource}`)
        : new ArtifactReaderFailure(reason, `${reason} failure: ${resource}`),
      { reason: "close failed", resources: [resource] },
    );

  it("preserves partial findings and the resource when a limited member fails cleanup", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-stop-");
    await writeFile(
      join(root, "a.js.map"),
      JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "" }),
    );
    const member = join(root, "z.map");
    await writeFile(member, "{}");
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      if (args[0] === member) throw cleanupFailure("limit", member);
      return (real as NonNullable<typeof real>)(...args);
    };
    const reader = new ReleaseExposureReader();
    const interrupted: ReleaseExposureScan[] = [];
    try {
      const result = await reader.inspect(
        { path: root },
        undefined,
        ignoreText,
        (scan) => interrupted.push(scan),
      );
      if (result.ok) throw new Error("expected cleanup-incomplete failure");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(member);
      expect(interrupted).toHaveLength(1);
      expect(interrupted[0]?.coverage).toBe("unknown");
      expect(interrupted[0]?.source_maps.without_sources).toBe(1);
      expect(interrupted[0]?.limitations[0]).toContain("unfinished cleanup");
    } finally {
      stableRead.impl = real;
      await reader.close();
    }
  });

  it("reports what it found before the scan was cancelled", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-cancel-");
    await writeFile(
      join(root, "a.js.map"),
      JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "" }),
    );
    await writeFile(join(root, "b.txt"), "first\n");
    await writeFile(join(root, "c.txt"), "second\n");
    const controller = new AbortController();
    const reader = new ReleaseExposureReader();
    const interrupted: ReleaseExposureScan[] = [];
    try {
      const result = await reader.inspect(
        { path: root },
        { signal: controller.signal },
        () => controller.abort(new Error("stop")),
        (scan) => interrupted.push(scan),
      );
      if (result.ok) throw new Error("expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(interrupted).toHaveLength(1);
      expect(interrupted[0]?.coverage).toBe("unknown");
      expect(interrupted[0]?.source_maps.without_sources).toBe(1);
      expect(interrupted[0]?.limitations[0]).toContain("cancelled");
    } finally {
      await reader.close();
    }
  });

  it("does not read cleanup-incomplete inventory as unknown coverage", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-inv-");
    const selected = join(root, "app");
    await writeFile(selected, "selected");
    inventoryRead.impl = () =>
      Promise.reject(cleanupFailure("malformed", selected));
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: selected },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("expected cleanup-incomplete failure");
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(result.error.cleanupResources).toContain(selected);
    } finally {
      inventoryRead.impl = undefined;
      await reader.close();
    }
  });
});

const embeddedSourceMap = (): Buffer => sourceMapFixture(PLANTED_SOURCE);

const asarArchive = (
  files: readonly { readonly name: string; readonly bytes: Buffer }[],
): Buffer => {
  let offset = 0;
  const table: Record<string, { size: number; offset: string }> = {};
  for (const { name, bytes } of files) {
    table[name] = { size: bytes.length, offset: String(offset) };
    offset += bytes.length;
  }
  return Buffer.concat([
    asarHeaderBytes(JSON.stringify({ files: table })),
    ...files.map(({ bytes }) => bytes),
  ]);
};

const sourceMapArchive = (): Buffer => {
  const map = embeddedSourceMap();
  const notes = Buffer.from(
    `-----BEGIN PRIVATE KEY-----\n${PLANTED_KEY}\n-----END PRIVATE KEY-----\n`,
  );
  return Buffer.concat([
    asarHeaderBytes(
      JSON.stringify({
        files: {
          dist: {
            files: {
              "app.js.map": { size: map.length, offset: "0" },
              "notes.txt": { size: notes.length, offset: String(map.length) },
            },
          },
        },
      }),
    ),
    map,
    notes,
  ]);
};

describe("ReleaseExposureReader same-name members", () => {
  it.each(["complete", "interrupted"] as const)(
    "keeps same-name member identity with %s archive listing",
    async (listing) => {
      const root = await createTestTempDirectory(
        "rea-release-duplicate-members-",
      );
      const file = join(root, "app");
      await writeFile(
        file,
        cArchiveExecutable({
          layout: "2.1",
          pythonVersion: 310,
          members: ["", "first body", "second body"].map((body) => ({
            name: "config.txt",
            typeCode: "x",
            compress: body !== "",
            payload: Buffer.from(body),
          })),
        }),
      );
      const reader = new ReleaseExposureReader();
      const texts: string[] = [];
      const inspect = () =>
        reader.inspect({ path: file }, undefined, (text) => {
          texts.push(text);
        });
      try {
        let shouldInterrupt = true;
        const result =
          listing === "complete"
            ? await inspect()
            : await withPostInventoryFallbackArchive(
                file,
                (source) => {
                  const entries = source.entries.bind(source);
                  source.entries = async function* (signal, options) {
                    for await (const entry of entries(signal, options)) {
                      yield entry;
                      if (shouldInterrupt && entry.path === "config.txt") {
                        shouldInterrupt = false;
                        throw new Error("interrupted archive listing");
                      }
                    }
                  };
                  return source;
                },
                inspect,
              );
        if (!result.ok) throw result.error;
        expect(texts).toEqual(
          listing === "complete"
            ? ["", "first body", "second body"]
            : ["", "second body"],
        );
        expect(result.value.coverage).toBe(
          listing === "complete" ? "complete" : "unknown",
        );
        expect(result.value.text_members).toMatchObject(
          listing === "complete"
            ? { scanned: 3, skipped: 0 }
            : { scanned: 2, skipped: 1 },
        );
      } finally {
        await reader.close();
      }
    },
  );
});

describe("ReleaseExposureReader member identity", () => {
  it.each([
    ["app.js", "debug.json", { embedded: 1, skipped: 0 }],
    ["z.js", "a.json", { embedded: 0, skipped: 1 }],
  ])(
    "follows %s to a differently named local map %s",
    async (script, map, expected) => {
      const root = await createTestTempDirectory("rea-release-named-map-");
      await writeFile(
        join(root, script),
        `const value = 1;\n//# sourceMappingURL=${map}\n`,
      );
      await writeFile(join(root, map), embeddedSourceMap());
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject(expected);
    },
  );

  it.each([
    ["app.js", { embedded: 0, unparsed: 1, skipped: 0 }],
    ["z.js", { embedded: 0, unparsed: 0, skipped: 1 }],
  ])(
    "keeps a malformed assets.map that %s declares unresolved",
    async (script, expected) => {
      const root = await createTestTempDirectory("rea-release-generic-map-");
      await writeFile(
        join(root, script),
        "const value = 1;\n//# sourceMappingURL=assets.map\n",
      );
      await writeFile(join(root, "assets.map"), "not a map\n");
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject(expected);
      expect(scanned.debug_companions.paths).toEqual([]);
    },
  );

  it("keeps an undeclared malformed assets.map a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-linker-map-");
    await writeFile(join(root, "assets.map"), "not a map\n");
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 0 });
    expect(scanned.debug_companions.paths).toHaveLength(1);
  });

  it("counts a declared map target that never ships as skipped", async () => {
    const root = await createTestTempDirectory("rea-release-missing-map-");
    await writeFile(
      join(root, "app.js"),
      "const value = 1;\n//# sourceMappingURL=debug.json\n",
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
  });

  it.for([
    ["file URL", "app.js", "debug.json", true],
    ["file URL", "z.js", "a.json", false],
    ["Windows absolute path", "app.js", "debug.json", true],
  ] as const)(
    "resolves a %s from %s to inventoried %s",
    async ([spelling, script, map, parsed], { skip }) => {
      const native = spelling === "Windows absolute path";
      if (native && process.platform !== "win32")
        skip("Windows path semantics");
      const root = await createTestTempDirectory("rea-release-file-url-map-");
      const target = join(root, map);
      const url = pathToFileURL(target);
      const reference = native ? url.pathname.slice(1) : url.href;
      await writeFile(
        join(root, script),
        "//# sourceMappingURL=" + reference + "\n",
      );
      await writeFile(target, embeddedSourceMap());
      expect((await inspect(root)).source_maps).toMatchObject(
        parsed
          ? { embedded: 1, embedded_paths: [target], skipped: 0 }
          : { embedded: 0, skipped: 1 },
      );
    },
  );

  it("keeps a shipped file: map outside the selected directory unexamined", async () => {
    const [root, outside] = await Promise.all([
      createTestTempDirectory("rea-release-file-url-gone-"),
      createTestTempDirectory("rea-release-file-url-out-"),
    ]);
    const map = join(outside, "debug.js.map");
    await writeFile(map, embeddedSourceMap());
    await writeFile(
      join(root, "app.js"),
      "const value = 1;\n//# sourceMappingURL=" +
        pathToFileURL(map).href +
        "\n",
    );
    expect((await inspect(root)).source_maps).toMatchObject({
      embedded: 0,
      skipped: 1,
    });
  });

  it("skips a malformed file: URL and ignores scheme-qualified remote maps", async () => {
    const root = await createTestTempDirectory("rea-release-file-url-bad-");
    await writeFile(
      join(root, "bad.js"),
      "const value = 1;\n//# sourceMappingURL=file:///release%2Fdebug.json\n",
    );
    await writeFile(
      join(root, "remote.js"),
      "const value = 2;\n//# sourceMappingURL=https://example.com/debug.json\n",
    );
    await writeFile(
      join(root, "short.js"),
      "//# sourceMappingURL=x:decoy.data\n",
    );
    if (process.platform !== "win32")
      await writeFile(join(root, "x:decoy.data"), embeddedSourceMap());
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
  });
});

const malformedLeaf = (mappings: string) => ({
  version: 3,
  sources: ["b.js"],
  names: [],
  mappings,
});

const debugCompanionsStatus = (scan: ReleaseExposureScan) =>
  assembleReleaseExposureReport(scan, {
    electron_family: "not_electron",
    fuse_images: [],
    go_images: [],
    rust_images: [],
    credential_markers: { hits: [], omitted_hits: 0 },
  }).checks.find((check) => check.id === "native.debug_companions")?.status;

const credentialMarkersStatus = (scan: ReleaseExposureScan) =>
  assembleReleaseExposureReport(scan, {
    electron_family: "not_electron",
    fuse_images: [],
    go_images: [],
    rust_images: [],
    credential_markers: { hits: [], omitted_hits: 0 },
  }).checks.find((check) => check.id === "text.credential_markers")?.status;

const sourceMapSourcesStatus = (scan: ReleaseExposureScan) =>
  assembleReleaseExposureReport(scan, {
    electron_family: "not_electron",
    fuse_images: [],
    go_images: [],
    rust_images: [],
    credential_markers: { hits: [], omitted_hits: 0 },
  }).checks.find((check) => check.id === "javascript.source_map_sources")
    ?.status;

const inspect = async (path: string, admission?: AsarHeaderAdmission) => {
  const reader = new ReleaseExposureReader(admission);
  try {
    const textLocations: string[] = [];
    const result = await reader.inspect({ path }, undefined, (_, location) => {
      textLocations.push(location);
    });
    if (!result.ok) throw result.error;
    return { ...result.value, textLocations };
  } finally {
    await reader.close();
  }
};

describe("ReleaseExposureReader inline map reads", () => {
  const map = emptyModuleSourceMap().toString("base64");

  const dataUrl = `data:application/json;base64,${map}`;

  it("finds inline maps in classic and module bodies and excludes inactive bodies", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    const withMap = (opening: string) =>
      `${opening}\nrun();\n//# sourceMappingURL=${dataUrl}\n</script>`;
    await writeFile(join(root, "app.js"), "run();\n");
    await writeFile(join(root, "classic.html"), withMap("<script>"));
    await writeFile(
      join(root, "module.html"),
      withMap('<script type="module">'),
    );
    await writeFile(
      join(root, "inactive.html"),
      withMap('<script type="application/json">') +
        withMap('<script src="app.js?v=1">') +
        '<script src="https://cdn.example/lib"></script>' +
        '<script type="text/plain" src="notes"></script>',
    );

    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 2,
      embedded_paths: [join(root, "classic.html"), join(root, "module.html")],
      skipped: 0,
    });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("reads an inline map in an HTML member of an ASAR", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    const path = join(root, "app.asar");
    await writeFile(
      path,
      asarArchive([
        {
          name: "index.html",
          bytes: Buffer.from(
            `<script>//# sourceMappingURL=${dataUrl}\n</script>`,
          ),
        },
      ]),
    );
    expect(sourceMapSourcesStatus(await inspect(path))).toBe("exposed");
  });

  it("keeps HTML map coverage unknown for scripts it did not read", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    const path = join(root, "index.html");
    await writeFile(
      path,
      "<script>x</script>".repeat(HTML_INLINE_SCRIPT_LOCATION_LIMIT + 2),
    );
    const past = await inspect(path);
    expect(past.source_maps.skipped).toBe(2);
    expect(sourceMapSourcesStatus(past)).toBe("unknown");
    await writeFile(
      path,
      Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
    );
    expect((await inspect(path)).source_maps.skipped).toBe(1);
  });

  const bunExecutable = (sourcemap: Buffer): Buffer =>
    elfBunSection(
      bunPrefixedPayload(
        bunModuleGraphPayload({
          modules: [
            {
              name: "/$bunfs/root/main.js",
              contents: Buffer.from("run();\n"),
              sourcemap,
            },
          ],
        }),
      ),
    );

  it.each([
    ["a selected executable", (root: string) => join(root, "server")],
    ["an executable in a directory", (root: string) => root],
  ])("reads a Bun sourcemap region in %s", async (_, selected) => {
    const root = await createTestTempDirectory("rea-release-exposure-bun-");
    await writeFile(
      join(root, "server"),
      bunExecutable(Buffer.from(map, "base64")),
    );
    const scanned = await inspect(selected(root));
    expect(scanned.source_maps).toMatchObject({ embedded: 1, unparsed: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("keeps a binary Bun sourcemap region unresolved instead of a companion", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-bun-");
    await writeFile(
      join(root, "server"),
      bunExecutable(Buffer.from([1, 0, 0, 0, 0xff, 0xfe, 0, 0])),
    );
    const scanned = await inspect(join(root, "server"));
    expect(scanned.source_maps.unparsed).toBe(1);
    expect(scanned.debug_companions.paths).toEqual([]);
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("reads a percent-escaped base64 inline map", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-map-");
    const escaped = `%${map.charCodeAt(0).toString(16)}${map.slice(1)}`;
    await writeFile(
      join(root, "app.js"),
      `//# sourceMappingURL=data:application/json;base64,${escaped}\n`,
    );
    const { source_maps: maps } = await inspect(root);
    expect(maps.embedded).toBe(1);
    expect(maps.unparsed).toBe(0);
  });

  it("reads the inline map of an extensionless SEA entry in a directory", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-map-");
    await writeFile(
      join(root, "app"),
      nodeSeaElf({
        codePath: "entry",
        main: `//# sourceMappingURL=data:application/json;base64,${map}\n`,
      }),
    );
    expect((await inspect(root)).source_maps.embedded).toBe(1);
  });

  it("reads a SEA entry named .map as JavaScript, not as a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-map-");
    await writeFile(
      join(root, "app"),
      nodeSeaElf({
        codePath: "boot.map",
        main: `//# sourceMappingURL=data:application/json;base64,${map}\n`,
      }),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(1);
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
  });
});

describe("ReleaseExposureReader HTML base href script order", () => {
  it("resolves each extensionless script against the base href in effect for it", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-html-base-",
    );
    const map = emptyModuleSourceMap().toString("base64");
    const dataUrl = `data:application/json;base64,${map}`;
    const script = `run();\n//# sourceMappingURL=${dataUrl}\n`;
    await writeFile(
      join(root, "a.html"),
      '<script src="before"></script><base href="./assets/"><script src="after"></script>',
    );
    await writeFile(join(root, "before"), script);
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets", "after"), script);
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 2,
      embedded_paths: [join(root, "assets", "after"), join(root, "before")],
      skipped: 0,
    });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });
});

describe("ReleaseExposureReader Bun module loaders", () => {
  const inlineMap = emptyModuleSourceMap().toString("base64");

  it.each([
    ["js", 1, "exposed"],
    ["text", 13, "not_observed"],
  ] as const)(
    "reads an extensionless Bun module with the %s loader by its loader",
    async (_, loader, status) => {
      const root = await createTestTempDirectory("rea-release-exposure-bun-");
      await writeFile(
        join(root, "server"),
        elfBunSection(
          bunPrefixedPayload(
            bunModuleGraphPayload({
              modules: [
                {
                  name: "/$bunfs/root/release",
                  loader,
                  contents: Buffer.from(
                    `run();\n//# sourceMappingURL=data:application/json;base64,${inlineMap}\n`,
                  ),
                },
              ],
            }),
          ),
        ),
      );
      expect(sourceMapSourcesStatus(await inspect(root))).toBe(status);
    },
  );
});

describe("ReleaseExposureReader byte-order-marked maps", () => {
  it.each([
    ["utf-16le", [0xff, 0xfe]],
    ["utf-16be", [0xfe, 0xff]],
  ] as const)(
    "reads a generic map marked %s as a source map",
    async (encoding, mark) => {
      const root = await createTestTempDirectory("rea-release-exposure-bom-");
      const json = JSON.stringify({
        version: 3,
        sources: ["src/app.ts"],
        sourcesContent: ["export {};"],
        mappings: "",
      });
      const body = Buffer.from(json, "utf16le");
      if (encoding === "utf-16be") body.swap16();
      await writeFile(
        join(root, "symbols.map"),
        Buffer.concat([Buffer.from(mark), body]),
      );
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, unparsed: 0 });
      expect(scanned.debug_companions.paths).toEqual([]);
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );
});

describe("ReleaseExposureReader text-named scripts past the allowance", () => {
  it("keeps coverage unknown for a text-named script past the spent text allowance", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-shebang-");
    const members =
      MAX_RELEASE_EXPOSURE_TEXT_BYTES / MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES;
    for (let index = 0; index < members; index += 1)
      await writeFile(
        join(root, `a${String(index)}.txt`),
        Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES, 0x20),
      );
    await writeFile(
      join(root, "z-runner.txt"),
      `#!/usr/bin/env node\nrun();\n//# sourceMappingURL=data:application/json;base64,${embeddedSourceMap().toString("base64")}\n`,
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it.each([1, 2])(
    "keeps coverage unknown for a text-named script with %i allowance bytes left",
    async (left) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-shebang-",
      );
      const members =
        MAX_RELEASE_EXPOSURE_TEXT_BYTES /
        MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES;
      for (let index = 0; index < members; index += 1)
        await writeFile(
          join(root, `a${String(index)}.txt`),
          Buffer.alloc(
            MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES -
              (index === members - 1 ? left : 0),
            0x20,
          ),
        );
      await writeFile(
        join(root, "z-runner.txt"),
        `#!/usr/bin/env node\nrun();\n//# sourceMappingURL=data:application/json;base64,${embeddedSourceMap().toString("base64")}\n`,
      );
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    },
  );
});

describe("ReleaseExposureReader Node shebang scripts", () => {
  const dataUrl = `data:application/json;base64,${emptyModuleSourceMap().toString("base64")}`;

  const script = (shebang: string): string =>
    `${shebang}\nrun();\n//# sourceMappingURL=${dataUrl}\n`;

  const shebangRoot = async (): Promise<string> =>
    createTestTempDirectory("rea-release-exposure-shebang-");

  it.each([
    ["#!/usr/bin/env node"],
    ["#!/usr/bin/env node\r"],
    ["#!/usr/bin/env -S node --no-warnings"],
    ["#!/usr/bin/env -S -S 'node --no-warnings'"],
    ["#!/usr/bin/env -S --split-string 'node --no-warnings'"],
    ["#!/usr/bin/env -S -S '-u NODE_OPTIONS' node"],
    ["#!/usr/bin/env -S -S 'MODE=production' node"],
    ["#!/usr/bin/env -S -S 'LABEL=${REA_AUDIT_LABEL} node --version'"],
    ["#!/usr/bin/env -S -u NODE_OPTIONS node"],
    ["#!/usr/bin/env -u NODE_OPTIONS node"],
    ["#!/usr/bin/env -C /srv/app node"],
    ["#!/usr/bin/env -Snode --no-warnings"],
    ["#!/usr/bin/env --unset NODE_OPTIONS -- node"],
    ["#!/usr/bin/env -S -- MODE=production node"],
    ["#!/usr/bin/env -S NODE_OPTIONS='--conditions development' node"],
    ['#!/usr/bin/env -S NODE_OPTIONS="--conditions development" node'],
    ["#!/usr/bin/env -S\tNODE_OPTIONS='a\tb' \"node\" --no-warnings"],
    ['#!/usr/bin/env -S MODE="a\\_b" node # launcher'],
    ["#!/usr/local/bin/node --no-warnings"],
    ["#! /usr/bin/nodejs"],
  ])("reads the map of %j in a directory", async (shebang) => {
    const root = await shebangRoot();
    await writeFile(join(root, "runner"), script(shebang));
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("reads the map of a selected file", async () => {
    const path = join(await shebangRoot(), "runner");
    await writeFile(path, script("#!/usr/bin/env node"));
    expect(sourceMapSourcesStatus(await inspect(path))).toBe("exposed");
  });

  it.each(["runner.txt", "runner.md"])(
    "reads the map of a selected text file %s",
    async (name) => {
      const path = join(await shebangRoot(), name);
      await writeFile(path, script("#!/usr/bin/env node"));
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );

  it("reads the map of a text file in a directory", async () => {
    const root = await shebangRoot();
    await writeFile(join(root, "runner.txt"), script("#!/usr/bin/env node"));
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it.each(["app.js.map", "debug.map"])(
    "keeps a sibling %s a selected file declares unknown",
    async (map) => {
      const root = await shebangRoot();
      const path = join(root, "runner");
      await writeFile(
        path,
        `#!/usr/bin/env node\nrun();\n//# sourceMappingURL=${map}\n`,
      );
      await writeFile(join(root, map), embeddedSourceMap());
      const scanned = await inspect(path);
      expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    },
  );

  it("reads the map of an ASAR member", async () => {
    const path = join(await shebangRoot(), "app.asar");
    await writeFile(
      path,
      asarArchive([
        {
          name: "runner",
          bytes: Buffer.from(script("#!/usr/bin/env node")),
        },
      ]),
    );
    expect(sourceMapSourcesStatus(await inspect(path))).toBe("exposed");
  });

  it("keeps coverage unknown for a script past the text allowance", async () => {
    const root = await shebangRoot();
    await writeFile(
      join(root, "runner"),
      `${script("#!/usr/bin/env node")}${" ".repeat(
        MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES,
      )}`,
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("keeps coverage unknown for a launcher past the spent text allowance", async () => {
    const root = await shebangRoot();
    const members =
      MAX_RELEASE_EXPOSURE_TEXT_BYTES / MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES;
    for (let index = 0; index < members; index += 1)
      await writeFile(
        join(root, `a${String(index)}.txt`),
        Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES, 0x20),
      );
    await writeFile(join(root, "z-runner"), script("#!/usr/bin/env node"));
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("keeps coverage unknown for a script that does not decode", async () => {
    const root = await shebangRoot();
    await writeFile(
      join(root, "runner"),
      Buffer.concat([
        Buffer.from("#!/usr/bin/env node\n"),
        Buffer.from(script("").repeat(2), "utf16le"),
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("does not count a shebang script an HTML file loads later as unread", async () => {
    const root = await shebangRoot();
    await writeFile(join(root, "app"), script("#!/usr/bin/env node"));
    await writeFile(join(root, "index.html"), '<script src="app"></script>');
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it.each([
    ["#!/bin/sh"],
    ["#!/usr/bin/env python3"],
    ["#!/usr/bin/env nodemon"],
    ["#!/opt/node/bin/python3 node"],
    ["#!/usr/bin/env -S LABEL='a node b' deno"],
    ["#!/usr/bin/env -S -S 'deno run' node"],
    ["#!/usr/bin/env -S --split-string= 'node --version'"],
    ["#!/usr/bin/env -S MODE=a\\_deno node"],
    ["#!/usr/bin/env -S MODE='unterminated node"],
  ])("does not read %j as JavaScript", async (shebang) => {
    const root = await shebangRoot();
    await writeFile(join(root, "runner"), script(shebang));
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 0 });
  });
});

it.each([
  ["#!/usr/bin/env -S -ia custom node", 1],
  ["#!/usr/bin/env -S -iacustom node", 1],
  ["#!/usr/bin/env -S -a custom node", 1],
  ["#!/usr/bin/env -S --argv0 custom node", 1],
  ["#!/usr/bin/env -S --argv0=custom node", 1],
  ["#!/usr/bin/env -S -ia node deno", 0],
  ["#!/usr/bin/env -S -iu NODE_OPTIONS node", 1],
  ["#!/usr/bin/env -S -iuNODE_OPTIONS node", 1],
  ["#!/usr/bin/env -S -iC /srv/app node", 1],
  ["#!/usr/bin/env -S -iC/srv/app node", 1],
  ["#!/usr/bin/env -S -u -v node", 1],
  ["#!/usr/bin/env -S MODE=production -i node", 0],
  ["#!/usr/bin/env -S MODE=production -u NODE_OPTIONS node", 0],
  ["#!/usr/bin/env -S MODE=production -- node", 0],
  ["#!/usr/bin/env -S -iu node deno", 0],
] as const)(
  "classifies env option ownership in %j",
  async (shebang, embedded) => {
    const root = await createTestTempDirectory("rea-release-env-operands-");
    const map = embeddedSourceMap().toString("base64");
    await writeFile(
      join(root, "runner"),
      `${shebang}\nrun();\n//# sourceMappingURL=data:application/json;base64,${map}\n`,
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe(
      embedded === 1 ? "exposed" : "not_observed",
    );
  },
);

describe("ReleaseExposureReader env -S interpreter expansion", () => {
  const script = (shebang: string): string =>
    `${shebang}\nrun();\n//# sourceMappingURL=data:application/json;base64,${embeddedSourceMap().toString("base64")}\n`;

  const shebangRoot = async (): Promise<string> =>
    createTestTempDirectory("rea-release-exposure-shebang-");

  it.each([
    ["#!/usr/bin/env -S ${NODE_BIN}"],
    ['#!/usr/bin/env -S "${NODE_BIN}" --no-warnings'],
    ['#!/usr/bin/env -S -S "LABEL=${REA_AUDIT_LABEL} node --version"'],
    [
      '#!/usr/bin/env -S --split-string="LABEL=${REA_AUDIT_LABEL} node --version"',
    ],
    ["#!/usr/bin/env -S -S \"'${NODE_BIN}'\""],
    ["#!/usr/bin/env -S MODE=production /opt/${RUNTIME}"],
  ])("leaves the maps of %j unassessed", async (shebang) => {
    const root = await shebangRoot();
    await writeFile(join(root, "runner"), script(shebang));
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it.each([
    ["#!/usr/bin/env -S '${NODE_BIN}'"],
    ["#!/usr/bin/env -S \\${NODE_BIN}"],
    ["#!/usr/bin/env -S ${RUNTIME_DIR}/bin/deno"],
  ])(
    "does not read the literal or resolved program of %j as Node",
    async (shebang) => {
      const root = await shebangRoot();
      await writeFile(join(root, "runner"), script(shebang));
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 0 });
    },
  );
});

describe("ReleaseExposureReader unreadable launchers", () => {
  it("keeps coverage unknown for an extensionless launcher that cannot be read", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-shebang-");
    await writeFile(
      join(root, "runner"),
      "#!/usr/bin/env node\nrun();\n//# sourceMappingURL=runner.js.map\n",
    );
    const real = stableRead.impl;
    stableRead.impl = async (...args) => {
      if (String(args[0]).endsWith("runner"))
        throw new Error("unreadable member");
      if (real === undefined) throw new Error("missing stable read");
      return real(...args);
    };
    try {
      const scanned = await inspect(root);
      expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    } finally {
      stableRead.impl = real;
    }
  });
});

describe("ReleaseExposureReader Node shebang .map scripts", () => {
  it("counts Node-shebang map reads against the map allowance", async () => {
    const root = await createTestTempDirectory(
      "rea-release-shebang-map-budget-",
    );
    for (let i = 0; i < MAX_RELEASE_EXPOSURE_SOURCE_MAPS; i += 1)
      await writeFile(
        join(root, `${String(i).padStart(3, "0")}.map`),
        "#!/usr/bin/env node\nrun();\n",
      );
    await writeFile(join(root, "zzz.js.map"), embeddedSourceMap());
    const scanned = await inspect(root);
    expect(scanned.source_maps.skipped).toBeGreaterThan(0);
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  const mapUrl = `data:application/json;base64,${embeddedSourceMap().toString(
    "base64",
  )}`;

  it.each([true, false])(
    "reads the inline map of a runner.map, selected: %s",
    async (selected) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-shebang-map-",
      );
      const path = join(root, "runner.map");
      await writeFile(
        path,
        `#!/usr/bin/env node\nrun();\n//# sourceMappingURL=${mapUrl}\n`,
      );
      const scanned = await inspect(selected ? path : root);
      expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
      expect(scanned.debug_companions.paths).toEqual([]);
      expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    },
  );

  it.each([true, false])(
    "leaves a runner.map whose env -S program is a variable unassessed, selected: %s",
    async (selected) => {
      const root = await createTestTempDirectory(
        "rea-release-exposure-shebang-map-",
      );
      const path = join(root, "runner.map");
      await writeFile(
        path,
        `#!/usr/bin/env -S \${NODE_BIN}\nrun();\n//# sourceMappingURL=${mapUrl}\n`,
      );
      const scanned = await inspect(selected ? path : root);
      expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
      expect(scanned.debug_companions.paths).toEqual([]);
      expect(scanned.debug_companions.skipped).toBe(1);
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    },
  );

  it("leaves the credential markers of an oversized runner.map whose env -S program is a variable unknown", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-shebang-map-",
    );
    const map = Buffer.alloc(MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES + 1, 0x20);
    map.write("#!/usr/bin/env -S ${NODE_BIN}\nrun();\n");
    await writeFile(join(root, "runner.map"), map);
    await writeFile(join(root, "notes.txt"), "plain text\n");
    const scanned = await inspect(root);
    expect(scanned.text_members.skipped).toBe(1);
    expect(credentialMarkersStatus(scanned)).toBe("unknown");
  });
});

describe("ReleaseExposureReader resource admission", () => {
  it.each([
    { selection: "file", action: "close" },
    { selection: "directory", action: "close" },
    { selection: "file", action: "cancel", reason: null },
    {
      selection: "directory",
      action: "cancel",
      reason: { phase: "package close" },
    },
  ] as const)(
    "joins final package cleanup for $action during a $selection audit",
    async (scenario) => {
      const root = await createTestTempDirectory("rea-release-exposure-scope-");
      const archive = join(root, "app.asar");
      await writeFile(
        archive,
        asarArchive([{ name: "notes.txt", bytes: Buffer.from("notes") }]),
      );
      const reader = new ReleaseExposureReader();
      const cleanup = phaseGate();
      let released = false;
      const controller = new AbortController();
      const interrupted: ReleaseExposureScan[] = [];
      await withPostInventoryArchive(
        archive,
        (source) => {
          const close = source.close.bind(source);
          source.close = async () => {
            await cleanup.hold();
            await close();
            released = true;
          };
          return source;
        },
        async () => {
          const path = scenario.selection === "file" ? archive : root;
          const audit = reader.inspect(
            { path },
            { signal: controller.signal },
            ignoreText,
            (scan) => interrupted.push(scan),
          );
          try {
            await cleanup.reached(audit, "package reader close");
            if (scenario.action === "cancel") controller.abort(scenario.reason);
            const pending =
              scenario.action === "close" ? reader.close() : audit;
            expect(
              await Promise.race([
                pending.then(() => true),
                setImmediate(false),
              ]),
            ).toBe(false);
            cleanup.release();
            await pending;
            const result = await audit;
            expect(released).toBe(true);
            if (scenario.action === "cancel") {
              if (result.ok)
                throw new Error(
                  "Audit succeeded after caller cancellation during close",
                );
              expect(result.error).toBeInstanceOf(AnalysisCancelledError);
              expect(result.error.cause).toBe(scenario.reason);
              expect(interrupted).toMatchObject([
                { coverage: "complete", text_members: { scanned: 1 } },
              ]);
            } else {
              if (!result.ok) throw result.error;
              expect(result.value.text_members.scanned).toBe(1);
              expect(interrupted).toEqual([]);
            }
          } finally {
            cleanup.release();
            await audit;
            await reader.close();
          }
        },
      );
    },
  );
});

describe("ReleaseExposureReader map target allowance", () => {
  it("keeps a map past the target allowance unassessed", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-maps-");
    const folder = join(
      root,
      ...Array.from({ length: 4 }, () => "d".repeat(200)),
    );
    await mkdir(folder, { recursive: true });
    const declarations = Array.from(
      { length: Math.ceil(MAX_RELEASE_EXPOSURE_MAP_TARGET_BYTES / 800) + 1 },
      (_, index) => `//# sourceMappingURL=m${String(index)}`,
    );
    await writeFile(
      join(folder, "a.js"),
      `${declarations.join("\n")}\n//# sourceMappingURL=z\n`,
    );
    await writeFile(
      join(folder, "z"),
      JSON.stringify({
        version: 3,
        sources: ["s.ts"],
        sourcesContent: ["x"],
        mappings: "",
      }),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps.embedded).toBe(0);
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("does not read a .map past the target allowance as a linker map", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-maps-");
    const folder = join(
      root,
      ...Array.from({ length: 4 }, () => "d".repeat(200)),
    );
    await mkdir(folder, { recursive: true });
    const declarations = Array.from(
      { length: Math.ceil(MAX_RELEASE_EXPOSURE_MAP_TARGET_BYTES / 800) + 1 },
      (_, index) => `//# sourceMappingURL=m${String(index)}`,
    );
    await writeFile(
      join(folder, "a.js"),
      `${declarations.join("\n")}\n//# sourceMappingURL=z.map\n`,
    );
    await writeFile(join(folder, "z.map"), "not a map\n");
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toEqual([]);
    expect(scanned.debug_companions.skipped).toBeGreaterThan(0);
    expect(debugCompanionsStatus(scanned)).toBe("unknown");
    expect(scanned.source_maps.skipped).toBeGreaterThan(0);
  });
});

describe("ReleaseExposureReader script roles over a .map name", () => {
  it("reads a .map script an HTML file loads as JavaScript", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    const map = emptyModuleSourceMap().toString("base64");
    await writeFile(
      join(root, "index.html"),
      '<script src="main.map"></script>',
    );
    await writeFile(
      join(root, "main.map"),
      `//# sourceMappingURL=data:application/json;base64,${map}\n`,
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
  });

  it("reads a UTF-16 .map script target from the text that recognized it", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    await writeFile(
      join(root, "index.html"),
      '<script src="main.map"></script>',
    );
    const map = Buffer.from(embeddedSourceMap().toString("utf8"), "utf16le");
    await writeFile(
      join(root, "main.map"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), map]),
    );

    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      embedded_paths: [join(root, "main.map")],
      unparsed: 0,
      skipped: 0,
    });
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
  });

  it("retracts a linker-map guess when a later page loads the .map as a script", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    await writeFile(join(root, "app.map"), "run();\n");
    await writeFile(
      join(root, "index.html"),
      '<script src="app.map"></script>',
    );
    const archive = join(
      await createTestTempDirectory("rea-release-exposure-html-"),
      "app.asar",
    );
    await writeFile(
      archive,
      asarArchive([
        { name: "app.map", bytes: Buffer.from("run();\n") },
        {
          name: "index.html",
          bytes: Buffer.from('<script src="app.map"></script>'),
        },
      ]),
    );
    for (const target of [root, archive]) {
      const scanned = await inspect(target);
      expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
      expect(scanned.source_maps.skipped).toBe(1);
      expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    }
  });
});

describe("ReleaseExposureReader HTML script references", () => {
  const inlineMap = `//${INLINE_MAP_PREFIX}${emptyModuleSourceMap().toString("base64")}\n`;

  const directory = async (
    files: Readonly<Record<string, string>>,
  ): Promise<string> => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    for (const [name, text] of Object.entries(files))
      await writeFile(join(root, name), text);
    return root;
  };

  it("reads an extensionless script an ASAR's HTML loads", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-html-");
    const path = join(root, "app.asar");
    await writeFile(
      path,
      asarArchive([
        {
          name: "index.html",
          bytes: Buffer.from('<script src="main"></script>'),
        },
        { name: "main", bytes: Buffer.from(inlineMap) },
      ]),
    );
    expect(sourceMapSourcesStatus(await inspect(path))).toBe("exposed");
  });

  it("resolves two pages' script URLs to the same extensionless member", async () => {
    const root = await directory({
      "a.html": '<base href="static/"><script src="main?v=1"></script>',
      "z.html": '<script src="static/main"></script>',
    });
    await mkdir(join(root, "static"));
    const script = join(root, "static", "main");
    await writeFile(script, inlineMap);

    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      embedded_paths: [script],
      skipped: 0,
    });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("finds inline maps only in the standalone SVG that contains a script", async () => {
    const root = await directory({
      "icon.svg":
        '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
      "screen.svg": `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script><![CDATA[\nrun();\n${inlineMap}]]></script></svg>`,
    });

    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({
      embedded: 1,
      embedded_paths: [join(root, "screen.svg")],
      skipped: 0,
    });
  });

  it("still reads a page another page loads as a script as HTML", async () => {
    const scanned = await inspect(
      await directory({
        "a.html": '<script src="z.html"></script>',
        "z.html": `<!doctype html><script>\nrun();\n${inlineMap}</script>`,
      }),
    );
    expect(scanned.source_maps.embedded).toBe(1);
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });

  it("keeps a .map script past the target allowance unassessed", async () => {
    const baseBytes = 64 * 1024;
    const references = Array.from(
      { length: MAX_RELEASE_EXPOSURE_SCRIPT_TARGET_BYTES / baseBytes + 1 },
      (_, index) => `<script src="s${String(index)}"></script>`,
    );
    const scanned = await inspect(
      await directory({
        "a.html": `<base href="/${"a".repeat(baseBytes)}/">${references.join("")}`,
        "b.html": '<script src="main.map"></script>',
        "main.map": inlineMap,
      }),
    );
    expect(scanned.source_maps).toMatchObject({
      embedded: 0,
      skipped: references.length + 2,
    });
    expect(debugCompanionsStatus(scanned)).toBe("unknown");
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("keeps coverage unknown for a script read before its HTML file", async () => {
    const scanned = await inspect(
      await directory({
        app: inlineMap,
        "index.html": '<script src="app"></script>',
      }),
    );
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it("keeps coverage unknown for a named script beside a selected HTML file", async () => {
    const page = '<script src="app.js"></script>';
    const root = await directory({ "app.js": inlineMap, "index.html": page });
    const scanned = await inspect(join(root, "index.html"));
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });

  it.each([
    ["a missing member", "main"],
    ["a path from a root the audit cannot place", "/main"],
    ["a scheme the audit cannot resolve", "app://./main"],
  ])("keeps coverage unknown for %s", async (_, src) => {
    const scanned = await inspect(
      await directory({ "index.html": `<script src="${src}"></script>` }),
    );
    expect(scanned.source_maps.skipped).toBe(1);
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
  });
});

describe("ReleaseExposureReader cumulative text allowance", () => {
  const MEMBERS_PAST_ALLOWANCE = 20;
  const MEMBERS_IN_ALLOWANCE =
    MAX_RELEASE_EXPOSURE_TEXT_BYTES / MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES;

  const packageRoot = async (bytes: Buffer): Promise<string> => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture([
        ...Array.from({ length: MEMBERS_PAST_ALLOWANCE }, (_, index) => ({
          path: `m${String(index)}.txt`,
          bytes,
          compressed: true,
        })),
        { path: "last.txt", bytes: Buffer.from("hello\n") },
      ]).bytes,
    );
    return root;
  };

  const inspectCountingOpens = async (
    root: string,
    open?: (entry: ArtifactEntry) => Readable | undefined,
  ) => {
    let opened = 0;
    createdReaders.wrap = (reader, path) => {
      if (path !== join(root, "app.dll")) return reader;
      const openEntry = reader.open.bind(reader);
      reader.open = (entry, signal) => {
        if (entry.path.startsWith("m")) opened += 1;
        const replaced = open?.(entry);
        return replaced === undefined
          ? openEntry(entry, signal)
          : Promise.resolve(replaced);
      };
      return reader;
    };
    try {
      return { scanned: await inspect(root), opened: () => opened };
    } finally {
      createdReaders.wrap = undefined;
    }
  };

  it("charges oversized package text reads to the allowance", async () => {
    const { scanned, opened } = await inspectCountingOpens(
      await packageRoot(
        Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
      ),
    );
    expect(opened()).toBeLessThanOrEqual(MEMBERS_IN_ALLOWANCE);
    expect(scanned.textLocations).toEqual([]);
    expect(scanned.text_members).toEqual({
      scanned: 0,
      skipped: MEMBERS_PAST_ALLOWANCE + 1,
    });
  });

  it("charges package text that did not decode to the allowance", async () => {
    const utf32 = Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES);
    Buffer.from([0xff, 0xfe, 0, 0]).copy(utf32);
    const { scanned, opened } = await inspectCountingOpens(
      await packageRoot(utf32),
    );
    expect(opened()).toBe(MEMBERS_IN_ALLOWANCE);
    expect(scanned.textLocations).toEqual([]);
  });

  it("charges the bytes of a package read that failed partway", async () => {
    const { scanned, opened } = await inspectCountingOpens(
      await packageRoot(Buffer.from("unread\n")),
      (entry) =>
        entry.path.startsWith("m")
          ? Readable.from(
              (function* (): Generator<Buffer> {
                yield Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES);
                throw new Error("damaged member");
              })(),
            )
          : undefined,
    );
    expect(opened()).toBe(MEMBERS_IN_ALLOWANCE);
    expect(scanned.textLocations).toEqual([]);
  });

  it("keeps an unclassified package member past the allowance unknown", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-text-");
    const inner = asarArchive([
      { name: "app.js.map", bytes: embeddedSourceMap() },
    ]);
    await writeFile(
      join(root, "app.dll"),
      dotnetBundleFixture([
        ...Array.from({ length: MEMBERS_PAST_ALLOWANCE }, (_, index) => ({
          path: `m${String(index)}.txt`,
          bytes: Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES, 0x20),
          compressed: true,
        })),
        { path: "payload.json", bytes: inner },
      ]).bytes,
    );
    const scanned = await inspect(root);
    expect(scanned.coverage).toBe("unknown");
    expect(sourceMapSourcesStatus(scanned)).toBe("unknown");
    expect(scanned.limitations).toContain(
      `Did not read ${join(root, "app.dll")}/payload.json past the text allowance to rule out a native image or package.`,
    );
  });

  it("charges only the probe for an oversized file on disk", async () => {
    const root = await createTestTempDirectory("rea-release-exposure-disk-");
    for (let index = 0; index < MEMBERS_PAST_ALLOWANCE; index += 1)
      await writeFile(
        join(root, `m${String(index)}.txt`),
        Buffer.alloc(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES + 1, 0x20),
      );
    await writeFile(join(root, "z.txt"), "hello\n");
    const scanned = await inspect(root);
    expect(scanned.textLocations).toEqual([join(root, "z.txt")]);
    expect(scanned.text_members).toEqual({
      scanned: 1,
      skipped: MEMBERS_PAST_ALLOWANCE,
    });
  });
});

describe("ReleaseExposureReader unfollowed map links", () => {
  const SCRIPT = "const value = 1;\n//# sourceMappingURL=app.js.map\n";
  const EMBEDDED_PAYLOAD = `const value = 1;\n//${INLINE_MAP_PREFIX}${Buffer.from(
    JSON.stringify({
      version: 3,
      sources: ["a.ts"],
      sourcesContent: ["const value = 1;"],
      mappings: "",
    }),
  ).toString("base64")}\n`;

  it.skipIf(process.platform === "win32")(
    "counts a map symlink in a directory as skipped once, declared or not",
    async () => {
      for (const script of ["const value = 1;\n", SCRIPT]) {
        const root = await createTestTempDirectory("rea-release-map-link-");
        await writeFile(join(root, "payload"), "not read\n");
        await writeFile(join(root, "app.js"), script);
        await symlink("payload", join(root, "app.js.map"));
        const scanned = await inspect(root);
        expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
        expect(scanned.omitted).toContainEqual(
          expect.objectContaining({ subject: "source maps", count: 1 }),
        );
      }
    },
  );

  it("counts a map link in an ASAR as skipped", async () => {
    const root = await createTestTempDirectory("rea-release-asar-map-link-");
    const archive = join(root, "app.asar");
    const payload = Buffer.from("not read\n");
    await writeFile(
      archive,
      Buffer.concat([
        asarHeaderBytes(
          JSON.stringify({
            files: {
              "app.js.map": { link: "payload" },
              payload: { size: payload.length, offset: "0" },
            },
          }),
        ),
        payload,
      ]),
    );
    const scanned = await inspect(archive);
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
    expect(scanned.omitted).toContainEqual(
      expect.objectContaining({ subject: "source maps", count: 1 }),
    );
  });

  it.skipIf(process.platform === "win32")(
    "counts a directory link whose name can hold a map directive as skipped",
    async () => {
      for (const name of ["app.js", "index.html", "screen.svg", "app.css"]) {
        const root = await createTestTempDirectory("rea-release-script-link-");
        await writeFile(join(root, "payload"), EMBEDDED_PAYLOAD);
        await symlink("payload", join(root, name));
        const scanned = await inspect(root);
        expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
        expect(scanned.omitted).toContainEqual(
          expect.objectContaining({ subject: "source maps", count: 1 }),
        );
      }
    },
  );

  it("counts a script link in an ASAR as skipped", async () => {
    const root = await createTestTempDirectory("rea-release-asar-script-link-");
    const archive = join(root, "app.asar");
    const payload = Buffer.from(EMBEDDED_PAYLOAD);
    await writeFile(
      archive,
      Buffer.concat([
        asarHeaderBytes(
          JSON.stringify({
            files: {
              "app.js": { link: "payload" },
              payload: { size: payload.length, offset: "0" },
            },
          }),
        ),
        payload,
      ]),
    );
    expect((await inspect(archive)).source_maps).toMatchObject({
      embedded: 0,
      skipped: 1,
    });
  });

  it.skipIf(process.platform === "win32")(
    "counts a script link once when a page or script also names it",
    async () => {
      for (const [name, page] of [
        ["a-link.svg", '<script src="a-link.svg"></script>'],
        ["z-link.svg", '<script src="z-link.svg"></script>'],
      ] as const) {
        const root = await createTestTempDirectory("rea-release-loaded-link-");
        await writeFile(join(root, "payload"), "not read\n");
        await writeFile(join(root, "m-index.html"), page);
        await symlink("payload", join(root, name));
        expect((await inspect(root)).source_maps.skipped).toBe(1);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a link that names no map out of the map counts",
    async () => {
      const root = await createTestTempDirectory("rea-release-other-link-");
      await writeFile(join(root, "payload"), "not read\n");
      await symlink("payload", join(root, "current"));
      expect((await inspect(root)).source_maps.skipped).toBe(0);
    },
  );
});

describe("ReleaseExposureReader packaged map identity", () => {
  it("keeps a malformed sibling map the selected script declares unresolved", async () => {
    const root = await createTestTempDirectory("rea-release-sibling-map-");
    await writeFile(
      join(root, "app.js"),
      "const value = 1;\n//# sourceMappingURL=assets.map\n",
    );
    await writeFile(join(root, "assets.map"), "not a map\n");
    const scanned = await inspect(join(root, "app.js"));
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
    expect(scanned.source_maps).toMatchObject({ embedded: 0, skipped: 1 });
  });

  it("keeps a named companion that a later script declares as its map", async () => {
    const root = await createTestTempDirectory("rea-release-named-companion-");
    await writeFile(join(root, "symbols.pdb"), "debug companion");
    await writeFile(
      join(root, "z.js"),
      "const value = 1;\n//# sourceMappingURL=symbols.pdb\n",
    );
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toEqual([
      expect.stringMatching(/symbols\.pdb$/u),
    ]);
  });

  it.each([
    ["app.js", { embedded: 0, unparsed: 1, skipped: 0 }],
    ["z.js", { embedded: 0, unparsed: 0, skipped: 1 }],
  ])(
    "keeps a packaged malformed assets.map that %s declares unresolved",
    async (script, expected) => {
      const root = await createTestTempDirectory("rea-release-packaged-map-");
      const archive = join(root, "app.asar");
      await writeFile(
        archive,
        asarArchive([
          {
            name: script,
            bytes: Buffer.from(
              "const value = 1;\n//# sourceMappingURL=assets.map\n",
            ),
          },
          { name: "assets.map", bytes: Buffer.from("not a map\n") },
        ]),
      );
      const scanned = await inspect(archive);
      expect(scanned.source_maps).toMatchObject(expected);
      expect(scanned.debug_companions.paths).toEqual([]);
    },
  );
});

it.for(
  ["map", "script"].flatMap((role) =>
    ["a", "z"].flatMap((order) =>
      [1, 2].map((declarations) => ({
        role,
        owner: `${order}.${role === "map" ? "js" : "html"}`,
        declarations,
      })),
    ),
  ),
)(
  "keeps a distinct normalized linker-map occurrence for $declarations $role declarations in $owner",
  async ({ role, owner, declarations }, context) => {
    const root = await createTestTempDirectory("rea-map-identities-");
    const first = "café.map";
    const second = "cafe\u0301.map";
    await writeFile(join(root, first), "linker map\n");
    await writeFile(join(root, second), "linker map\n");
    if ((await readdir(root)).length !== 2) {
      context.skip();
      return;
    }
    const declaration =
      role === "map"
        ? `//# ${"sourceMappingURL"}=${first}\n`
        : `<script src="${first}"></script>`;
    await writeFile(join(root, owner), declaration.repeat(declarations));
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toEqual([join(root, second)]);
  },
);

it.for(
  ["map", "script"].flatMap((firstRole) =>
    [false, true].map((otherSpelling) => ({ firstRole, otherSpelling })),
  ),
)(
  "retracts exact occurrences across callers, $firstRole first, other spelling: $otherSpelling",
  async ({ firstRole, otherSpelling }, context) => {
    const root = await createTestTempDirectory("rea-shared-map-identity-");
    const first = "café.map";
    const second = "cafe\u0301.map";
    await writeFile(join(root, first), "linker map\n");
    await writeFile(join(root, second), "linker map\n");
    if ((await readdir(root)).length !== 2) {
      context.skip();
      return;
    }
    await writeFile(
      join(root, firstRole === "map" ? "z.js" : "zz.js"),
      `//# ${"sourceMappingURL"}=${firstRole === "map" || !otherSpelling ? first : second}\n`,
    );
    await writeFile(
      join(root, firstRole === "script" ? "z.html" : "zz.html"),
      `<script src="${firstRole === "script" || !otherSpelling ? first : second}"></script>`,
    );
    const scanned = await inspect(root);
    expect(scanned.debug_companions.paths).toEqual(
      otherSpelling ? [] : [join(root, second)],
    );
  },
);

it.for([false, true])(
  "retracts an exact guess produced after an early script declaration (NFD script: %s)",
  async (nfdScript, context) => {
    const root = await createTestTempDirectory("rea-late-exact-map-guess-");
    const first = "café.map";
    const second = "cafe\u0301.map";
    await writeFile(join(root, first), "linker map\n");
    await writeFile(join(root, second), "linker map\n");
    if ((await readdir(root)).length !== 2) {
      context.skip();
      return;
    }
    const scriptTarget = nfdScript ? second : first;
    const otherTarget = nfdScript ? first : second;
    await writeFile(
      join(root, "a.html"),
      `<script src="${scriptTarget}"></script>`,
    );
    await writeFile(
      join(root, "b.js"),
      `//# ${"sourceMappingURL"}=${otherTarget}\n`,
    );
    await writeFile(
      join(root, "z.js"),
      `//# ${"sourceMappingURL"}=${scriptTarget}\n`,
    );
    const scanned = await inspect(root);
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
    expect(debugCompanionsStatus(scanned)).not.toBe("exposed");
    expect(scanned.source_maps.skipped).toBeGreaterThan(0);
  },
);

it("keeps a missing exact declaration unresolved when later guesses share its lookup key", async (context) => {
  const root = await createTestTempDirectory("rea-missing-exact-map-guess-");
  const missing = "cấ.map";
  const first = "câ\u0301.map";
  const second = "ca\u0302\u0301.map";
  await writeFile(join(root, first), "linker map\n");
  await writeFile(join(root, second), "linker map\n");
  if ((await readdir(root)).length !== 2) {
    context.skip();
    return;
  }
  expect(first.normalize("NFC")).toBe(missing);
  expect(second.normalize("NFC")).toBe(missing);
  await writeFile(join(root, "a.html"), `<script src="${missing}"></script>`);
  await writeFile(join(root, "b.js"), `//# ${"sourceMappingURL"}=${first}\n`);
  await writeFile(join(root, "z.js"), `//# ${"sourceMappingURL"}=${missing}\n`);
  const scanned = await inspect(root);
  expect(scanned.debug_companions).toEqual({ paths: [], skipped: 1 });
  expect(debugCompanionsStatus(scanned)).toBe("unknown");
});

it("keeps a distinct normalized sibling linker map beside a declared one", async (context) => {
  const root = await createTestTempDirectory("rea-sibling-map-identities-");
  const first = "café.map";
  const second = "cafe\u0301.map";
  await writeFile(join(root, first), "linker map\n");
  await writeFile(join(root, second), "linker map\n");
  if ((await readdir(root)).length !== 2) {
    context.skip();
    return;
  }
  const script = join(root, "app.js");
  await writeFile(script, `//# sourceMappingURL=${first}\n`);
  const scanned = await inspect(script);
  expect(scanned.debug_companions.paths).toEqual([join(root, second)]);
});

describe("ReleaseExposureReader expanded package member identity", () => {
  const inlineMapScript = `//# ${"sourceMappingURL"}=data:application/json;base64,${emptyModuleSourceMap().toString("base64")}\n`;

  it("matches an on-disk page's script target inside an expanded ASAR", async () => {
    const root = await createTestTempDirectory("rea-expanded-script-target-");
    await writeFile(
      join(root, "a.html"),
      '<script src="app.asar/boot.map"></script>',
    );
    await writeFile(
      join(root, "app.asar"),
      asarArchive([{ name: "boot.map", bytes: Buffer.from(inlineMapScript) }]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
    expect(scanned.debug_companions).toEqual({ paths: [], skipped: 0 });
  });

  it("matches an absolute file: map declaration inside an expanded ASAR", async () => {
    const root = await createTestTempDirectory("rea-expanded-map-target-");
    const target = pathToFileURL(join(root, "app.asar", "app.js.data"));
    await writeFile(
      join(root, "a.js"),
      `//# ${"sourceMappingURL"}=${target.href}\n`,
    );
    await writeFile(
      join(root, "app.asar"),
      asarArchive([
        {
          name: "app.js.data",
          bytes: emptyModuleSourceMap(),
        },
      ]),
    );
    const scanned = await inspect(root);
    expect(scanned.source_maps).toMatchObject({ embedded: 1, skipped: 0 });
    expect(sourceMapSourcesStatus(scanned)).toBe("exposed");
  });
});

it.each([
  ["duplicate", "a.html"],
  ["duplicate", "z.html"],
  ["unicode", "a.html"],
  ["unicode", "z.html"],
] as const)(
  "keeps script completion separate for %s source occurrences with page at %s",
  async (scenario, pageName) => {
    const root = await createTestTempDirectory("rea-script-completion-");
    const first = scenario === "duplicate" ? "boot.map" : "cafe\u0301.map";
    const second = scenario === "duplicate" ? "boot.map" : "café.map";
    const inline = `const value = 1;\n//# ${"sourceMappingURL"}=data:application/json;base64,${embeddedSourceMap().toString("base64")}\n`;
    const path = join(root, "application");
    const members = [
      {
        name: first,
        typeCode: "x",
        compress: false,
        payload: Buffer.from("#!/usr/bin/env node\nconsole.log('launcher');\n"),
      },
      {
        name: second,
        typeCode: "x",
        compress: false,
        payload: Buffer.from(inline),
      },
    ];
    members.push({
      name: pageName,
      typeCode: "x",
      compress: false,
      payload: Buffer.from(`<script src="${second}"></script>`),
    });
    await writeFile(
      path,
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 310,
        members,
      }),
    );
    const scanned = await inspect(path);
    expect(sourceMapSourcesStatus(scanned)).toBe(
      pageName === "z.html" ? "unknown" : "exposed",
    );
    expect(scanned.debug_companions.paths).toEqual([]);
  },
);

it.each(["member", "selected artifact"] as const)(
  "names which file changed while being read (%s)",
  async (changed) => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-read-changed-",
    );
    const archive = join(root, "app.asar");
    await writeFile(archive, sourceMapArchive());
    const notes = join(root, "notes.txt");
    await writeFile(notes, "release notes\n");
    const real = stableRead.impl;
    if (changed === "member")
      stableRead.impl = async (...args) => {
        if (args[0] === notes) throw new RegularFileChangedError(notes);
        return real === undefined ? Promise.reject() : real(...args);
      };
    else
      inventoryRead.impl = () =>
        Promise.reject(new RegularFileChangedError(archive));
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: changed === "member" ? root : archive },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected a failed audit.");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "artifact_changed",
        details: {
          integrity_check:
            changed === "member" ? "member-identity" : "container-identity",
        },
      });
    } finally {
      stableRead.impl = real;
      inventoryRead.impl = undefined;
      await reader.close();
    }
  },
);

describe("ReleaseExposureReader embedded package recognition limits", () => {
  it("marks coverage unknown when a directory native image hits the Node SEA blob_bytes limit", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-sea-limit-",
    );
    const carrier = join(root, "app");
    await writeFile(carrier, nodeSeaElf({ fuse: "set", ownership: "section" }));
    const blobLimit = artifactReaderLimitFailure(
      "artifact_limits.node_sea.blob_bytes",
      256 * 1024 * 1024,
      "bytes",
      256 * 1024 * 1024 + 1,
      "memory",
    );
    const locateSpy = vi
      .spyOn(nodeSeaLocation, "locateNodeSea")
      .mockRejectedValueOnce(blobLimit);
    try {
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContainEqual(
        expect.stringMatching(/Node SEA recognition remains unknown/iu),
      );
    } finally {
      locateSpy.mockRestore();
    }
  });

  it("marks coverage unknown when a selected native image has an unrecognized Node SEA blob", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-sea-file-",
    );
    const carrier = join(root, "app");
    await writeFile(
      carrier,
      nodeSeaElf({ blob: Buffer.from([0x20, 0xda, 0x43]) }),
    );
    const scanned = await inspect(carrier);
    expect(scanned.coverage).toBe("unknown");
    expect(scanned.limitations).toContainEqual(
      expect.stringMatching(/Node SEA recognition remains unknown/iu),
    );
  });

  it("marks coverage unknown when a directory native image hits a Bun recognition limit", async () => {
    const root = await createTestTempDirectory(
      "rea-release-exposure-bun-limit-",
    );
    const carrier = join(root, "app");
    const elf = Buffer.alloc(64);
    writeMinimalElfHeader(elf);
    await writeFile(carrier, elf);
    const bunLimit = artifactReaderLimitFailure(
      "artifact_limits.bun.recognition_table_bytes",
      64,
      "bytes",
      128,
      "memory",
    );
    const bunSpy = vi
      .spyOn(bunLayout, "probeBunStandaloneGraph")
      .mockResolvedValueOnce({ status: "limited", failure: bunLimit });
    try {
      const scanned = await inspect(root);
      expect(scanned.coverage).toBe("unknown");
      expect(scanned.limitations).toContainEqual(
        expect.stringMatching(/Bun graph recognition remains unknown/iu),
      );
    } finally {
      bunSpy.mockRestore();
    }
  });
});

describe("ReleaseExposureReader inventory reuse regressions", () => {
  it("reuses the inventory root descriptor on a selected archive without calling readStableArtifact", async () => {
    const root = await createTestTempDirectory("rea-release-root-reuse-");
    const archive = join(root, "app.asar");
    await writeFile(archive, sourceMapArchive());
    const real = stableRead.impl;
    const calls: string[] = [];
    stableRead.impl = async (...args) => {
      calls.push(args[0]);
      return (real as NonNullable<typeof real>)(...args);
    };
    try {
      const scanned = await inspect(archive);
      expect(calls).toEqual([]);
      expect(scanned.source_maps.embedded).toBe(1);
      expect(scanned.text_members.scanned).toBeGreaterThanOrEqual(2);
    } finally {
      stableRead.impl = real;
    }
  });

  it("reuses the inventory AsarArtifactReader for directory ASAR members without reopening", async () => {
    const root = await createTestTempDirectory("rea-release-dir-asar-reuse-");
    const archive = join(root, "app.asar");
    await writeFile(archive, sourceMapArchive());
    const readerPaths: string[] = [];
    createdReaders.wrap = (source, path) => {
      readerPaths.push(path);
      return source;
    };
    try {
      const scanned = await inspect(root);
      expect(readerPaths).not.toContain(archive);
      expect(scanned.source_maps.embedded).toBe(1);
    } finally {
      createdReaders.wrap = undefined;
    }
  });

  it("refuses an oversized selected file before hashing with file-size requirement", async () => {
    const root = await createTestTempDirectory("rea-release-oversized-fast-");
    const bigFile = join(root, "oversized.bin");
    await writeFile(bigFile, Buffer.alloc(64, 0x41));
    const reader = new ReleaseExposureReader();
    try {
      const result = await reader.inspect(
        { path: bigFile, max_file_bytes: 16 },
        undefined,
        ignoreText,
      );
      if (result.ok) throw new Error("Expected file-size limit failure");
      expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          limit: { parameter: "max_file_bytes", required_value: 64 },
        },
      });
    } finally {
      await reader.close();
    }
  });

  it("closes the container reader if a scoped member consumer throws before releasing", async () => {
    const root = await createTestTempDirectory("rea-release-throw-cleanup-");
    const archive = join(root, "app.asar");
    await writeFile(archive, sourceMapArchive());
    const closeSpy = vi.spyOn(AsarArtifactReader.prototype, "close");
    const scope = new ArtifactResourceScope();
    try {
      await expect(
        withArtifactInventoryMembersInScope(
          archive,
          { resourceScope: scope, retainRootSource: true },
          () => Promise.reject(new Error("consumer aborted")),
        ),
      ).rejects.toThrow("consumer aborted");
      expect(closeSpy).toHaveBeenCalled();
    } finally {
      closeSpy.mockRestore();
      await scope.close();
    }
  });

  it("classifies a selected PE executable whose e_lfanew lies past the initial probe prefix", async () => {
    const root = await createTestTempDirectory("rea-release-shifted-pe-");
    const executable = join(root, "shifted-app.exe");
    const peOffset =
      Math.max(4096, MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES) + 64;
    await writeFile(executable, pe(0x8664, peOffset));
    const scanned = await inspect(executable);
    expect(scanned.native_images).toEqual([
      {
        format: "pe",
        path: executable,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    ]);
    expect(scanned.pdb).toMatchObject({ examined: 1, failed: 0, paths: [] });
  });

  it("completes with coverage unknown when an ASAR companion .unpacked symlink fails inventory", async () => {
    const root = await createTestTempDirectory("rea-release-unpacked-symlink-");
    const archive = join(root, "app.asar");
    await writeFile(
      archive,
      asarHeaderBytes(
        JSON.stringify({
          files: {
            dist: {
              files: { "notes.txt": { size: 12, unpacked: true } },
            },
          },
        }),
      ),
    );
    await symlink(join(root, "outside"), `${archive}.unpacked`);
    const scanned = await inspect(archive);
    expect(scanned.coverage).toBe("unknown");
    expect(scanned.limitations.length).toBeGreaterThan(0);
  });

  it("does not misclassify a large fatCpuLookalike JVM class file as mach-o-universal", async () => {
    const root = await createTestTempDirectory(
      "rea-release-jvm-fat-lookalike-",
    );
    const classPath = join(root, "Lookalike.class");
    await writeFile(classPath, javaClassFile(4096, true));
    const scanned = await inspect(classPath);
    expect(scanned.native_images).toEqual([]);
  });

  it("classifies a PyInstaller PE carrier whose e_lfanew lies at offset 8192", async () => {
    const root = await createTestTempDirectory(
      "rea-release-pyinstaller-pe8192-",
    );
    const exePath = join(root, "bundled.exe");
    await writeFile(
      exePath,
      cArchiveExecutable({
        carrier: "pe",
        peHeaderOffset: 8192,
        layout: "2.1",
        pythonVersion: 39,
        members: [
          {
            name: "app",
            typeCode: "s",
            payload: Buffer.from("print('ok')\n"),
            compress: false,
          },
        ],
      }),
    );
    const scanned = await inspect(exePath);
    expect(scanned.native_images).toEqual([
      {
        format: "pe",
        path: exePath,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    ]);
    expect(scanned.pdb).toMatchObject({ examined: 1, failed: 0, paths: [] });
  });

  it("never opens host paths from SquashFS absolute source_path entries while reading normal on-disk members", async () => {
    const root = await createTestTempDirectory(
      "rea-release-squashfs-host-path-",
    );
    const outside = join(root, "outside-secret.txt");
    await writeFile(
      outside,
      `-----BEGIN PRIVATE KEY-----\n${PLANTED_KEY}\n-----END PRIVATE KEY-----\n`,
    );
    const imagePath = join(root, "rootfs.sqfs");
    await writeFile(
      imagePath,
      buildSquashfsImage([
        {
          kind: "directory",
          name: "C:",
          children: [
            {
              kind: "directory",
              name: "Users",
              children: [
                {
                  kind: "file",
                  name: "secret.txt",
                  data: Buffer.from("inside squashfs\n"),
                },
              ],
            },
          ],
        },
      ]),
    );
    const onDiskDir = join(root, "release");
    await mkdir(onDiskDir);
    const onDiskFile = join(onDiskDir, "notes.txt");
    await writeFile(onDiskFile, "normal on-disk text\n");

    const openedHostPaths: string[] = [];
    const realStableRead = stableRead.impl;
    stableRead.impl = async (...args) => {
      openedHostPaths.push(String(args[0]));
      if (realStableRead === undefined) throw new Error("missing stable read");
      return realStableRead(...args);
    };
    const reader = new ReleaseExposureReader();
    try {
      inventoryMemberWrap.transformInventory = (inventory) => ({
        ...inventory,
        occurrences: inventory.occurrences.map((occurrence) =>
          occurrence.entry_kind === "file" &&
          occurrence.parent_occurrence_id !== null
            ? { ...occurrence, source_path: outside }
            : occurrence,
        ),
      });
      const visitedImage = new Map<string, string>();
      const imageResult = await reader.inspect(
        { path: imagePath },
        undefined,
        (text, location) => visitedImage.set(location, text),
      );
      if (!imageResult.ok) throw imageResult.error;
      expect(openedHostPaths).not.toContain(outside);
      expect(imageResult.value.text_members).toEqual({
        scanned: 1,
        skipped: 0,
      });
      expect([...visitedImage.values()]).toEqual(["inside squashfs\n"]);
      expect([...visitedImage.keys()]).toEqual(["entry-0/Users/secret.txt"]);

      inventoryMemberWrap.transformInventory = undefined;
      const visitedDisk = new Map<string, string>();
      const diskResult = await reader.inspect(
        { path: onDiskDir },
        undefined,
        (text, location) => visitedDisk.set(location, text),
      );
      if (!diskResult.ok) throw diskResult.error;
      expect(openedHostPaths).toContain(onDiskFile);
      expect(diskResult.value.text_members).toEqual({
        scanned: 1,
        skipped: 0,
      });
      expect(visitedDisk.get(onDiskFile)).toBe("normal on-disk text\n");
    } finally {
      inventoryMemberWrap.transformInventory = undefined;
      stableRead.impl = realStableRead;
      await reader.close();
    }
  });
});

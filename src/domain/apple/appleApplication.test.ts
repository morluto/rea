import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type {
  ArtifactInventoryCoverage,
  ArtifactOccurrence,
} from "../artifactGraph.js";

import { parseArtifactInventoryEvidence } from "../artifactInventoryEvidence.js";
import {
  projectAppleInventory,
  withAppleRelationships,
} from "./appleApplication.js";
import { markPlistDictionary } from "./plistUid.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { createEvidence, type Evidence } from "../evidence.js";
import { projectAppleApplication } from "../../../tests/support/applicationSessionFixture.js";

type EntryKind = "file" | "directory" | "symlink" | "slice";
type RootFormat = "ipa" | "zip" | "dmg" | "directory" | "asar";

interface FixtureEntry {
  readonly path: string;
  readonly kind?: EntryKind;
  readonly format?: ArtifactOccurrence["artifact_format"];
  readonly unavailable?: boolean;
}

const sha = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const artifactId = (sha256: string): string =>
  `art_${digestCanonicalValue({ sha256 }, "Artifact inventory")}`;

const fixtureOccurrenceId = (
  rootId: string,
  path: string,
  kind: EntryKind,
  ordinals: Map<string, number>,
): string => {
  if (path === ".")
    return `occ_${digestCanonicalValue({ root: rootId }, "Artifact inventory")}`;
  const ordinal = ordinals.get(path) ?? 0;
  ordinals.set(path, ordinal + 1);
  return `occ_${digestCanonicalValue(
    {
      root_artifact_id: rootId,
      logical_path: path,
      entry_kind: kind,
      ...(ordinal === 0 ? {} : { duplicate_ordinal: ordinal }),
    },
    "Artifact inventory",
  )}`;
};

const inventoryEvidence = (
  rootFormat: RootFormat,
  subjectName: string,
  entries: readonly FixtureEntry[],
  source: { coverage: ArtifactInventoryCoverage; limitations: string[] } = {
    coverage: { scope: "container-entries", status: "complete" },
    limitations: [],
  },
): Evidence => {
  const rootSha = sha(`${rootFormat}:${subjectName}`);
  const rootId = artifactId(rootSha);
  const node = (sha256: string, format: string) => ({
    artifact_id: artifactId(sha256),
    format: [
      "directory",
      "mach-o",
      "mach-o-universal",
      "elf",
      "pe",
      "plist",
    ].includes(format)
      ? format
      : "file",
    sha256,
    size: 1,
    media_type: null,
    architecture: null,
    content_state: "materialized",
    limitations: [],
  });
  const ordinals = new Map<string, number>();
  const occurrence = (
    path: string,
    kind: EntryKind,
    id: string | null,
    format: ArtifactOccurrence["artifact_format"] = "file",
  ): ArtifactOccurrence => ({
    occurrence_id: fixtureOccurrenceId(rootId, path, kind, ordinals),
    artifact_id: id,
    parent_occurrence_id: null,
    logical_path: path,
    entry_kind: kind,
    artifact_kind: "resource",
    artifact_format: format,
    declared_size: null,
    compressed_size: null,
    executable: false,
    encrypted: false,
    hash_status: "verified",
    source_location: null,
    limitations: [],
  });
  const nodes = new Map([[rootId, node(rootSha, rootFormat)]]);
  const occurrences = [
    occurrence(
      ".",
      rootFormat === "directory" ? "directory" : "file",
      rootId,
      rootFormat,
    ),
  ];
  for (const {
    path,
    kind = "file",
    format = "file",
    unavailable = false,
  } of entries) {
    const ordinal = ordinals.get(path) ?? 0;
    if (kind === "symlink" || unavailable) {
      occurrences.push({
        ...occurrence(path, kind, null, format),
        hash_status: "unavailable",
        limitations: unavailable
          ? ["Authored fixture: content was not read."]
          : [],
      });
      continue;
    }
    const contentSha = sha(
      `${kind}:${path}${ordinal === 0 ? "" : `#${ordinal}`}`,
    );
    const id = artifactId(contentSha);
    nodes.set(
      id,
      node(contentSha, kind === "directory" ? "directory" : format),
    );
    occurrences.push(
      occurrence(path, kind, id, kind === "directory" ? "directory" : format),
    );
  }
  const sortedNodes = [...nodes.values()].sort((left, right) =>
    left.artifact_id.localeCompare(right.artifact_id),
  );
  const sortedOccurrences = occurrences.sort((left, right) =>
    compareUnicodeCodePoints(left.logical_path, right.logical_path),
  );
  const graphSha256 = digestCanonicalValue(
    {
      nodes: sortedNodes,
      occurrences: sortedOccurrences,
      edges: [],
      integrity_contradictions: [],
    },
    "Artifact inventory",
  );
  return createEvidence(
    {
      path: `/fixtures/${subjectName}`,
      sha256: rootSha,
      format: rootFormat,
    },
    { id: "rea-artifact-graph", name: "fixture", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      confidence: "observed",
      authority: "shipped-artifact",
      result: {
        manifest: {
          manifest_id: `agm_${digestCanonicalValue(
            { root_artifact_id: rootId, graph_sha256: graphSha256 },
            "Artifact inventory",
          )}`,
          root_artifact_id: rootId,
          root_sha256: rootSha,
          root_format: rootFormat,
          graph_sha256: graphSha256,
          node_count: sortedNodes.length,
          occurrence_count: sortedOccurrences.length,
          edge_count: 0,
        },
        nodes: sortedNodes,
        occurrences: sortedOccurrences,
        edges: [],
        provenance: [],
        integrity_contradictions: [],
        ...source,
      },
    },
  );
};

const projectEvidence = (
  evidence: Evidence,
  includeBundlePlacement = false,
) => {
  const result = projectAppleInventory(
    parseArtifactInventoryEvidence([evidence]),
    includeBundlePlacement,
  );
  if (!result.ok) throw result.error;
  return result.value;
};

const project = (...fixture: Parameters<typeof inventoryEvidence>) =>
  projectEvidence(inventoryEvidence(...fixture));

const macho = (path: string): FixtureEntry => ({ path, format: "mach-o" });

describe("macOS application roots and bundle roles", () => {
  it("treats an inventoried .app directory as its own application root", () => {
    const result = project("directory", "Fixture.app", [
      { path: "Contents/Info.plist" },
      macho("Contents/MacOS/Fixture"),
      { path: "Contents/_CodeSignature/CodeResources" },
      { path: "Contents/embedded.provisionprofile" },
      macho("Contents/Library/LaunchServices/com.example.helper"),
      { path: "Contents/Library/LaunchDaemons/com.example.helper.plist" },
      { path: "Contents/Library/LaunchAgents/com.example.agent.plist" },
      macho("Contents/Helpers/tool"),
      macho("Contents/Helpers/Assistant.app/Contents/MacOS/Assistant"),
      macho(
        "Contents/Library/SystemExtensions/com.example.filter.systemextension/Contents/MacOS/com.example.filter",
      ),
      macho("Contents/Library/SystemExtensions/com.example.driver.dext/driver"),
      { path: "Contents/PlugIns/Preview.qlgenerator", kind: "directory" },
      macho("Contents/PlugIns/Bridge.bundle/Contents/MacOS/Bridge"),
      { path: "Contents/Resources/Strings.bundle/Info.plist" },
      { path: "Contents/SharedSupport/Data.bundle", kind: "directory" },
      macho("Contents/Resources/Embedded.app/Contents/MacOS/Embedded"),
    ]);
    expect(result).toMatchObject({
      root_format: "directory",
      platforms: ["macos"],
      application_roots: ["."],
    });
    expect(
      result.bundles.map(({ path, role, layout, parent_path: parent }) => ({
        path,
        role,
        layout,
        parent,
      })),
    ).toEqual([
      { path: ".", role: "application", layout: "macos-deep", parent: null },
      {
        path: "Contents/Helpers/Assistant.app",
        role: "helper-application",
        layout: "macos-deep",
        parent: ".",
      },
      {
        path: "Contents/Library/SystemExtensions/com.example.driver.dext",
        role: "driver-extension",
        layout: "shallow",
        parent: ".",
      },
      {
        path: "Contents/Library/SystemExtensions/com.example.filter.systemextension",
        role: "system-extension",
        layout: "macos-deep",
        parent: ".",
      },
      {
        path: "Contents/PlugIns/Bridge.bundle",
        role: "plug-in",
        layout: "macos-deep",
        parent: ".",
      },
      {
        path: "Contents/PlugIns/Preview.qlgenerator",
        role: "plug-in",
        layout: "shallow",
        parent: ".",
      },
      {
        path: "Contents/Resources/Embedded.app",
        role: "nested-application",
        layout: "macos-deep",
        parent: ".",
      },
      {
        path: "Contents/Resources/Strings.bundle",
        role: "resource-bundle",
        layout: "shallow",
        parent: ".",
      },
      {
        path: "Contents/SharedSupport/Data.bundle",
        role: "bundle",
        layout: "shallow",
        parent: ".",
      },
    ]);
    expect(result.bundles[0]).toMatchObject({
      info_plist_path: "Contents/Info.plist",
      executable_candidates: ["Contents/MacOS/Fixture"],
      signing_paths: [
        "Contents/_CodeSignature/CodeResources",
        "Contents/embedded.provisionprofile",
      ],
    });
    expect(
      result.components.privileged_helpers.map(({ path }) => path),
    ).toEqual(["Contents/Library/LaunchServices/com.example.helper"]);
    expect(
      result.components.launchd_plists.map(({ path, domain }) => [
        path,
        domain,
      ]),
    ).toEqual([
      ["Contents/Library/LaunchAgents/com.example.agent.plist", "agent"],
      ["Contents/Library/LaunchDaemons/com.example.helper.plist", "daemon"],
    ]);
    expect(result.components.helpers.map(({ path }) => path)).toEqual([
      "Contents/Helpers/tool",
    ]);
  });

  it("does not make a non-application bundle directory an application root", () => {
    const result = project("directory", "Service.xpc", [
      { path: "Contents/Info.plist" },
      macho("Contents/MacOS/Service"),
    ]);
    expect(result.application_roots).toEqual([]);
    expect(result.bundles).toEqual([]);
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/no application bundle.*inventory/iu),
    );
  });
});

describe("Apple bundle directory identity", () => {
  it("does not read an archive whose members imply bundle anatomy as a bundle", () => {
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        { path: "Contents/Resources/app.asar" },
        { path: "Contents/Resources/app.asar/Info.plist" },
        { path: "Contents/Resources/app.asar/Contents/Info.plist" },
      ]),
    );
    expect(result.bundles.length).toBeGreaterThan(0);
    expect(
      result.bundles.filter(({ path }) => path.endsWith("app.asar")),
    ).toEqual([]);
  });

  it.each([
    ["Contents", "file"],
    ["Contents", "symlink"],
    ["Versions", "file"],
    ["Versions", "symlink"],
  ] as const)("does not derive a layout from a %s %s", (name, kind) => {
    const root = "Payload/Mobile.app";
    const result = project("ipa", "Mobile.ipa", [
      { path: `${root}/Info.plist`, format: "plist" },
      { path: `${root}/${name}`, kind },
    ]);
    expect(result.platforms).toEqual(["ios"]);
    expect(result.bundles).toEqual([
      expect.objectContaining({
        path: root,
        layout: "shallow",
        info_plist_path: `${root}/Info.plist`,
      }),
    ]);
  });

  it.each([
    ["Contents", "macos-deep"],
    ["Versions", "versioned-framework"],
  ] as const)(
    "derives a layout from an explicit empty %s directory",
    (name, layout) => {
      const root = "Payload/Mobile.app";
      const result = project("ipa", "Mobile.ipa", [
        { path: `${root}/${name}`, kind: "directory" },
      ]);
      expect(result.bundles[0]).toMatchObject({ path: root, layout });
    },
  );

  it.each([
    ["Contents", "contents/Info.plist", "macos-deep"],
    ["Versions", "versions/A/Resources/Info.plist", "versioned-framework"],
  ] as const)(
    "keeps a real %s directory distinct from a same-named file",
    (name, plist, layout) => {
      const root = "Payload/Mobile.app";
      const result = project("ipa", "Mobile.ipa", [
        { path: `${root}/${name}` },
        { path: `${root}/${plist}`, format: "plist" },
      ]);
      expect(result.bundles[0]).toMatchObject({
        path: root,
        layout,
        info_plist_path: `${root}/${plist}`,
      });
    },
  );

  it("keeps files from shadowing anatomy directories inside bundles", () => {
    const framework = "Contents/Frameworks/Core.framework";
    const result = project("directory", "Fixture.app", [
      { path: "Contents/Info.plist" },
      { path: "Contents/MacOS" },
      macho("Contents/macos/Fixture"),
      { path: "Contents/_CodeSignature" },
      { path: "Contents/_codesignature/CodeResources" },
      { path: `${framework}/Versions/A/Resources` },
      { path: `${framework}/Versions/A/resources/Info.plist` },
    ]);
    expect(result.bundles[0]).toMatchObject({
      executable_candidates: ["Contents/macos/Fixture"],
      signing_paths: ["Contents/_codesignature/CodeResources"],
    });
    expect(result.bundles[1]).toMatchObject({
      path: framework,
      info_plist_path: `${framework}/Versions/A/resources/Info.plist`,
    });
  });
});

it.each([
  [
    "container-entries",
    "complete",
    "complete-within-inventory",
    "hdiutil verify found no stored checksum in this disk image, so its integrity was not verified; the root SHA-256 identifies the inventoried bytes.",
  ],
  [
    "container-entries",
    "unknown",
    "partial",
    "DMG root hash is observed; child inventory requires a native macOS adapter.",
  ],
  [
    "root",
    "complete",
    "partial",
    "Inventory covers root bytes only; child container entries were not examined.",
  ],
] as const)(
  "uses declared %s / %s DMG coverage even when only the root is present",
  (scope, status, expected, sourceLimitation) => {
    const result = project("dmg", "Fixture.dmg", [], {
      coverage: { scope, status },
      limitations: [sourceLimitation],
    });
    expect(result).toMatchObject({
      coverage: { status: expected, inventory_complete: true },
      application_roots: [],
      bundles: [],
    });
    expect(result.limitations).toContain(sourceLimitation);
    expect(
      result.limitations.includes(
        "Source inventory coverage is partial; absence is unknown.",
      ),
    ).toBe(expected === "partial");
  },
);

describe("Apple bundle layouts and containers", () => {
  it("follows versioned frameworks without resolving Versions/Current", () => {
    const framework = "Fixture.app/Contents/Frameworks/Core.framework";
    const result = project("zip", "Fixture.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      { path: `${framework}/Core`, kind: "symlink" },
      { path: `${framework}/Versions/Current`, kind: "symlink" },
      macho(`${framework}/Versions/A/Core`),
      { path: `${framework}/Versions/A/Resources/Info.plist` },
      { path: `${framework}/Versions/A/_CodeSignature/CodeResources` },
      macho(
        `${framework}/Versions/A/XPCServices/Fetch.xpc/Contents/MacOS/Fetch`,
      ),
    ]);
    const core = result.bundles.find(({ path }) => path === framework);
    expect(core).toEqual({
      path: framework,
      parent_path: "Fixture.app",
      layout: "versioned-framework",
      role: "framework",
      role_basis: "path-convention",
      info_plist_path: `${framework}/Versions/A/Resources/Info.plist`,
      executable_candidates: [`${framework}/Versions/A/Core`],
      signing_paths: [`${framework}/Versions/A/_CodeSignature/CodeResources`],
    });
    expect(
      result.bundles.find(({ role }) => role === "xpc-service")?.parent_path,
    ).toBe(framework);
    expect(result.symlinks).toEqual([
      `${framework}/Core`,
      `${framework}/Versions/Current`,
    ]);
  });

  it("reports an unknown Info.plist when several framework versions exist", () => {
    const framework = "Fixture.app/Contents/Frameworks/Core.framework";
    const result = project("zip", "Fixture.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      { path: `${framework}/Versions/A/Resources/Info.plist` },
      { path: `${framework}/Versions/B/Resources/Info.plist` },
    ]);
    expect(
      result.bundles.find(({ path }) => path === framework)?.info_plist_path,
    ).toBeNull();
    const withFiles = project("zip", "Fixture.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      { path: `${framework}/Versions/A/Resources/Info.plist` },
      { path: `${framework}/Versions/.DS_Store` },
      { path: `${framework}/Versions/Current`, kind: "symlink" },
    ]);
    expect(
      withFiles.bundles.find(({ path }) => path === framework)?.info_plist_path,
    ).toBe(`${framework}/Versions/A/Resources/Info.plist`);
    const onlyA = project("zip", "Fixture.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      { path: `${framework}/Versions/A/Resources/Info.plist` },
      macho(`${framework}/Versions/B/Core`),
    ]);
    expect(
      onlyA.bundles.find(({ path }) => path === framework)?.info_plist_path,
    ).toBeNull();
    expect(result.limitations).toContainEqual(
      expect.stringContaining("Versions/Current selects is unknown"),
    );
  });

  it("excludes AppleDouble sidecars from roots and roles", () => {
    const result = project("zip", "Fixture.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      { path: "Fixture.app/Contents/Library/LaunchDaemons/._helper.plist" },
      { path: "Fixture.app/Contents/Library/LaunchDaemons/helper.plist" },
      { path: "__MACOSX/Other.app/Contents/._Info.plist" },
    ]);
    expect(result.application_roots).toEqual(["Fixture.app"]);
    expect(result.components.launchd_plists.map(({ path }) => path)).toEqual([
      "Fixture.app/Contents/Library/LaunchDaemons/helper.plist",
    ]);
    expect(result.limitations).toContainEqual(
      expect.stringContaining("AppleDouble sidecar entries"),
    );
  });

  it("keeps IPA applications shallow and iOS", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      macho("Payload/Fixture.app/Fixture"),
      { path: "Payload/Fixture.app/embedded.mobileprovision" },
      macho("Payload/Fixture.app/PlugIns/Share.appex/Share"),
      macho("SwiftSupport/iphoneos/libswiftCore.dylib"),
    ]);
    expect(result.platforms).toEqual(["ios"]);
    expect(result.components.native_libraries.map(({ path }) => path)).toEqual([
      "SwiftSupport/iphoneos/libswiftCore.dylib",
    ]);
    expect(
      result.bundles.map(({ path, role, layout }) => [path, role, layout]),
    ).toEqual([
      ["Payload/Fixture.app", "application", "shallow"],
      ["Payload/Fixture.app/PlugIns/Share.appex", "app-extension", "shallow"],
    ]);
    expect(result.bundles[0]?.executable_candidates).toEqual([
      "Payload/Fixture.app/Fixture",
    ]);
  });

  it("rejects inventories that cannot contain an Apple application", () => {
    try {
      project("asar", "app.asar", []);
      throw new Error("Expected an unsupported inventory format to fail");
    } catch (cause: unknown) {
      expect(cause).toBeInstanceOf(AnalysisInputError);
      expect(cause).toMatchObject({
        operation: "project_apple_application_graph",
        issues: [
          expect.objectContaining({
            path: [
              "inventory_evidence",
              0,
              "normalized_result",
              "manifest",
              "root_format",
            ],
            message: expect.stringMatching(
              /requires.*IPA.*directory.*ZIP.*DMG.*inventory Evidence.*got.*asar/iu,
            ),
          }),
        ],
      });
    }
  });
});

describe("Shallow bundle Info.plist", () => {
  it("reads a flattened framework's Info.plist from Resources/", () => {
    const framework = "Contents/Frameworks/Core.framework";
    const result = project("directory", "Fixture.app", [
      { path: "Contents/Info.plist" },
      macho("Contents/MacOS/Fixture"),
      macho(`${framework}/Core`),
      { path: `${framework}/Resources/Info.plist` },
      { path: `${framework}/_CodeSignature/CodeResources` },
    ]);
    expect(result.bundles.find(({ path }) => path === framework)).toEqual({
      path: framework,
      parent_path: ".",
      layout: "shallow",
      role: "framework",
      role_basis: "path-convention",
      info_plist_path: `${framework}/Resources/Info.plist`,
      executable_candidates: [`${framework}/Core`],
      signing_paths: [`${framework}/_CodeSignature/CodeResources`],
    });
    expect(result.platforms).toEqual(["macos"]);
    expect(result.coverage.status).toBe("complete-within-inventory");
  });

  it.each([
    {
      name: "a root Info.plist over Resources/",
      entries: [
        { path: "Core.framework/Info.plist" },
        { path: "Core.framework/Resources/Info.plist" },
      ],
      plist: "Core.framework/Info.plist",
    },
    {
      name: "a folded resources/info.plist",
      entries: [{ path: "Core.framework/resources/info.plist" }],
      plist: "Core.framework/resources/info.plist",
    },
    {
      name: "no plist from a Resources file",
      entries: [{ path: "Core.framework/Resources" }],
      plist: null,
    },
    {
      name: "no plist from a nested bundle's Resources/",
      entries: [{ path: "Core.framework/Data.bundle/Resources/Info.plist" }],
      plist: null,
    },
  ])("selects $name in a shallow bundle", ({ entries, plist }) => {
    const root = "Payload/Fixture.app";
    const result = project("ipa", "Fixture.ipa", [
      { path: `${root}/Info.plist` },
      ...entries.map(({ path }) => ({ path: `${root}/${path}` })),
    ]);
    expect(
      result.bundles.find(({ path }) => path === `${root}/Core.framework`)
        ?.info_plist_path,
    ).toBe(plist === null ? null : `${root}/${plist}`);
    expect(result.platforms).toEqual(["ios"]);
  });

  it("does not classify a Resources/-only application root as iOS", () => {
    const root = "Payload/Fixture.app";
    const result = project("ipa", "Fixture.ipa", [
      { path: `${root}/Resources/Info.plist` },
    ]);
    expect(result.bundles[0]).toMatchObject({
      path: root,
      layout: "shallow",
      info_plist_path: `${root}/Resources/Info.plist`,
    });
    expect(result.platforms).toEqual([]);
  });
});

describe("Apple IPA components", () => {
  it("excludes AppleDouble sidecars from IPA components", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      macho("Payload/Fixture.app/Fixture"),
      { path: "Payload/Fixture.app/Contents/Resources/._libfoo.dylib" },
      { path: "Payload/Fixture.app/Frameworks/Foo.framework/._Foo" },
      { path: "__MACOSX/Payload/Fixture.app/libghost.dylib" },
      macho("Payload/Fixture.app/Contents/Resources/libreal.dylib"),
      macho("SwiftSupport/iphoneos/libswiftCore.dylib"),
    ]);
    expect(result.components.native_libraries.map(({ path }) => path)).toEqual([
      "Payload/Fixture.app/Contents/Resources/libreal.dylib",
      "SwiftSupport/iphoneos/libswiftCore.dylib",
    ]);
    expect(result.components.frameworks).toEqual([]);
    expect(result.components.executables.map(({ path }) => path)).toEqual([
      "Payload/Fixture.app/Contents/Resources/libreal.dylib",
      "Payload/Fixture.app/Fixture",
    ]);
    expect(result.limitations).toContainEqual(
      expect.stringContaining("AppleDouble sidecar entries"),
    );
  });
});

describe("macOS application scope", () => {
  it("attributes only components inside the application roots", () => {
    const nested = "Fixture.app/Extras/Helper.app";
    const sibling = "Fixture.app-copy/Other.app";
    const script = "Fixture.app/Contents/Resources/app.js";
    const result = project("zip", "Distribution.zip", [
      macho("Fixture.app/Contents/MacOS/Fixture"),
      macho(`${nested}/Contents/MacOS/Helper`),
      macho(`${sibling}/Contents/MacOS/Other`),
      macho("Fixture.app/Contents/Frameworks/Core.framework/Versions/A/Core"),
      {
        path: script,
        format: "javascript-bundle",
      },
      macho("Extras/Plugin.framework/Versions/A/Plugin"),
      macho("Extras/libextra.dylib"),
      { path: "Extras/installer.js", format: "javascript-bundle" },
      { path: "Extras/Info.plist" },
    ]);
    const paths = (components: readonly { readonly path: string }[]) =>
      components.map(({ path }) => path);
    expect(result.application_roots).toEqual(["Fixture.app", sibling]);
    expect(result.bundles.find(({ path }) => path === nested)).toMatchObject({
      parent_path: "Fixture.app",
      role: "nested-application",
    });
    expect(paths(result.components.frameworks)).toEqual([
      "Fixture.app/Contents/Frameworks/Core.framework/Versions/A/Core",
    ]);
    expect(paths(result.components.native_libraries)).toEqual([]);
    expect(paths(result.components.javascript)).toEqual([script]);
    expect(paths(result.components.bundle_metadata)).toEqual([]);
    expect(
      result.bridge_candidates.map(({ source_path, native_path }) => [
        source_path,
        native_path,
      ]),
    ).toEqual([
      [
        script,
        "Fixture.app/Contents/Frameworks/Core.framework/Versions/A/Core",
      ],
      [script, "Fixture.app/Contents/MacOS/Fixture"],
      [script, `${nested}/Contents/MacOS/Helper`],
    ]);
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/4 inventoried entries outside.*not attributed/i),
    );
  });

  it("keeps a selected .app directory as the root when its contents are missing", () => {
    const empty = project("directory", "Fixture.app", []);
    expect(empty).toMatchObject({
      application_roots: ["."],
      platforms: [],
      bundles: [
        {
          path: ".",
          role: "application",
          layout: "shallow",
          info_plist_path: null,
        },
      ],
    });
    const partial = project("directory", "Fixture.app", [
      { path: "Contents/Resources/Localizable.strings" },
    ]);
    expect(partial).toMatchObject({
      application_roots: ["."],
      platforms: ["macos"],
    });
  });
});

describe("Apple application bridge candidates", () => {
  it("pairs scripts and native code only within one application root", () => {
    const result = project("zip", "Suite.zip", [
      macho("First.app/Contents/MacOS/First"),
      {
        path: "First.app/Contents/Resources/first.js",
        format: "javascript-bundle",
      },
      macho("Second.app/Contents/MacOS/Second"),
      {
        path: "Second.app/Contents/Resources/second.js",
        format: "javascript-bundle",
      },
    ]);
    expect(result.application_roots).toEqual(["First.app", "Second.app"]);
    expect(
      result.bridge_candidates.map(
        ({ source_path: source, native_path: target }) => [source, target],
      ),
    ).toEqual([
      [
        "First.app/Contents/Resources/first.js",
        "First.app/Contents/MacOS/First",
      ],
      [
        "Second.app/Contents/Resources/second.js",
        "Second.app/Contents/MacOS/Second",
      ],
    ]);
  });

  it("reports candidate omission when one root expands beyond the bridge safety budget", () => {
    const escapedDirectory = `${"é".repeat(100)}${'"'.repeat(120)}`;
    const scripts: FixtureEntry[] = Array.from({ length: 129 }, (_, index) => ({
      path: `Payload/Fixture.app/${escapedDirectory}/script-${String(index).padStart(3, "0")}.js`,
      format: "javascript-bundle",
    }));
    const native = Array.from({ length: 128 }, (_, index) =>
      macho(
        `Payload/Fixture.app/${escapedDirectory}/lib${String(index).padStart(3, "0")}.dylib`,
      ),
    );
    const result = project("ipa", "Fixture.ipa", [...scripts, ...native]);

    expect(result.components.javascript).toHaveLength(129);
    expect(result.components.native_libraries).toHaveLength(128);
    expect(result.bridge_candidate_coverage).toMatchObject({
      status: "partial",
      total_candidates: 129 * 128,
      emitted_candidates: result.bridge_candidates.length,
      omitted_candidates: 129 * 128 - result.bridge_candidates.length,
    });
    expect(result.bridge_candidates.length).toBeGreaterThan(0);
    expect(result.bridge_candidates.length).toBeLessThan(129 * 128);
    expect(
      Buffer.byteLength(JSON.stringify(result.bridge_candidates)),
    ).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(result.coverage).toMatchObject({
      status: "partial",
      inventory_complete: true,
    });
    expect(result.limitations).toContain(
      `Bridge candidate pairs exceeded the projection safety budget; ${result.bridge_candidate_coverage.omitted_candidates} hypotheses are omitted. Component arrays still include every component from the supplied inventory pages.`,
    );
  });

  it("preserves candidate pairing for components without an application root", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      {
        path: "Payload/Fixture.app/Resources/app.js",
        format: "javascript-bundle",
      },
      { path: "SwiftSupport/outside.js", format: "javascript-bundle" },
      { path: "SwiftSupport/liboutside.dylib", format: "mach-o" },
    ]);

    expect(result.bridge_candidates).toContainEqual({
      source_path: "SwiftSupport/outside.js",
      native_path: "SwiftSupport/liboutside.dylib",
      basis: "javascript-and-native-content",
    });
    expect(result.bridge_candidate_coverage).toMatchObject({
      status: "complete",
    });
  });

  it("keeps an extensionless Mach-O without an application root as a native component", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      macho("Payload/Fixture.app/Fixture"),
      { path: "SwiftSupport/outside.js", format: "javascript-bundle" },
      macho("SwiftSupport/HelperTool"),
      macho("SwiftSupport/iphoneos/libswiftCore.dylib"),
    ]);

    expect(result.components.executables.map(({ path }) => path)).toEqual([
      "Payload/Fixture.app/Fixture",
      "SwiftSupport/HelperTool",
    ]);
    expect(result.bridge_candidates).toEqual([
      {
        source_path: "SwiftSupport/outside.js",
        native_path: "SwiftSupport/HelperTool",
        basis: "javascript-and-native-content",
      },
      {
        source_path: "SwiftSupport/outside.js",
        native_path: "SwiftSupport/iphoneos/libswiftCore.dylib",
        basis: "javascript-and-native-content",
      },
    ]);
  });
});

describe("Apple path conventions", () => {
  it("recognizes anatomy names by English case and reports the archive spelling", () => {
    const result = project("directory", "Fixture.app", [
      { path: "contents/info.plist" },
      macho("contents/macos/Fixture"),
      { path: "contents/_codesignature/coderesources" },
    ]);
    expect(result.bundles[0]).toMatchObject({
      layout: "macos-deep",
      info_plist_path: "contents/info.plist",
      executable_candidates: ["contents/macos/Fixture"],
      signing_paths: ["contents/_codesignature/coderesources"],
    });
    expect(result.components.bundle_metadata.map(({ path }) => path)).toEqual([
      "contents/info.plist",
    ]);
    expect(result.components.signing.map(({ path }) => path)).toEqual([
      "contents/_codesignature/coderesources",
    ]);
  });

  it("limits runtime families and bridge bases to path segments", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      macho("Payload/Fixture.app/Fixture"),
      macho("Payload/Fixture.app/Frameworks/libfoo.dylib"),
      macho("SwiftSupport/libswiftCore.dylib"),
      macho("Payload/Fixture.app/Frameworks/MyApp.framework/MyApp"),
      macho("Payload/Fixture.app/community/libcommunity.so"),
      {
        path: "Payload/Fixture.app/main.js",
        format: "javascript-bundle",
      },
    ]);
    expect(result.runtime_families).toEqual(
      expect.arrayContaining(["javascript", "native", "swift-objective-c"]),
    );
    expect(result.runtime_families).not.toContain("flutter");
    expect(result.runtime_families).not.toContain("unity");
    expect(result.runtime_families).not.toContain("react-native");
    expect(
      result.bridge_candidates.every(
        ({ basis }) => basis === "javascript-and-native-content",
      ),
    ).toBe(true);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        "Runtime families are inferred from inventory formats and bounded framework path conventions, not observed runtime loading.",
        expect.stringMatching(
          /bridge basis.*inferred.*native path.*every managed component/iu,
        ),
      ]),
    );
  });

  it("recognizes framework segments and does not treat a bare dylib as Swift", () => {
    const result = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist" },
      macho("Payload/Fixture.app/Fixture"),
      macho("Payload/Fixture.app/Frameworks/Flutter.framework/Flutter"),
      macho(
        "Payload/Fixture.app/Frameworks/UnityFramework.framework/UnityFramework",
      ),
      macho("Payload/Fixture.app/Frameworks/hermes.framework/hermes"),
      macho("Payload/Fixture.app/Frameworks/libfoo.dylib"),
    ]);
    expect(result.runtime_families).toEqual(
      expect.arrayContaining(["flutter", "unity", "react-native", "native"]),
    );
    expect(result.runtime_families).not.toContain("swift-objective-c");
  });

  it.each([
    ["an astral and a BMP name", "\uFFFD", "\u{10000}"],
    ["two BMP names", "\uE000", "\uFFFD"],
  ])(
    "orders roots, bundles and symlinks by code point for %s",
    (_label, low, high) => {
      const result = project(
        "zip",
        "Fixture.zip",
        [high, low].flatMap((name) => [
          { path: `A${name}.app/Contents/Info.plist` },
          { path: `A${name}.app/Contents/Resources/link`, kind: "symlink" },
        ]),
      );
      const roots = [`A${low}.app`, `A${high}.app`];
      expect(result.application_roots).toEqual(roots);
      expect(result.bundles.map(({ path }) => path)).toEqual(roots);
      expect(result.symlinks).toEqual(
        roots.map((root) => `${root}/Contents/Resources/link`),
      );
    },
  );
});

it.each(["file", "slice"] as const)(
  "retains non-encrypted unavailable %s facts without classifying content",
  (kind) => {
    const projection = project("ipa", "Fixture.ipa", [
      { path: "Payload/Fixture.app/Info.plist", format: "plist" },
      {
        path: "Payload/Fixture.app/libentry.dylib",
        kind,
        format: "file",
        unavailable: true,
      },
    ]);
    expect(projection.unavailable_components).toEqual([
      {
        path: "Payload/Fixture.app/libentry.dylib",
        artifact_id: null,
        sha256: null,
        format: "file",
        encrypted: false,
        limitations: ["Authored fixture: content was not read."],
      },
    ]);
    expect(projection.components.native_libraries).toEqual([]);
    expect(projection.coverage).toEqual({
      status: "partial",
      inventory_complete: true,
    });
  },
);

it("selects metadata and signature files before applying anatomy case preferences", () => {
  const result = project("directory", "Fixture.app", [
    { path: "Contents/Info.plist", kind: "directory" },
    { path: "Contents/info.plist", format: "plist" },
    { path: "Contents/_CodeSignature/CodeResources", kind: "directory" },
    { path: "Contents/_CodeSignature/coderesources" },
    { path: "Contents/embedded.mobileprovision", kind: "directory" },
    { path: "Contents/Embedded.mobileprovision" },
  ]);
  expect(result.bundles[0]).toMatchObject({
    layout: "macos-deep",
    info_plist_path: "Contents/info.plist",
    signing_paths: [
      "Contents/Embedded.mobileprovision",
      "Contents/_CodeSignature/coderesources",
    ],
  });
});

it.each([
  ["Payload/Fake.app", "file"],
  ["Payload/Fake.app", "symlink"],
  ["Fake.app/Contents", "file"],
  ["Fake.app/Contents", "symlink"],
] as const)(
  "does not invent an application root from a %s %s",
  (path, kind) => {
    const result = project("zip", "Fixture.zip", [{ path, kind }]);
    expect(result.application_roots).toEqual([]);
    expect(result.bundles).toEqual([]);
    expect(result.platforms).toEqual([]);
  },
);

it.each(["Core.framework", "Core.FRAMEWORK"])(
  "uses the recognized %s role for framework components",
  (name) => {
    const framework = `Fixture.app/Contents/Frameworks/${name}`;
    const result = project("directory", "Fixture.app", [
      macho(`${framework}/Core`),
      { path: `${framework}/Info.plist` },
    ]);
    expect(result.components.frameworks.map(({ path }) => path)).toEqual([
      `${framework}/Core`,
      `${framework}/Info.plist`,
    ]);
  },
);

it("preserves observed unavailable bundle metadata and signing paths without inventing executable content", () => {
  const root = "Payload/Mobile.app";
  const result = project("ipa", "Mobile.ipa", [
    { path: `${root}/Info.plist`, unavailable: true },
    { path: `${root}/_CodeSignature/CodeResources`, unavailable: true },
    { path: `${root}/Main`, unavailable: true },
  ]);
  expect(result.bundles[0]).toMatchObject({
    info_plist_path: `${root}/Info.plist`,
    signing_paths: [`${root}/_CodeSignature/CodeResources`],
    executable_candidates: [],
  });
  expect(result.platforms).toEqual(["ios"]);
  expect(result.unavailable_components).toHaveLength(3);
});

it.each(["zip", "directory", "dmg"] as const)(
  "does not apply IPA roots to a %s inventory",
  (format) => {
    const result = project(format, `Sample.${format}`, [
      { path: "Payload/App.app/Info.plist", format: "plist" },
      { path: "Extras/Other.app/Info.plist", format: "plist" },
    ]);
    expect(result.root_format).toBe(format);
    expect(result.application_roots).toEqual([]);
    expect(result.platforms).toEqual([]);
    expect(result.bundles).toEqual([]);
  },
);

it.each([
  ["complete", "missing"],
  ["unknown", "unknown"],
] as const)(
  "reports files absent from a scan with %s coverage as %s",
  (status, expected) => {
    const plist = "Contents/Library/LaunchAgents/a.plist";
    const info = "Contents/Info.plist";
    const source = parseArtifactInventoryEvidence([
      inventoryEvidence(
        "directory",
        "Fixture.app",
        [
          { path: info, format: "plist" },
          { path: plist, format: "plist" },
        ],
        { coverage: { scope: "container-entries", status }, limitations: [] },
      ),
    ]);
    const projected = projectAppleInventory(source);
    if (!projected.ok) throw projected.error;
    const helpers = { helper: "" };
    markPlistDictionary(helpers);
    const { relationships } = withAppleRelationships(projected.value, source, {
      plists: new Map([
        [plist, { kind: "read", values: { BundleProgram: "Contents/agentd" } }],
        [info, { kind: "read", values: { SMPrivilegedExecutables: helpers } }],
      ]),
      helpers: new Map(),
    });
    expect(relationships).toMatchObject([
      { kind: "launchd-job", program_target: { resolution: expected } },
      { kind: "privileged-helper", helper_file: expected },
    ]);
  },
);

it("asks for the mounted application instead of a disk image", async () => {
  const result = await projectAppleApplication({
    inventory_evidence: [inventoryEvidence("dmg", "Fixture.dmg", [])],
    artifact_path: resolve("Fixture.dmg"),
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      issues: [
        {
          path: ["artifact_path"],
          message: expect.stringContaining("Inspect the .app directory"),
        },
      ],
    },
  });
});

it.each(["ipa", "zip", "directory", "dmg"] as const)(
  "uses only the %s root convention in a mixed inventory",
  (format) => {
    const result = project(format, `Mixed.${format}`, [
      { path: "Payload/App.app/Info.plist", format: "plist" },
      { path: "Extras/Other.app/Contents/Info.plist", format: "plist" },
      macho("Extras/Other.app/Contents/MacOS/Other"),
      {
        path: "Extras/Other.app/Contents/Resources/app.js",
        format: "javascript-bundle",
      },
    ]);
    expect(result.application_roots).toEqual([
      format === "ipa" ? "Payload/App.app" : "Extras/Other.app",
    ]);
    expect(result.platforms).toEqual([format === "ipa" ? "ios" : "macos"]);
    expect(result.components.javascript).toHaveLength(1);
    expect(result.components.executables).toHaveLength(1);
  },
);

const image = (path: string) => ({ path, format: "mach-o" });
const ruleCoverage = (result: ReturnType<typeof project>) =>
  Object.fromEntries(
    (result.bundle_placement?.rules ?? []).map(
      ({ rule, status, evaluated_bundles: bundles }) => [
        rule,
        [status, bundles],
      ],
    ),
  );

describe("Apple bundle placement findings", () => {
  it("reports Mach-O code in macOS resource, framework-root, and code locations", () => {
    const framework = "Contents/Frameworks/Demo.framework";
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        macho("Contents/Resources/payload.dat"),
        macho("Contents/Resources/libextra.dylib"),
        { path: "Contents/Resources/run.sh" },
        { path: "Contents/Resources/helper.dylib" },
        macho("Contents/Resources/Nested.bundle/Contents/MacOS/Nested"),
        macho("Contents/Resources/Nested.bundle/Contents/MacOS/Tool"),
        { path: "Contents/Resources/Nested.bundle/Contents/Info.plist" },
        { path: "Contents/Resources/app.asar" },
        macho("Contents/Resources/app.asar/addon.node"),
        { path: `${framework}/Demo`, kind: "symlink" },
        { path: `${framework}/Resources`, kind: "symlink" },
        { path: `${framework}/Versions/Current`, kind: "symlink" },
        macho(`${framework}/Versions/A/Demo`),
        { path: `${framework}/Versions/A/Resources/Info.plist` },
        macho(`${framework}/Versions/A/Resources/tool`),
        macho(`${framework}/libstray.dylib`),
        macho("Contents/PlugIns/Group.v2/Inner.bundle/Contents/MacOS/Inner"),
        macho("Contents/PlugIns/Waffles/Belgian.plugin/Contents/MacOS/Belgian"),
        { path: "Contents/PlugIns/Docs/readme.txt" },
        macho("Contents/PlugIns/Good.plugin/Contents/MacOS/Good"),
        macho("Contents/Library/Automator/Act.action/Contents/MacOS/Act"),
      ]),
      true,
    );
    const placement = result.bundle_placement;
    expect(placement?.reference).toBe(
      "https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle",
    );
    expect(placement?.findings).toEqual([
      {
        rules: ["code-in-resource-location"],
        bundle_path: framework,
        bundle_layout: "versioned-framework",
        location: `${framework}/Versions/A/Resources`,
        path: `${framework}/Versions/A/Resources/tool`,
        entry_kind: "file",
        mach_o_image_count: 1,
      },
      {
        rules: ["framework-root-content"],
        bundle_path: framework,
        bundle_layout: "versioned-framework",
        location: framework,
        path: `${framework}/libstray.dylib`,
        entry_kind: "file",
        mach_o_image_count: 1,
      },
      {
        rules: ["grouping-directory-in-code-location", "dotted-directory-name"],
        bundle_path: ".",
        bundle_layout: "macos-deep",
        location: "Contents/PlugIns",
        path: "Contents/PlugIns/Group.v2",
        entry_kind: "directory",
        mach_o_image_count: 1,
      },
      {
        rules: ["grouping-directory-in-code-location"],
        bundle_path: ".",
        bundle_layout: "macos-deep",
        location: "Contents/PlugIns",
        path: "Contents/PlugIns/Waffles",
        entry_kind: "directory",
        mach_o_image_count: 1,
      },
      {
        rules: ["code-in-resource-location"],
        bundle_path: ".",
        bundle_layout: "macos-deep",
        location: "Contents/Resources",
        path: "Contents/Resources/Nested.bundle",
        entry_kind: "directory",
        mach_o_image_count: 2,
      },
      {
        rules: ["code-in-resource-location"],
        bundle_path: ".",
        bundle_layout: "macos-deep",
        location: "Contents/Resources",
        path: "Contents/Resources/libextra.dylib",
        entry_kind: "file",
        mach_o_image_count: 1,
      },
      {
        rules: ["code-in-resource-location"],
        bundle_path: ".",
        bundle_layout: "macos-deep",
        location: "Contents/Resources",
        path: "Contents/Resources/payload.dat",
        entry_kind: "file",
        mach_o_image_count: 1,
      },
    ]);
    expect(ruleCoverage(result)).toEqual({
      "code-in-resource-location": ["complete", 7],
      "standalone-dynamic-library": ["unknown", 0],
      "framework-in-nested-bundle": ["unknown", 0],
      "framework-root-content": ["complete", 1],
      "grouping-directory-in-code-location": ["complete", 7],
      "dotted-directory-name": ["complete", 7],
    });
    for (const { apple_rule: rule } of placement?.rules ?? [])
      expect(rule.length).toBeGreaterThan(0);
    expect(placement?.mach_o_images).toEqual([
      image(`${framework}/Versions/A/Resources/tool`),
      image(`${framework}/libstray.dylib`),
      image("Contents/PlugIns/Group.v2/Inner.bundle/Contents/MacOS/Inner"),
      image("Contents/PlugIns/Waffles/Belgian.plugin/Contents/MacOS/Belgian"),
      image("Contents/Resources/Nested.bundle/Contents/MacOS/Nested"),
      image("Contents/Resources/Nested.bundle/Contents/MacOS/Tool"),
      image("Contents/Resources/libextra.dylib"),
      image("Contents/Resources/payload.dat"),
    ]);
  });
});

describe("Apple bundle placement image records", () => {
  it("lists an image once however many nested findings contain it", () => {
    const outer = "Contents/PlugIns/Group";
    const inner = `${outer}/Inner.bundle/Contents/PlugIns/Sub`;
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        { path: `${outer}/Inner.bundle/Contents/Info.plist`, format: "plist" },
        macho(`${outer}/Inner.bundle/Contents/MacOS/Inner`),
        macho(`${inner}/Deep.bundle/Contents/MacOS/Deep`),
        { path: `${inner}/blob`, format: "unknown" },
      ]),
      true,
    );
    const placement = result.bundle_placement;
    expect(
      placement?.findings.map(({ path, mach_o_image_count: count }) => [
        path,
        count,
      ]),
    ).toEqual([
      [outer, 2],
      [inner, 1],
    ]);
    expect(placement?.mach_o_images).toEqual([
      image(`${outer}/Inner.bundle/Contents/MacOS/Inner`),
      image(`${inner}/Deep.bundle/Contents/MacOS/Deep`),
    ]);
    const grouping = placement?.rules.find(
      ({ rule }) => rule === "grouping-directory-in-code-location",
    );
    expect(grouping?.limitations).toEqual([
      expect.stringMatching(/^1 examined file has no byte-established format/u),
    ]);
  });
});

describe("Apple framework placement", () => {
  it("reports non-version content in a framework's Versions directory", () => {
    const framework = "Fixture.app/Contents/Frameworks/Demo.framework";
    const result = projectEvidence(
      inventoryEvidence("zip", "Fixture.zip", [
        macho("Fixture.app/Contents/MacOS/Fixture"),
        { path: `${framework}/Demo`, kind: "symlink" },
        { path: `${framework}/Headers/Demo.h` },
        macho(`${framework}/Versions/A/Demo`),
        macho(`${framework}/Versions/Current/Demo`),
        { path: `${framework}/Versions/B`, kind: "symlink" },
        { path: `${framework}/Versions/notes.txt` },
      ]),
      true,
    );
    expect(
      result.bundle_placement?.findings.map(
        ({
          rules,
          location,
          path,
          entry_kind: kind,
          mach_o_image_count: images,
        }) => [rules, location, path, kind, images],
      ),
    ).toEqual([
      [
        ["framework-root-content"],
        framework,
        `${framework}/Headers`,
        "directory",
        0,
      ],
      [
        ["framework-root-content"],
        `${framework}/Versions`,
        `${framework}/Versions/B`,
        "symlink",
        0,
      ],
      [
        ["framework-root-content"],
        `${framework}/Versions`,
        `${framework}/Versions/Current`,
        "directory",
        1,
      ],
      [
        ["framework-root-content"],
        `${framework}/Versions`,
        `${framework}/Versions/notes.txt`,
        "file",
        0,
      ],
    ]);
    expect(result.bundle_placement?.mach_o_images).toEqual([
      image(`${framework}/Versions/Current/Demo`),
    ]);
  });
});

describe("Apple bundle placement coverage", () => {
  it("keeps rules partial when examined files have no byte-established format", () => {
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        macho("Contents/MacOS/Fixture"),
        { path: "Contents/Resources/blob", format: "unknown" },
        { path: "Contents/Resources/secret", unavailable: true },
        { path: "Contents/PlugIns/Group/thing", format: "unknown" },
      ]),
      true,
    );
    expect(result.bundle_placement?.findings).toEqual([]);
    expect(ruleCoverage(result)).toMatchObject({
      "code-in-resource-location": ["partial", 1],
      "framework-root-content": ["complete", 0],
      "grouping-directory-in-code-location": ["partial", 1],
    });
    const resources = result.bundle_placement?.rules.find(
      ({ rule }) => rule === "code-in-resource-location",
    );
    expect(resources?.limitations).toEqual([
      expect.stringMatching(/2 examined files.*"Contents\/Resources\/blob"/u),
    ]);
  });

  it("marks every evaluated rule partial when inventory coverage is partial", () => {
    const evidence = inventoryEvidence("directory", "Fixture.app", [
      macho("Contents/MacOS/Fixture"),
    ]);
    const parsed = parseArtifactInventoryEvidence([evidence]);
    const result = projectAppleInventory(
      {
        ...parsed,
        inventory: {
          ...parsed.inventory,
          coverage: { scope: "container-entries", status: "unknown" },
        },
      },
      true,
    );
    if (!result.ok) throw result.error;
    expect(ruleCoverage(result.value)).toMatchObject({
      "code-in-resource-location": ["partial", 1],
      "framework-root-content": ["partial", 0],
      "grouping-directory-in-code-location": ["partial", 1],
      "dotted-directory-name": ["partial", 1],
    });
  });

  it("does not place code below a path that partial inventory pages do not list", () => {
    const evidence = inventoryEvidence("directory", "Fixture.app", [
      { path: "Contents", kind: "directory" },
      { path: "Contents/MacOS", kind: "directory" },
      macho("Contents/MacOS/Fixture"),
      { path: "Contents/PlugIns", kind: "directory" },
      macho("Contents/PlugIns/Inner.bundle/Contents/MacOS/Inner"),
      { path: "Contents/Resources", kind: "directory" },
      macho("Contents/Resources/payload.dat"),
      macho("Contents/Resources/app.asar/addon.node"),
    ]);
    const parsed = parseArtifactInventoryEvidence([evidence]);
    const result = projectAppleInventory(
      {
        ...parsed,
        inventory: {
          ...parsed.inventory,
          coverage: { scope: "container-entries", status: "unknown" },
        },
      },
      true,
    );
    if (!result.ok) throw result.error;
    const placement = result.value.bundle_placement;
    expect(placement?.findings.map(({ path }) => path)).toEqual([
      "Contents/Resources/payload.dat",
    ]);
    expect(placement?.mach_o_images.map(({ path }) => path)).toEqual([
      "Contents/Resources/payload.dat",
    ]);
    const resources = placement?.rules.find(
      ({ rule }) => rule === "code-in-resource-location",
    );
    expect(resources?.evaluated_bundles).toBe(1);
    expect(resources?.limitations).toEqual([
      "Source inventory coverage is partial; absence is unknown.",
      expect.stringMatching(
        /^3 examined paths lie below a path the supplied inventory pages do not list.*"Contents\/PlugIns\/Inner\.bundle"/u,
      ),
    ]);
  });

  it("does not evaluate platform-specific rules from a shallow layout", () => {
    const app = "Payload/Shallow.app";
    const result = projectEvidence(
      inventoryEvidence("ipa", "Shallow.ipa", [
        { path: `${app}/Info.plist`, format: "plist" },
        macho(`${app}/Shallow`),
        macho(`${app}/libloose.dylib`),
        macho(`${app}/Frameworks/libswiftCore.dylib`),
        { path: `${app}/PlugIns/Ext.appex/Info.plist`, format: "plist" },
        macho(`${app}/PlugIns/Ext.appex/Ext`),
        macho(`${app}/PlugIns/Ext.appex/Frameworks/Inner.framework/Inner`),
        macho(`${app}/PlugIns/Group/Late.appex/Late`),
      ]),
      true,
    );
    expect(result.bundle_placement?.findings).toEqual([
      {
        rules: ["grouping-directory-in-code-location"],
        bundle_path: app,
        bundle_layout: "shallow",
        location: `${app}/PlugIns`,
        path: `${app}/PlugIns/Group`,
        entry_kind: "directory",
        mach_o_image_count: 1,
      },
    ]);
    expect(ruleCoverage(result)).toEqual({
      "code-in-resource-location": ["complete", 0],
      "standalone-dynamic-library": ["unknown", 0],
      "framework-in-nested-bundle": ["unknown", 0],
      "framework-root-content": ["complete", 0],
      "grouping-directory-in-code-location": ["complete", 2],
      "dotted-directory-name": ["complete", 2],
    });
    for (const rule of [
      "standalone-dynamic-library",
      "framework-in-nested-bundle",
    ])
      expect(
        result.bundle_placement?.rules.find(
          (candidate) => candidate.rule === rule,
        )?.limitations,
      ).toEqual([
        expect.stringMatching(/platform.*not established.*visionOS/u),
      ]);
  });
});

it("keeps placement unknown for a dotted grouping name on partial pages", () => {
  const grouping = "Contents/PlugIns/Group.bundle";
  const source = parseArtifactInventoryEvidence([
    inventoryEvidence("directory", "Fixture.app", [
      { path: "Contents", kind: "directory" },
      { path: "Contents/PlugIns", kind: "directory" },
      { path: grouping, kind: "directory" },
      macho(`${grouping}/tool`),
    ]),
  ]);
  const result = projectAppleInventory(
    {
      ...source,
      inventory: {
        ...source.inventory,
        coverage: { scope: "container-entries", status: "unknown" },
      },
    },
    true,
  );
  if (!result.ok) throw result.error;
  expect(
    ruleCoverage(result.value)["grouping-directory-in-code-location"],
  ).toEqual(["partial", 1]);
  expect(result.value.bundle_placement?.findings).toEqual([]);
});

describe("Apple bundle placement ownership", () => {
  it("evaluates a dotted directory with bundle anatomy as a bundle", () => {
    const action = "Contents/Library/Automator/Act.action";
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        { path: `${action}/Contents/Info.plist`, format: "plist" },
        macho(`${action}/Contents/MacOS/Act`),
        macho(`${action}/Contents/Resources/stray`),
      ]),
      true,
    );
    expect(result.bundles).toContainEqual(
      expect.objectContaining({
        path: action,
        role: "bundle",
        layout: "macos-deep",
      }),
    );
    expect(result.bundle_placement?.findings).toEqual([
      expect.objectContaining({
        rules: ["code-in-resource-location"],
        bundle_path: action,
        path: `${action}/Contents/Resources/stray`,
      }),
    ]);
  });

  it("recognizes a framework by metadata in any version when the active version is unknown", () => {
    const framework = "Contents/Frameworks/Core.framework";
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        {
          path: `${framework}/Versions/A/Resources/Info.plist`,
          format: "plist",
        },
        {
          path: `${framework}/Versions/B/Resources/Info.plist`,
          format: "plist",
        },
        { path: `${framework}/Versions/A/Core` },
        macho(`${framework}/Versions/A/helper`),
      ]),
      true,
    );
    expect(result.bundles).toContainEqual(
      expect.objectContaining({
        path: framework,
        role: "framework",
        layout: "versioned-framework",
        info_plist_path: null,
      }),
    );
    expect(
      result.bundle_placement?.findings.filter(
        ({ path, rules }) =>
          path === framework &&
          rules.includes("grouping-directory-in-code-location"),
      ),
    ).toEqual([]);
  });

  it("applies framework-only rules to frameworks, not to any Versions directory", () => {
    const root = "Payload/Mobile.app";
    const result = projectEvidence(
      inventoryEvidence("ipa", "Mobile.ipa", [
        { path: `${root}/Info.plist`, format: "plist" },
        macho(`${root}/Mobile`),
        { path: `${root}/Versions/notes.txt` },
        { path: `${root}/Assets.car` },
      ]),
      true,
    );
    expect(result.bundles[0]).toMatchObject({
      path: root,
      role: "application",
      layout: "versioned-framework",
    });
    expect(result.bundle_placement?.findings).toEqual([]);
    expect(ruleCoverage(result)["framework-root-content"]).toEqual([
      "complete",
      0,
    ]);
  });

  it("keeps a repeated inventory path unknown instead of trusting its last occurrence", () => {
    const result = projectEvidence(
      inventoryEvidence("directory", "Fixture.app", [
        { path: "Contents/Info.plist", format: "plist" },
        macho("Contents/MacOS/Fixture"),
        macho("Contents/Resources/payload"),
        { path: "Contents/Resources/payload" },
      ]),
      true,
    );
    expect(result.bundle_placement?.findings).toEqual([]);
    const rule = result.bundle_placement?.rules.find(
      ({ rule }) => rule === "code-in-resource-location",
    );
    expect(rule).toMatchObject({ status: "partial" });
    expect(rule?.limitations).toContainEqual(
      expect.stringContaining("a path the inventory repeats"),
    );
  });

  it("does not place an application found inside an inventoried archive", () => {
    const app = "Fixture.zip/Fixture.app";
    const result = projectEvidence(
      inventoryEvidence("directory", "Downloads", [
        { path: "Fixture.zip" },
        { path: `${app}/Contents/Info.plist`, format: "plist" },
        macho(`${app}/Contents/MacOS/Fixture`),
        macho(`${app}/Contents/Resources/stray`),
      ]),
      true,
    );
    expect(result.bundle_placement?.findings).toEqual([]);
    expect(ruleCoverage(result)["code-in-resource-location"]).toEqual([
      "complete",
      0,
    ]);
  });
});

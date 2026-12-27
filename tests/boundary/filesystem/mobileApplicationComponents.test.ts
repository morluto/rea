import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
  type ZipWriterAddDataOptions,
} from "@zip.js/zip.js";
import { expect, it } from "vitest";

import {
  projectAndroidApplicationEvidence,
  projectHarmonyApplicationEvidence,
} from "../../../src/application/InventoryProjectionEvidence.js";
import { androidApplicationProjectionResultSchema } from "../../../src/domain/android/androidApplication.js";
import { appleApplicationProjectionResultSchema } from "../../../src/domain/apple/appleApplication.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { thinMach } from "../../../src/domain/binaryTarget.fixture.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { harmonyApplicationProjectionResultSchema } from "../../../src/domain/harmony/harmonyApplication.js";
import { javaClassFile } from "../../fixtures/javaClassFile.js";
import {
  minimalElfImage,
  minimalMachoImage,
} from "../../fixtures/nativeHeaders.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  inventoryApplicationPackage,
  projectAppleApplication,
  requireSuccessfulProjection,
} from "../../support/applicationSessionFixture.js";

const projectAndroid = (inventory: Evidence) =>
  androidApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      projectAndroidApplicationEvidence({ inventory_evidence: [inventory] }),
    ).normalized_result,
  );
const projectApple = async (inventory: Evidence) =>
  appleApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      await projectAppleApplication({ inventory_evidence: [inventory] }),
    ).normalized_result,
  );
const projectHarmony = (inventory: Evidence) =>
  harmonyApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      projectHarmonyApplicationEvidence({ inventory_evidence: [inventory] }),
    ).normalized_result,
  );

type Member = readonly [
  path: string,
  content?: string | Uint8Array,
  options?: ZipWriterAddDataOptions,
];

const inventoryOf = async (extension: string, members: readonly Member[]) => {
  const root = await createTestTempDirectory("rea-mobile-components-");
  const path = join(root, `Fixture.${extension}`);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, content, options = {}] of members)
    await writer.add(
      name,
      content === undefined
        ? undefined
        : typeof content === "string"
          ? new TextReader(content)
          : new Uint8ArrayReader(Uint8Array.from(content)),
      content === undefined ? { ...options, directory: true } : options,
    );
  await writeFile(path, await writer.close());
  return inventoryApplicationPackage(path);
};

const harmony = {
  family: "HarmonyOS",
  extension: "hap",
  project: projectHarmony,
  paths: [
    "module.json",
    "ets/modules.abc",
    "libs/arm64-v8a/libflutter.so",
    "assets/main.js",
    "resources.index",
    "resources/base",
    "META-INF/TEST.p7b",
  ],
  nestedCode: "ets/modules.abc/actual.abc",
  runtimeFamilies: ["ark", "flutter", "javascript", "native"],
  nestedRuntime: "ark",
  nestedCategory: "bytecode",
  fileComponents: {
    manifests: ["module.json"],
    bytecode: ["ets/modules.abc"],
    resources: ["resources.index", "resources/base"],
    native_libraries: ["libs/arm64-v8a/libflutter.so"],
    javascript: ["assets/main.js"],
    signing: ["META-INF/TEST.p7b"],
  },
  fileBridges: [
    {
      managed_path: "ets/modules.abc",
      native_path: "libs/arm64-v8a/libflutter.so",
      basis: "napi-library-convention",
    },
  ],
};

const fixtures = [
  {
    family: "Android",
    extension: "apk",
    project: projectAndroid,
    paths: [
      "AndroidManifest.xml",
      "resources.arsc",
      "classes.dex",
      "Main.class",
      "lib/arm64-v8a/libflutter.so",
      "META-INF/TEST.RSA",
    ],
    nestedCode: "classes.dex/actual.dex",
    runtimeFamilies: ["dalvik-art", "flutter", "java-kotlin", "native"],
    nestedRuntime: "dalvik-art",
    nestedCategory: "dex",
    fileComponents: {
      manifests: ["AndroidManifest.xml"],
      resources: ["resources.arsc"],
      dex: ["classes.dex"],
      jvm_classes: ["Main.class"],
      native_libraries: ["lib/arm64-v8a/libflutter.so"],
      javascript: [],
      signing: ["META-INF/TEST.RSA"],
    },
    fileBridges: [
      {
        managed_path: "classes.dex",
        native_path: "lib/arm64-v8a/libflutter.so",
        basis: "flutter-convention",
      },
      {
        managed_path: "Main.class",
        native_path: "lib/arm64-v8a/libflutter.so",
        basis: "flutter-convention",
      },
    ],
  },
  {
    family: "Apple",
    extension: "ipa",
    project: projectApple,
    paths: [
      "Payload/Fixture.app/Info.plist",
      "Payload/Fixture.app/main.js",
      "Payload/Fixture.app/libentry.dylib",
    ],
    nestedCode: "Payload/Fixture.app/main.js/actual.js",
    runtimeFamilies: ["javascript", "native"],
    nestedRuntime: "javascript",
    nestedCategory: "javascript",
    fileComponents: {
      bundle_metadata: ["Payload/Fixture.app/Info.plist"],
      executables: ["Payload/Fixture.app/libentry.dylib"],
      frameworks: [],
      native_libraries: ["Payload/Fixture.app/libentry.dylib"],
      javascript: ["Payload/Fixture.app/main.js"],
      signing: [],
      privileged_helpers: [],
      launchd_plists: [],
      helpers: [],
    },
    fileBridges: [
      {
        source_path: "Payload/Fixture.app/main.js",
        native_path: "Payload/Fixture.app/libentry.dylib",
        basis: "javascript-and-native-content",
      },
    ],
  },
  harmony,
  {
    ...harmony,
    family: "HarmonyOS App Pack",
    extension: "app",
    paths: [...harmony.paths, "entry.hap", "feature.hsp"],
  },
];

it.each(
  fixtures.flatMap((fixture) =>
    (["directories", "files", "nested"] as const).map((mode) => ({
      ...fixture,
      mode,
    })),
  ),
)(
  "keeps $family entry kinds when the component paths are $mode",
  async ({ mode, ...fixture }) => {
    const members = fixture.paths.map((path): Member =>
      mode !== "files"
        ? [`${path}/`]
        : [
            path,
            path.endsWith(".dylib")
              ? thinMach(0xfeedfacf, 0x0100000c)
              : path.endsWith(".so")
                ? minimalElfImage()
                : "opaque fixture content",
          ],
    );
    const inventory = await inventoryOf(fixture.extension, [
      ...members,
      ...(mode === "nested"
        ? [[fixture.nestedCode, "opaque bytecode"] as const]
        : []),
    ]);
    const { occurrences } = artifactInventoryResultSchema.parse(
      inventory.normalized_result,
    );
    for (const member of fixture.paths)
      expect(occurrences, member).toContainEqual(
        expect.objectContaining({
          logical_path: member,
          entry_kind: mode === "files" ? "file" : "directory",
          ...(mode === "files" ? {} : { artifact_format: "directory" }),
        }),
      );

    const projection = await fixture.project(inventory);
    expect(
      Object.fromEntries(
        Object.entries(projection.components).map(([category, components]) => [
          category,
          components.map(({ path }) => path),
        ]),
      ),
    ).toEqual(
      mode === "files"
        ? fixture.fileComponents
        : Object.fromEntries(
            Object.keys(fixture.fileComponents).map((category) => [
              category,
              mode === "nested" && category === fixture.nestedCategory
                ? [fixture.nestedCode]
                : [],
            ]),
          ),
    );
    expect(projection.runtime_families).toEqual(
      mode === "files"
        ? fixture.runtimeFamilies
        : mode === "nested"
          ? [fixture.nestedRuntime]
          : [],
    );
    expect(projection.bridge_candidates).toEqual(
      mode === "files" ? fixture.fileBridges : [],
    );
    expect(projection.coverage).toEqual({
      status: "complete-within-inventory",
      inventory_complete: true,
    });
    if ("packaging_model" in projection) {
      expect(projection.unclassified_components).toEqual([]);
      expect(projection.packaging_model).toBe(
        mode === "files" ? "stage" : "unknown",
      );
      expect(projection.app_pack_children.map(({ path }) => path)).toEqual(
        mode === "files"
          ? fixture.paths.filter((path) => /\.(?:hap|hsp)$/u.test(path))
          : [],
      );
    }
  },
);

const appleFacts = async (inventory: Evidence) => {
  const graph = await projectApple(inventory);
  expect(
    graph.bundles.flatMap((bundle) => bundle.executable_candidates),
  ).toEqual([]);
  return {
    graph,
    facts: {
      platforms: graph.platforms,
      plists: graph.bundles.map((bundle) => bundle.info_plist_path).sort(),
      signing: graph.bundles.flatMap((bundle) => bundle.signing_paths),
    },
  };
};
const harmonyFacts = (inventory: Evidence) => {
  const graph = projectHarmony(inventory);
  for (const child of graph.app_pack_children)
    expect(child.sha256).toBe(
      graph.unavailable_components.length > 0
        ? null
        : createHash("sha256").update("opaque fixture content").digest("hex"),
    );
  return {
    graph,
    facts: {
      model: graph.packaging_model,
      children: graph.app_pack_children.map(({ path }) => path),
    },
  };
};

it.each([
  {
    family: "Apple IPA",
    extension: "ipa",
    paths: ["Payload/Fixture.app/Info.plist"],
    read: appleFacts,
    facts: {
      platforms: ["ios"],
      plists: ["Payload/Fixture.app/Info.plist"],
      signing: [],
    },
  },
  {
    family: "Apple macOS bundle",
    extension: "zip",
    paths: [
      "Fixture.app/Contents/Frameworks/Core.framework/Versions/A/Resources/Info.plist",
      "Fixture.app/Contents/Info.plist",
      "Fixture.app/Contents/_CodeSignature/CodeResources",
    ],
    read: appleFacts,
    facts: {
      platforms: ["macos"],
      plists: [
        "Fixture.app/Contents/Frameworks/Core.framework/Versions/A/Resources/Info.plist",
        "Fixture.app/Contents/Info.plist",
      ],
      signing: ["Fixture.app/Contents/_CodeSignature/CodeResources"],
    },
  },
  {
    family: "Harmony Stage",
    extension: "hap",
    paths: ["module.json"],
    read: harmonyFacts,
    facts: { model: "stage", children: [] },
  },
  {
    family: "Harmony FA",
    extension: "hsp",
    paths: ["config.json"],
    read: harmonyFacts,
    facts: { model: "fa", children: [] },
  },
  {
    family: "Harmony App Pack",
    extension: "app",
    paths: ["entry.hap", "feature.hsp"],
    read: harmonyFacts,
    facts: { model: "unknown", children: ["entry.hap", "feature.hsp"] },
  },
])(
  "derives the same $family path facts from encrypted entries",
  async ({ extension, paths, read, facts: expected }) => {
    for (const encrypted of [false, true]) {
      const { graph, facts } = await read(
        await inventoryOf(
          extension,
          paths.map((path) => [
            path,
            "opaque fixture content",
            encrypted ? { password: "fixture-only" } : {},
          ]),
        ),
      );
      expect(facts).toEqual(expected);
      expect(graph.coverage).toEqual({
        status: encrypted ? "partial" : "complete-within-inventory",
        inventory_complete: true,
      });
      expect(
        graph.unavailable_components.map(({ path }) => path).sort(),
      ).toEqual(encrypted ? paths : []);
      for (const component of graph.unavailable_components)
        expect(component).toMatchObject({
          artifact_id: null,
          sha256: null,
          encrypted: true,
        });
      if (encrypted) expect(Object.values(graph.components).flat()).toEqual([]);
      expect(graph.runtime_families).toEqual([]);
      expect(graph.bridge_candidates).toEqual([]);
    }
  },
);

const androidLibraries = {
  extension: "apk",
  project: projectAndroid,
  scripts: ["classes.dex", "extra.dex"],
  nativeBytes: minimalElfImage(),
  libraries: {
    "lib/arm64-v8a/libcommunity.so": "jni-library-convention",
    "lib/arm64-v8a/libpreact.so": "jni-library-convention",
    "lib/arm64-v8a/libreactivity.so": "jni-library-convention",
    "lib/arm64-v8a/libhermesfake.so": "jni-library-convention",
    "lib/arm64-v8a/libflutter.so.backup.so": "jni-library-convention",
  },
  positives: {
    "lib/arm64-v8a/libreactnativejni.so": "react-native-convention",
    "lib/arm64-v8a/libhermes.so": "react-native-convention",
    "lib/arm64-v8a/libflutter.so": "flutter-convention",
    "lib/arm64-v8a/libunity.so": "unity-convention",
  },
};
const appleLibraries = {
  extension: "ipa",
  project: projectApple,
  scripts: ["Payload/Fixture.app/main.js", "Payload/Fixture.app/extra.js"],
  nativeBytes: minimalMachoImage(),
  libraries: {
    "Payload/Fixture.app/Frameworks/App.framework/App":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/MyApp.framework/MyApp":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/Community.framework/Community":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/Preact.framework/Preact":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/Reactivity.framework/Reactivity":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/HermesExtra.framework/HermesExtra":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/Flutter.framework.backup/Flutter":
      "javascript-and-native-content",
    "Payload/Fixture.app/Frameworks/plain.dylib":
      "javascript-and-native-content",
  },
  positives: {
    "Payload/Fixture.app/Frameworks/React.framework/React":
      "react-native-convention",
    "Payload/Fixture.app/Frameworks/hermes.framework/hermes":
      "react-native-convention",
    "Payload/Fixture.app/Frameworks/Flutter.framework/Flutter":
      "flutter-convention",
    "Payload/Fixture.app/Frameworks/UnityFramework.framework/UnityFramework":
      "unity-convention",
  },
};

it.each(
  [androidLibraries, appleLibraries].flatMap((fixture) => [
    { ...fixture, match: "similar", expected: fixture.libraries },
    { ...fixture, match: "exact", expected: fixture.positives },
  ]),
)(
  "infers $extension frameworks from $match library names",
  async ({ extension, project, scripts, nativeBytes, match, expected }) => {
    const projection = await project(
      await inventoryOf(extension, [
        ...scripts.map((name) => [name, "export const value = 1;"] as const),
        ...Object.keys(expected).map((name) => [name, nativeBytes] as const),
      ]),
    );
    expect(projection.runtime_families).toEqual(
      [
        extension === "apk" ? "dalvik-art" : "javascript",
        "native",
        ...(match === "exact" ? ["flutter", "react-native", "unity"] : []),
      ].sort(),
    );
    expect(projection.bridge_candidates).toHaveLength(
      scripts.length * Object.keys(expected).length,
    );
    expect(projection.bridge_candidates).toEqual(
      expect.arrayContaining(
        Object.entries(expected).flatMap(([native_path, basis]) =>
          scripts.map((script) => ({
            [extension === "apk" ? "managed_path" : "source_path"]: script,
            native_path,
            basis,
          })),
        ),
      ),
    );
    expect(projection.limitations).toContainEqual(
      expect.stringMatching(
        /bridge basis.*inferred.*native path.*every managed component/iu,
      ),
    );
  },
);

it.each([
  { name: "dot-only names", stem: "", dex: [], classes: [], runtimes: [] },
  {
    name: "named files",
    stem: "named",
    dex: ["assets/named.dex"],
    classes: ["assets/named.class"],
    runtimes: ["dalvik-art", "java-kotlin"],
  },
])(
  "classifies Android bytecode suffixes of $name",
  async ({ stem, dex, classes, runtimes }) => {
    const { components, runtime_families } = projectAndroid(
      await inventoryOf("apk", [
        ["AndroidManifest.xml", "fixture"],
        [`assets/${stem}.dex`, "ordinary text"],
        [`assets/${stem}.class`, "ordinary text"],
      ]),
    );
    expect(components.dex.map(({ path }) => path)).toEqual(dex);
    expect(components.jvm_classes.map(({ path }) => path)).toEqual(classes);
    expect(runtime_families).toEqual(runtimes);
  },
);

it("classifies Android bytecode by content over a misleading name", async () => {
  const bytes = javaClassFile();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const paths = ["assets/extra.bin", "assets/misnamed.dex"];
  const { components, runtime_families } = projectAndroid(
    await inventoryOf(
      "apk",
      paths.map((path) => [path, bytes]),
    ),
  );
  expect(components.dex).toEqual([]);
  expect(components.jvm_classes).toMatchObject(
    paths.map((path) => ({ path, format: "jvm-class", sha256 })),
  );
  expect(runtime_families).toEqual(["java-kotlin"]);
});

it("pairs scripts and native files outside an IPA's application root", async () => {
  const { bridge_candidates } = await projectApple(
    await inventoryOf("ipa", [
      ["Payload/Main.app/Info.plist", "<plist><dict/></plist>"],
      ["Extras/Helper.app/Contents/MacOS/Helper", minimalMachoImage()],
      ["Shared/other.js", "console.log(2)"],
    ]),
  );
  expect(bridge_candidates).toEqual([
    {
      source_path: "Shared/other.js",
      native_path: "Extras/Helper.app/Contents/MacOS/Helper",
      basis: "javascript-and-native-content",
    },
  ]);
});

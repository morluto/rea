import { once } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { withArtifactInventoryMembersInScope } from "../../artifacts/inventory/ArtifactInventory.js";
import { inspectPrivacyManifestsInputSchema } from "../../domain/apple/privacyManifestReport.js";
import { zipWith } from "../../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import {
  accessedApi,
  accessedApis,
  importingMacho,
  MACHO_PLATFORM,
} from "../../../tests/fixtures/privacyManifest.js";
import {
  INFO_PLIST,
  plist,
} from "../../../tests/fixtures/provisioningProfile.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../../tests/fixtures/universalMacho.js";
import { PrivacyManifestProvider } from "./PrivacyManifestProvider.js";

type Files = Readonly<Record<string, string | Uint8Array>>;

const MANIFEST = "PrivacyInfo.xcprivacy";

const writeApp = async (
  files: Files,
  links: Readonly<Record<string, string>> = {},
): Promise<string> => {
  const app = join(
    await createTestTempDirectory("rea-privacy-"),
    "Fixture.app",
  );
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(app, path)), { recursive: true });
    await writeFile(join(app, path), content);
  }
  for (const [path, target] of Object.entries(links))
    await symlink(target, join(app, path));
  return app;
};

const inspect = async (
  path: string,
  budgets: Readonly<Record<string, number>> = {},
  signal?: AbortSignal,
) => {
  const provider = new PrivacyManifestProvider(
    withArtifactInventoryMembersInScope,
  );
  try {
    return await provider.inspect(
      inspectPrivacyManifestsInputSchema.parse({ path, ...budgets }),
      signal === undefined ? undefined : { signal },
    );
  } finally {
    await provider.close();
  }
};

const report = async (...input: Parameters<typeof inspect>) => {
  const result = await inspect(...input);
  if (!result.ok) throw result.error;
  return result.value;
};

const iosApp = (
  imports: readonly string[],
  manifest?: string,
  extra: Files = {},
): Promise<string> =>
  writeApp({
    "Info.plist": INFO_PLIST,
    Fixture: importingMacho(imports),
    ...(manifest === undefined ? {} : { [MANIFEST]: manifest }),
    ...extra,
  });

const statuses = ({ bundles }: Awaited<ReturnType<typeof report>>) =>
  bundles.flatMap(({ imports }) =>
    imports.map(({ symbols, status }) => [symbols, status]),
  );

describe("privacy manifests", () => {
  it("joins declared and missing imports with the declaration and its finding", async () => {
    const result = await report(
      await iosApp(
        ["_stat", "_statfs", "_printf"],
        accessedApis(accessedApi("FileTimestamp", ["85F4.1"])),
      ),
    );
    expect(result.bundles).toMatchObject([
      {
        role: "application",
        platforms: ["IOS"],
        applicability: "required",
        manifest: "present",
        imports: [
          {
            symbols: ["_stat"],
            architectures: ["arm64"],
            status: "declared",
            declared_by: ["NSPrivacyAccessedAPITypes[0]"],
          },
          { symbols: ["_statfs"], status: "missing", declared_by: [] },
        ],
      },
    ]);
    expect(result.manifests).toMatchObject([
      {
        path: MANIFEST,
        attribution: "bundle",
        status: "invalid",
        findings: [
          {
            key_path:
              "NSPrivacyAccessedAPITypes[0].NSPrivacyAccessedAPITypeReasons[0]",
            value: "85F4.1",
          },
        ],
      },
    ]);
    expect(result.summary).toEqual({
      manifests: 1,
      invalid_manifests: 1,
      missing_declarations: 1,
    });
  });

  it.each([
    [[], "missing"],
    [["DiskSpace"], "category_ambiguous"],
    [["DiskSpace", "FileTimestamp"], "declared"],
  ])(
    "treats getattrlist with %j declared as %s",
    async (categories, status) => {
      const reasons: Readonly<Record<string, string>> = {
        DiskSpace: "85F4.1",
        FileTimestamp: "C617.1",
      };
      const result = await report(
        await iosApp(
          ["_getattrlist"],
          accessedApis(
            ...categories.map((category) =>
              accessedApi(category, [reasons[category]!]),
            ),
          ),
        ),
      );
      expect(statuses(result)).toEqual([[["_getattrlist"], status]]);
    },
  );

  it("does not accept a manifest in the wrong directory", async () => {
    const misplaced = `Resources/${MANIFEST}`;
    const result = await report(
      await iosApp(["_stat"], undefined, {
        [misplaced]: accessedApis(accessedApi("FileTimestamp", ["C617.1"])),
      }),
    );
    expect(result.bundles).toMatchObject([
      { expected_manifest: MANIFEST, manifest: "absent" },
    ]);
    expect(statuses(result)).toEqual([[["_stat"], "missing"]]);
    expect(result.manifests).toMatchObject([
      { path: misplaced, attribution: "unattributed", status: "valid" },
    ]);
  });

  it("does not call a manifest absent when part of the app was not read", async () => {
    const app = await iosApp(["_stat"]);
    const socket = createServer().listen(join(app, "socket"));
    await once(socket, "listening");
    try {
      expect((await report(app)).bundles).toMatchObject([
        { manifest: "unknown", imports: [{ status: "not_established" }] },
      ]);
    } finally {
      socket.close();
    }
  });

  it("names a resource bundle that declares what the executable imports", async () => {
    const path = `Sdk.bundle/${MANIFEST}`;
    const result = await report(
      await iosApp(["_stat"], undefined, {
        "Sdk.bundle/Info.plist": INFO_PLIST,
        [path]: accessedApis(accessedApi("FileTimestamp", ["C617.1"])),
      }),
    );
    expect(result.bundles).toMatchObject([
      {
        imports: [{ status: "missing", declared_in_resource_bundles: [path] }],
      },
    ]);
    expect(result.manifests).toMatchObject([
      { path, attribution: "resource-bundle" },
    ]);
  });

  it("keeps Objective-C references and unmatched declarations open", async () => {
    const result = await report(
      await iosApp(
        ["_OBJC_CLASS_$_NSUserDefaults"],
        accessedApis(
          accessedApi("UserDefaults", ["CA92.1"]),
          accessedApi("SystemBootTime", ["35F9.1"]),
        ),
      ),
    );
    expect(result.bundles).toMatchObject([
      {
        imports: [
          {
            status: "not_established",
            declared_by: ["NSPrivacyAccessedAPITypes[0]"],
          },
        ],
        declared_without_import: ["NSPrivacyAccessedAPICategorySystemBootTime"],
      },
    ]);
  });

  it("ignores functions that the image defines itself", async () => {
    const app = await writeApp({
      "Info.plist": INFO_PLIST,
      Fixture: importingMacho(["_printf"], { defined: ["_stat"] }),
    });
    expect(statuses(await report(app))).toEqual([]);
  });

  it("reports a manifest that is not a property list and still checks the others", async () => {
    const result = await report(
      await iosApp(["_stat"], "not a property list", {
        [`Sdk.bundle/${MANIFEST}`]: accessedApis(
          accessedApi("DiskSpace", ["85F4.1"]),
        ),
      }),
    );
    expect(result.manifests).toMatchObject([
      {
        path: MANIFEST,
        status: "invalid",
        findings: [{ key_path: "", source: "TN3181" }],
      },
      { path: `Sdk.bundle/${MANIFEST}`, status: "valid" },
    ]);
  });

  it.each([
    [
      "a key without a value",
      "<key>NSPrivacyTracking</key>",
      { status: "invalid", findings: [{ key_path: "", source: "TN3181" }] },
      "missing",
    ],
    [
      "more content than the decoder accepts",
      `<key>NSPrivacyTrackingDomains</key><array>${"<true/>".repeat(140_000)}</array>`,
      { status: "unreadable", reason: expect.stringContaining("decode") },
      "not_established",
    ],
    [
      "a list that is declared twice",
      "<key>NSPrivacyAccessedAPITypes</key><array/><key>NSPrivacyAccessedAPITypes</key><array/>",
      { status: "invalid" },
      "not_established",
    ],
  ])(
    "keeps the other results when a manifest has %s",
    async (name, body, manifest, status) => {
      const other = `Sdk.bundle/${MANIFEST}`;
      const result = await report(
        await iosApp(["_stat"], plist(body), {
          [other]: accessedApis(accessedApi("DiskSpace", ["85F4.1"])),
        }),
      );
      expect(result.manifests).toMatchObject([
        { path: MANIFEST, ...manifest },
        { path: other, status: "valid" },
      ]);
      expect(statuses(result)).toEqual([[["_stat"], status]]);
      expect(
        result.limitations.some((limitation) =>
          limitation.startsWith(`${MANIFEST}: 1 dictionary(ies) declare`),
        ),
      ).toBe(name.includes("twice"));
    },
  );

  it("uses the macOS locations and follows the current framework version", async () => {
    const framework = "Contents/Frameworks/Kit.framework/Versions";
    const macho = (imports: readonly string[]) =>
      importingMacho(imports, { platforms: [MACHO_PLATFORM.macos] });
    const declared = accessedApis(accessedApi("FileTimestamp", ["C617.1"]));
    const result = await report(
      await writeApp(
        {
          "Contents/Info.plist": INFO_PLIST,
          "Contents/MacOS/Fixture": macho(["_statfs"]),
          [`Contents/Resources/${MANIFEST}`]: declared,
          [`${framework}/A/Kit`]: macho([]),
          [`${framework}/B/Kit`]: macho(["_stat"]),
          [`${framework}/B/Resources/Info.plist`]: INFO_PLIST,
          [`${framework}/B/Resources/${MANIFEST}`]: declared,
        },
        { [`${framework}/Current`]: "B" },
      ),
    );
    expect(result.bundles).toMatchObject([
      {
        applicability: "not_required",
        expected_manifest: `Contents/Resources/${MANIFEST}`,
        manifest: "present",
        imports: [{ symbols: ["_statfs"], status: "missing" }],
      },
      {
        expected_manifest: `${framework}/B/Resources/${MANIFEST}`,
        manifest: "present",
        imports: [{ symbols: ["_stat"], status: "declared" }],
      },
    ]);
    expect(result.summary.missing_declarations).toBe(0);
  });

  it.each([
    ["Mac Catalyst", [MACHO_PLATFORM.catalyst], "unknown"],
    ["no platform", [], "unknown"],
    ["two platforms", [MACHO_PLATFORM.ios, MACHO_PLATFORM.macos], "unknown"],
    ["a simulator", [MACHO_PLATFORM.watchosSimulator], "required"],
  ])("sets applicability for %s", async (_name, platforms, applicability) => {
    const app = await writeApp({
      "Info.plist": INFO_PLIST,
      Fixture: importingMacho([], { platforms }),
    });
    expect((await report(app)).bundles).toMatchObject([{ applicability }]);
  });

  it("leaves applicability open when one image does not record its platform", async () => {
    const extra = (platforms: readonly number[]) =>
      iosApp(["_stat"], undefined, {
        "libextra.dylib": importingMacho([], { platforms }),
      });
    expect((await report(await extra([]))).bundles).toMatchObject([
      { platforms: ["IOS"], applicability: "unknown" },
    ]);
    const readable = await extra([MACHO_PLATFORM.ios]);
    expect((await report(readable)).bundles).toMatchObject([
      { applicability: "required" },
    ]);
  });

  it("separates architectures that import different names", async () => {
    const { bytes } = universalMacho([
      {
        bytes: importingMacho(["_stat$INODE64", "_mach_absolute_time"]),
        cpuType: CPU_X86_64,
        cpuSubtype: 3,
      },
      {
        bytes: importingMacho(["_stat", "_mach_absolute_time"]),
        cpuType: CPU_ARM64,
        cpuSubtype: 0,
      },
    ]);
    const app = await writeApp({ "Info.plist": INFO_PLIST, Fixture: bytes });
    const [bundle] = (await report(app)).bundles;
    expect(
      bundle?.imports.map(({ symbols, architectures }) => [
        symbols,
        architectures,
      ]),
    ).toEqual([
      [["_stat$INODE64"], ["x86_64"]],
      [["_mach_absolute_time"], ["x86_64", "arm64"]],
      [["_stat"], ["arm64"]],
    ]);
  });

  it.each(["absent", "beyond-file"] as const)(
    "names an image whose symbol table is %s",
    async (symtab) => {
      const app = await writeApp({
        "Info.plist": INFO_PLIST,
        Fixture: importingMacho(["_stat"], { symtab }),
      });
      const result = await report(app);
      expect(result.unread_images).toMatchObject([
        { path: "Fixture", architecture: "arm64" },
      ]);
      expect(result.bundles).toMatchObject([
        { platforms: ["IOS"], imports: [] },
      ]);
    },
  );

  it("reads an IPA and leaves out only the files above a budget", async () => {
    const root = await createTestTempDirectory("rea-privacy-");
    const ipa = join(root, "Fixture.ipa");
    const app = "Payload/Fixture.app";
    const manifest = accessedApis(accessedApi("FileTimestamp", ["C617.1"]));
    await writeFile(
      ipa,
      await zipWith([
        { name: `${app}/Info.plist`, data: INFO_PLIST },
        { name: `${app}/Fixture`, data: importingMacho(["_stat"]) },
        { name: `${app}/${MANIFEST}`, data: manifest },
      ]),
    );
    const complete = await report(ipa);
    expect(complete.artifact.format).toBe("ipa");
    expect(statuses(complete)).toEqual([[["_stat"], "declared"]]);

    const limited = await report(ipa, {
      max_manifest_bytes: 8,
      max_executable_bytes: 8,
    });
    expect(limited.bundles).toMatchObject([{ manifest: "unknown" }]);
    expect(limited.manifests).toMatchObject([
      {
        status: "unreadable",
        reason: expect.stringContaining("max_manifest_bytes"),
      },
    ]);
    expect(limited.unread_images).toMatchObject([
      { reason: expect.stringContaining("max_executable_bytes") },
    ]);
  });

  it("reads an iOS app that was zipped without a Payload directory", async () => {
    const root = await createTestTempDirectory("rea-privacy-");
    const zip = join(root, "Fixture.zip");
    await writeFile(
      zip,
      await zipWith([
        { name: "build/Fixture.app/Info.plist", data: INFO_PLIST },
        { name: "build/Fixture.app/Fixture", data: importingMacho(["_stat"]) },
        { name: "Notes.app/readme.txt", data: "not an app" },
      ]),
    );
    const result = await report(zip);
    expect(result.artifact.format).toBe("zip");
    expect(result.bundles).toMatchObject([
      {
        path: "build/Fixture.app",
        expected_manifest: `build/Fixture.app/${MANIFEST}`,
        manifest: "absent",
        imports: [{ status: "missing" }],
      },
    ]);
  });

  it.each(["max_entries", "max_total_bytes"])(
    "names %s when the app is larger",
    async (budget) => {
      const app = await iosApp(["_stat"]);
      expect(await inspect(app, { [budget]: 1 })).toMatchObject({
        ok: false,
        error: { limit: { parameter: budget } },
      });
    },
  );

  it("refuses a directory without an app", async () => {
    const root = await createTestTempDirectory("rea-privacy-");
    await writeFile(join(root, "notes.txt"), "nothing here");
    expect(await inspect(root)).toMatchObject({
      ok: false,
      error: { failure: { kind: "unrecognized" } },
    });
  });

  it("returns a cancellation instead of a partial report", async () => {
    const app = await iosApp(["_stat"]);
    expect(await inspect(app, {}, AbortSignal.abort())).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
  });
});

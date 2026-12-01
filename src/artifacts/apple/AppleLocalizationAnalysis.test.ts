import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build, buildBinary } from "plist";
import { expect, it, vi } from "vitest";

import {
  binaryPlistAscii,
  binaryPlistFromObjects,
} from "../../../tests/fixtures/binaryPlistObjectTable.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  appleLocalizationInputSchema,
  appleLocalizationResultSchema,
  type AppleLocalizationResult,
} from "../../domain/apple/appleLocalization.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  ArtifactResourceScope,
  DirectoryArtifactReader,
  translateArtifactFailure,
} from "../../resources/index.js";
import { inspectAppleLocalizations } from "./AppleLocalizationAnalysis.js";

const inspect = async (path: string, options: unknown = {}) => {
  const resources = new ArtifactResourceScope();
  try {
    const result = await inspectAppleLocalizations(
      path,
      appleLocalizationInputSchema.parse(options),
      resources,
    );
    expect(appleLocalizationResultSchema.safeParse(result)).toMatchObject({
      success: true,
    });
    return result;
  } finally {
    await resources.close();
  }
};

const file = async (
  root: string,
  path: string,
  content: string | Uint8Array,
) => {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
};

it("keeps bundle ownership, declaration values, and Interface Builder provenance", async () => {
  const root = await createTestTempDirectory("rea-localization-bundles-");
  const framework = "Fixture.app/Contents/Frameworks/Child.framework";
  await file(
    root,
    "Fixture.app/Contents/Info.plist",
    build({
      CFBundleDevelopmentRegion: "en",
      CFBundleLocalizations: ["es", "fr"],
      CFBundleDisplayName: "Demo",
      Custom: { enabled: true },
    }),
  );
  await file(
    root,
    framework + "/Versions/A/Resources/Info.plist",
    build({
      CFBundleLocalizations: "raw malformed declaration",
      CFBundleDisplayName: "Child",
    }),
  );
  const base = "Fixture.app/Contents/Resources";
  await file(root, base + "/Base.lproj/Main.nib", "inert candidate");
  await file(
    root,
    base + "/fr.lproj/Main.strings",
    Buffer.from(
      '\ufeff/* Translator note */\n/* Class = "NSMenuItem"; title = "Go; now"; ObjectID = "gfa-oA-9cr"; */\n' +
        '"gfa-oA-9cr.title" = "Allez";\n' +
        '"abc-12-xyz.headerCell.title" = "Colonne";\n' +
        '"ordinary.dotted.key" = "Ordinaire";',
      "utf16le",
    ),
  );
  await file(
    root,
    base + "/fr.lproj/InfoPlist.strings",
    build({
      CFBundleDisplayName: "Démo",
      Custom: "Oui",
    }),
  );
  await file(
    root,
    framework + "/Versions/A/Resources/ja.lproj/InfoPlist.strings",
    buildBinary({ CFBundleDisplayName: "子" }),
  );
  const report = await inspect(root);
  const byKey = (key: string, localization: string) =>
    report.entries.find(
      (entry) => entry.key === key && entry.localization === localization,
    );
  expect(report.bundles).toMatchObject([
    { path: ".", info_plist: { status: "absent" }, localizations: [] },
    {
      path: "Fixture.app",
      CFBundleDevelopmentRegion: "en",
      CFBundleLocalizations: ["es", "fr"],
      localizations: [
        { localization: "Base", files: [] },
        {
          localization: "fr",
          files: [
            base + "/fr.lproj/InfoPlist.strings",
            base + "/fr.lproj/Main.strings",
          ],
        },
      ],
    },
    {
      path: framework,
      CFBundleLocalizations: "raw malformed declaration",
      localizations: [{ localization: "ja" }],
    },
  ]);
  expect(report.bundles[2]).not.toHaveProperty("CFBundleDevelopmentRegion");
  expect(byKey("CFBundleDisplayName", "fr")).toMatchObject({
    value: "Démo",
    base_info_plist_value: "Demo",
    source_format: "xml-plist",
  });
  expect(byKey("CFBundleDisplayName", "ja")).toMatchObject({
    value: "子",
    base_info_plist_value: "Child",
    source_format: "binary-plist",
    bundle_path: framework,
  });
  expect(byKey("Custom", "fr")).toMatchObject({
    base_info_plist_value: { enabled: true },
  });
  expect(byKey("gfa-oA-9cr.title", "fr")).toMatchObject({
    value: "Allez",
    encoding: "utf-16le",
    source_format: "openstep-strings",
    comment: expect.stringContaining('title = "Go; now"'),
    interface_builder: {
      class: "NSMenuItem",
      object_id: "gfa-oA-9cr",
      property: "title",
      basis: "export-comment",
      candidate_documents: [base + "/Base.lproj/Main.nib"],
      nskey_match_basis: "observed-convention",
    },
  });
  expect(byKey("abc-12-xyz.headerCell.title", "fr")).toMatchObject({
    interface_builder: {
      basis: "key-shape-inference",
      property: "headerCell.title",
    },
  });
  expect(byKey("ordinary.dotted.key", "fr")).not.toHaveProperty(
    "interface_builder",
  );
});

it("uses the owning framework version for plist values and catalog conflicts", async () => {
  const root = await createTestTempDirectory("rea-localization-framework-");
  const versions = "Sample.framework/Versions";
  const first = versions + "/A/Resources";
  const second = versions + "/B/Resources";
  await file(
    root,
    first + "/Info.plist",
    build({ CFBundleDisplayName: "First" }),
  );
  await file(
    root,
    second + "/Info.plist",
    build({
      CFBundleDisplayName: "Second",
      CFBundleDevelopmentRegion: "fr",
    }),
  );
  const firstInfo = first + "/fr.lproj/InfoPlist.strings";
  const secondInfo = second + "/fr.lproj/InfoPlist.strings";
  await file(root, firstInfo, '"CFBundleDisplayName" = "Premier";');
  await file(root, secondInfo, '"CFBundleDisplayName" = "Deuxième";');
  const catalog = '{"sourceLanguage":"en","version":"1.0","strings":{}}';
  await file(root, first + "/Shared.xcstrings", catalog);
  await file(root, second + "/fr.lproj/Shared.strings", '"hello" = "Salut";');
  await file(root, second + "/Conflict.xcstrings", catalog);
  await file(
    root,
    second + "/fr.lproj/Conflict.strings",
    '"hello" = "Bonjour";',
  );
  const expectedPlistValues = [
    { source_file: firstInfo, base_info_plist_value: "First" },
    { source_file: secondInfo, base_info_plist_value: "Second" },
  ];
  const plistEntries = (report: AppleLocalizationResult) =>
    report.entries.filter(({ table }) => table === "InfoPlist");
  const unresolved = await inspect(root);
  expect(unresolved.bundles).toMatchObject([
    { path: ".", info_plist: { path: null, status: "absent" } },
    {
      path: "Sample.framework",
      info_plist: { path: null, status: "unknown" },
    },
  ]);
  expect(unresolved.limitations).toContainEqual(
    expect.stringContaining("Several framework versions were observed"),
  );
  expect(plistEntries(unresolved)).toMatchObject(expectedPlistValues);
  expect(unresolved.files).toMatchObject([
    { path: first + "/Shared.xcstrings", status: "decoded" },
    { path: firstInfo, status: "decoded" },
    { path: second + "/Conflict.xcstrings", status: "conflict" },
    { path: second + "/fr.lproj/Conflict.strings", status: "conflict" },
    { path: secondInfo, status: "decoded" },
    { path: second + "/fr.lproj/Shared.strings", status: "decoded" },
  ]);

  if (process.platform === "win32") return;
  await symlink("B", join(root, versions, "Current"), "dir");
  const selected = await inspect(root);
  expect(selected.bundles[1]).toMatchObject({
    info_plist: {
      path: second + "/Info.plist",
      status: "decoded",
    },
    CFBundleDevelopmentRegion: "fr",
  });
  expect(plistEntries(selected)).toMatchObject(expectedPlistValues);
});

it.skipIf(process.platform === "win32")(
  "reports a symlinked plist as unresolved even when a lower-priority plist exists",
  async () => {
    const root = await createTestTempDirectory("rea-localization-plist-link-");
    await file(
      root,
      "Resources/Info.plist",
      build({ CFBundleDisplayName: "Fallback" }),
    );
    await file(
      root,
      "Resources/fr.lproj/InfoPlist.strings",
      '"CFBundleDisplayName" = "Nom";',
    );
    await symlink("Missing.plist", join(root, "Info.plist"));
    const report = await inspect(root);
    expect(report.coverage.inventory).toBe("complete");
    expect(report.bundles[0]).toMatchObject({
      info_plist: { path: "Info.plist", status: "unknown" },
    });
    expect(report.limitations).toContainEqual(
      expect.stringMatching(/^Info\.plist:.*symlink was not followed/u),
    );
    expect(report.entries[0]).not.toHaveProperty("base_info_plist_value");
  },
);

const binaryPlistNumberFixture = () => {
  const exact = Buffer.alloc(9);
  exact[0] = 0x13;
  exact.writeBigInt64BE(9007199254740993n, 1);
  const ambiguous = Buffer.alloc(9);
  ambiguous[0] = 0x13;
  ambiguous.writeBigInt64BE(18014398509481985n, 1);
  const collision = Buffer.alloc(9);
  collision[0] = 0x23;
  collision.writeDoubleBE(18014398509481984, 1);
  return binaryPlistFromObjects([
    Buffer.from([0xd3, 1, 2, 3, 4, 6, 7]),
    binaryPlistAscii("Exact"),
    binaryPlistAscii("Ambiguous"),
    binaryPlistAscii("Collision"),
    Buffer.from([0xa1, 5]),
    exact,
    ambiguous,
    collision,
  ]);
};

it.each([
  {
    format: "XML",
    plist: `<plist version="1.0"><dict>
      <key>Exact</key><array><integer>9007199254740993</integer></array>
      <key>Ambiguous</key><integer>18014398509481985</integer>
      <key>Collision</key><real>18014398509481984</real>
      </dict></plist>`,
  },
  { format: "binary", plist: binaryPlistNumberFixture() },
])(
  "keeps exact $format Info.plist integers and reports ambiguous source numbers",
  async ({ plist }) => {
    const root = await createTestTempDirectory(
      "rea-localization-plist-numbers-",
    );
    await file(root, "Info.plist", plist);
    await file(
      root,
      "fr.lproj/InfoPlist.strings",
      '"Exact" = "Exact"; "Ambiguous" = "Ambigu";',
    );
    const report = await inspect(root);
    expect(report.entries).toMatchObject([
      {
        key: "Exact",
        base_info_plist_value: [
          { $plist_type: "integer", decimal: "9007199254740993" },
        ],
      },
      { key: "Ambiguous", base_info_plist_value: 18014398509481984 },
    ]);
    expect(report.limitations).toContainEqual(
      expect.stringMatching(
        /^Info\.plist:.*cannot be associated unambiguously/u,
      ),
    );
  },
);

it("fails closed on duplicates, malformed input, and conflicts while listing unsupported files", async () => {
  const root = await createTestTempDirectory("rea-localization-errors-");
  const duplicate = Buffer.from(buildBinary({ first: "one", other: "two" }));
  duplicate.write("first", duplicate.indexOf("other"));
  await file(root, "Binary.strings", duplicate);
  await file(
    root,
    "Old.strings",
    '"early" = "valid"; "é" = "first"; "\\U00e9" = "duplicate";',
  );
  await file(
    root,
    "Xml.strings",
    '<plist version="1.0"><dict><key>same</key><string>a</string><key>same</key><string>b</string></dict></plist>',
  );
  await file(
    root,
    "Json.xcstrings",
    '{"sourceLanguage":"en","version":"1.0","strings":{"a":{},"\\u0061":{}}}',
  );
  await file(
    root,
    "Truncated.strings",
    '"early" = "valid"; "last" = "unterminated',
  );
  await file(
    root,
    "Encoded.strings",
    Buffer.from([0xff, 0xfe, 0, 0, 0x22, 0, 0, 0]),
  );
  await file(root, "Strings.loctable", buildBinary({}));
  await file(
    root,
    "Conflict.xcstrings",
    '{"sourceLanguage":"en","version":"1.0","strings":{}}',
  );
  await file(root, "fr.lproj/Conflict.strings", '"x" = "ambiguous";');
  const good = Buffer.from(
    '\ufeff// A phrase\n"key";\n"text" = "one\\n\\"two\\"";',
    "utf16le",
  ).swap16();
  const standalone = await file(root, "fr.lproj/Valid.strings", good);
  const report = await inspect(root, { max_entries: 1 });
  expect(report.files.map(({ path, status }) => [path, status])).toEqual([
    ["Binary.strings", "invalid"],
    ["Conflict.xcstrings", "conflict"],
    ["Encoded.strings", "unsupported"],
    ["Json.xcstrings", "invalid"],
    ["Old.strings", "invalid"],
    ["Strings.loctable", "unsupported"],
    ["Truncated.strings", "invalid"],
    ["Xml.strings", "invalid"],
    ["fr.lproj/Conflict.strings", "conflict"],
    ["fr.lproj/Valid.strings", "decoded"],
  ]);
  expect(report.coverage).toMatchObject({
    inventory: "complete",
    decoding: "partial",
    files_seen: 10,
    files_decoded: 1,
    total_entries: 2,
    returned_entries: 1,
    matching_entries: 2,
    next_offset: 1,
    entries_truncated: true,
  });
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/Old\.strings.*duplicate/u),
      expect.stringMatching(/Json\.xcstrings.*duplicate/u),
      expect.stringMatching(/Conflict\.xcstrings.*coexist/u),
      expect.stringMatching(/Strings\.loctable.*without decoding/u),
    ]),
  );
  expect(report.entries).toMatchObject([
    {
      key: "key",
      value: "key",
      comment: "A phrase",
      encoding: "utf-16be",
    },
  ]);
  const page = await inspect(standalone, { offset: 1 });
  expect(page.files).toMatchObject([{ sha256: sha256Hex(good) }]);
  expect(page.entries).toMatchObject([
    {
      key: "text",
      value: 'one\n"two"',
      bundle_path: null,
      localization: "fr",
      source_file: "Valid.strings",
    },
  ]);
});

const unit = (value: string) => ({
  stringUnit: { state: "translated", value },
});

it("searches nested variants and keeps missing plural fallbacks visible", async () => {
  const root = await createTestTempDirectory("rea-localization-variants-");
  const curr = await file(
    root,
    "Catalog.xcstrings",
    JSON.stringify({
      sourceLanguage: "en",
      version: "1.1",
      strings: {
        "file count": {
          comment: "Shown in the sidebar",
          localizations: {
            fr: {
              variations: {
                device: {
                  iphone: {
                    variations: {
                      plural: {
                        one: unit("un fichier"),
                        other: unit("plusieurs fichiers"),
                      },
                    },
                  },
                  other: unit("Documents"),
                },
              },
            },
          },
        },
        unresolved: {},
      },
    }),
  );
  await file(
    root,
    "Rules.stringsdict",
    build({
      instruction: {
        NSStringDeviceSpecificRuleType: {
          iphone: {
            NSStringLocalizedFormatKey: "%#@files@",
            files: {
              NSStringFormatSpecTypeKey: "NSStringPluralRuleType",
              NSStringFormatValueTypeKey: "lld",
              one: "1 fichier",
            },
          },
        },
      },
      heading: {
        NSStringVariableWidthRuleType: { "2": "Hi", "10": "Greetings" },
      },
    }),
  );
  const catalog = await inspect(curr, {
    key_filter: "count",
    value_filter: "plusieurs",
  });
  expect(catalog.coverage).toMatchObject({
    total_entries: 2,
    matching_entries: 1,
  });
  expect(catalog.entries).toMatchObject([
    {
      key: "file count",
      source_language: "en",
      version: "1.1",
      localization: "fr",
      comment: "Shown in the sidebar",
      variations: [
        {
          kind: "device",
          cases: {
            iphone: {
              variations: [
                {
                  kind: "plural",
                  cases: { one: { value: "un fichier", state: "translated" } },
                },
              ],
            },
          },
        },
      ],
    },
  ]);
  const rules = await inspect(root, {
    key_filter: "instruction",
    value_filter: "fichier",
  });
  expect(rules.coverage).toMatchObject({
    total_entries: 4,
    matching_entries: 1,
    plural_rules_missing_other: 1,
  });
  expect(rules.entries[0]?.variations).toMatchObject([
    {
      kind: "device",
      cases: {
        iphone: {
          format_key: "%#@files@",
          variables: [
            {
              name: "files",
              spec_type: "NSStringPluralRuleType",
              value_type: "lld",
              variation: {
                kind: "plural",
                missing_other: true,
                cases: { one: { value: "1 fichier" } },
              },
            },
          ],
        },
      },
    },
  ]);
  expect(
    (await inspect(root, { value_filter: "Greetings" })).entries,
  ).toMatchObject([
    {
      key: "heading",
      variations: [
        {
          kind: "width",
          cases: { "2": { value: "Hi" }, "10": { value: "Greetings" } },
        },
      ],
    },
  ]);
});

it("keeps known file paths when a budget stops inspection", async () => {
  const root = await createTestTempDirectory("rea-localization-limits-");
  await file(root, "A.strings", '"a" = "first";');
  await file(root, "B.strings", '"b" = "second";');
  const report = await inspect(root, { max_files: 1, max_entry_bytes: 1 });
  expect(report.coverage).toMatchObject({
    files_seen: 2,
    files_attempted: 1,
    files_truncated: 1,
    total_entries: 1,
    matching_entries: 1,
    returned_entries: 0,
    entry_bytes_limited: true,
    entries_truncated: true,
  });
  expect(report.files).toMatchObject([
    { path: "A.strings", status: "decoded" },
    {
      path: "B.strings",
      status: "limit",
      limitation: expect.stringContaining("max_files"),
    },
  ]);
  const byteLimited = await inspect(root, {
    max_input_bytes: Buffer.byteLength('"a" = "first";'),
  });
  expect(byteLimited.files).toMatchObject([
    { path: "A.strings", status: "decoded" },
    {
      path: "B.strings",
      status: "limit",
      limitation: expect.stringContaining("max_input_bytes"),
    },
  ]);
  expect(byteLimited.coverage).toMatchObject({
    files_truncated: 1,
    total_entries: 1,
  });
  const limited = await inspect(root, { max_members: 1 });
  expect(limited.coverage.inventory).toBe("unknown");
  expect(limited.limitations).toContainEqual(
    expect.stringContaining("max_members"),
  );
});

it.skipIf(process.platform === "win32")(
  "records table symlinks with no content read",
  async () => {
    const root = await createTestTempDirectory("rea-localization-links-");
    await file(root, "fr.lproj/Value.strings", '"visible" = "Bonjour";');
    await symlink("Value.strings", join(root, "fr.lproj/Alias.strings"));
    const report = await inspect(root);
    expect(report.files).toMatchObject([
      { path: "fr.lproj/Alias.strings", status: "not-followed" },
      { path: "fr.lproj/Value.strings", status: "decoded" },
    ]);
    expect(report.entries).toMatchObject([
      { key: "visible", value: "Bonjour" },
    ]);
  },
);

it("preserves a completed report across late cancellation and reader cleanup retry", async () => {
  const root = await createTestTempDirectory("rea-localization-finalization-");
  await file(root, "Localizable.strings", '"key" = "verified";');
  const caller = new AbortController();
  const reason = { stage: "final reader close" };
  const resources = new ArtifactResourceScope();
  const close = vi
    .spyOn(DirectoryArtifactReader.prototype, "close")
    .mockImplementationOnce(async () => {
      caller.abort(reason);
      throw new Error("controlled close failure");
    });
  try {
    const failure: unknown = await inspectAppleLocalizations(
      root,
      appleLocalizationInputSchema.parse({}),
      resources,
      caller.signal,
    ).catch((cause: unknown) => cause);
    const error = translateArtifactFailure(
      "inspect_apple_localizations",
      root,
      failure,
    );
    expect(error).toMatchObject({
      cause: reason,
      cleanupIncomplete: true,
      partialObservation: { entries: [{ key: "key", value: "verified" }] },
    });
    expect(resources.hasPending).toBe(true);
    await resources.close();
    expect(error.cleanupIncomplete).toBe(false);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    close.mockRestore();
    await resources.close();
  }
});

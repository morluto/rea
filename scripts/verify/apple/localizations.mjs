#!/usr/bin/env node

import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "plist";

import {
  artifactCliEvidence,
  artifactMcpCall,
  artifactMcpResult,
  withBundleResourcesMcp,
} from "../../lib/artifact-e2e.mjs";
import { sha256File } from "../../lib/verifier-file-sha256.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "../../lib/verifier-fixture.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";

const name = "inspect_apple_localizations";
const command = "inspect-apple-localizations";
const main = fileURLToPath(
  new URL(
    "../../../tests/conformance/apple-localization/Main.xib",
    import.meta.url,
  ),
);
const unit = (value) => ({ stringUnit: { value, state: "translated" } });
const plural = (one, other) => ({
  variations: { plural: { one: unit(one), other: unit(other) } },
});
const catalog = (strings) =>
  JSON.stringify({ sourceLanguage: "en", version: "1.0", strings });

const buildFixture = async (root, commands) => {
  const run = (arguments_) =>
    commands.exec("xcrun", arguments_, { timeout: 60_000 });
  const app = join(root, "Fixture.app");
  const resources = join(app, "Contents", "Resources");
  const base = join(resources, "Base.lproj");
  await mkdir(base, { recursive: true });
  await mkdir(join(app, "Contents", "MacOS"));
  await copyFile("/bin/ls", join(app, "Contents", "MacOS", "Fixture"));
  await writeFile(
    join(app, "Contents", "Info.plist"),
    build({
      CFBundleExecutable: "Fixture",
      CFBundleIdentifier: "dev.rea.localization-fixture",
      CFBundleDevelopmentRegion: "en",
      CFBundleDisplayName: "Demo",
    }),
  );
  const localizable = join(root, "Localizable.xcstrings");
  const info = join(root, "InfoPlist.xcstrings");
  await writeFile(
    localizable,
    catalog({
      greeting: {
        comment: "Welcome greeting",
        localizations: { en: unit("Hello"), fr: unit("Bonjour") },
      },
      "%lld files": {
        localizations: {
          en: plural("%lld file", "%lld files"),
          fr: plural("%lld fichier", "%lld fichiers"),
        },
      },
      device: {
        localizations: {
          fr: {
            variations: {
              device: { iphone: unit("Téléphone"), other: unit("Appareil") },
            },
          },
        },
      },
    }),
  );
  await writeFile(
    info,
    catalog({
      CFBundleDisplayName: { localizations: { fr: unit("Démo") } },
      NSCameraUsageDescription: {
        localizations: { fr: unit("Scanner un document") },
      },
    }),
  );
  for (const path of [localizable, info])
    await run([
      "xcstringstool",
      "compile",
      path,
      "-o",
      resources,
      "--serialization-format",
      "binary",
    ]);
  await run(["ibtool", "--compile", join(base, "Main.nib"), main]);
  await run([
    "ibtool",
    "--export-strings-file",
    join(resources, "fr.lproj", "Main.strings"),
    main,
  ]);

  return { app, localizable };
};

const objectKey = "gfa-oA-9cr.title";
const verifyCompiled = (report) => {
  const byFrenchKey = (key) =>
    report.entries.find(
      (entry) =>
        entry.key === key &&
        entry.localization === "fr" &&
        entry.source_file.endsWith(".strings"),
    );
  assert.deepEqual(report.limitations, []);
  assert.deepEqual(
    report.bundles[0].localizations.map(({ localization }) => localization),
    ["Base", "en", "fr"],
  );
  assert.equal(report.bundles[0].CFBundleDevelopmentRegion, "en");
  assert.equal(byFrenchKey("greeting").value, "Bonjour");
  assert.equal(byFrenchKey("greeting").source_format, "binary-plist");
  assert.equal(byFrenchKey("CFBundleDisplayName").value, "Démo");
  assert.equal(
    byFrenchKey("CFBundleDisplayName").base_info_plist_value,
    "Demo",
  );
  const pluralEntry = report.entries.find(
    ({ key, localization }) => key === "%lld files" && localization === "fr",
  );
  assert.equal(pluralEntry.format_key, "%#@value@");
  assert.deepEqual(pluralEntry.variables, [
    {
      name: "value",
      spec_type: "NSStringPluralRuleType",
      value_type: "lld",
      variation: {
        kind: "plural",
        cases: {
          one: { value: "%lld fichier" },
          other: { value: "%lld fichiers" },
        },
      },
    },
  ]);
  const device = report.entries.find(
    ({ key, source_file }) =>
      key === "device" && source_file.endsWith(".stringsdict"),
  );
  assert.deepEqual(device.variations, [
    { kind: "device", cases: { iphone: { value: "Téléphone" } } },
  ]);

  const exported = byFrenchKey(objectKey);
  assert.equal(exported.encoding, "utf-16le");
  assert.deepEqual(exported.interface_builder, {
    object_id: "gfa-oA-9cr",
    property: "title",
    class: "NSMenuItem",
    basis: "export-comment",
    candidate_documents: ["Contents/Resources/Base.lproj/Main.nib"],
    nskey_match_basis: "observed-convention",
  });
};

const verifySource = async (localizable, commands) => {
  const sourceEvidence = await artifactCliEvidence(
    command,
    localizable,
    ["--value-filter", "%lld fichiers"],
    { commands },
  );
  const sourceReport = sourceEvidence.normalized_result;
  const [sourceEntry] = sourceReport.entries;
  assert.equal(sourceReport.coverage.matching_entries, 1);
  assert.equal(sourceEntry.source_language, "en");
  assert.equal(sourceEntry.version, "1.0");
  assert.deepEqual(sourceEntry.variations, [
    {
      kind: "plural",
      cases: {
        one: { value: "%lld fichier", state: "translated" },
        other: { value: "%lld fichiers", state: "translated" },
      },
    },
  ]);
  assert.equal(sourceReport.files[0].sha256, await sha256File(localizable));

  return sourceReport;
};

const verifyMcp = async ({
  app,
  localizable,
  report,
  sourceReport,
  commands,
}) =>
  withBundleResourcesMcp(
    app,
    async (client) => {
      assert.deepEqual(await artifactMcpResult(client, name), report);
      const nib = await artifactMcpResult(client, "decode_interface_builder");
      assert.ok(
        nib.graph.nodes.some(
          (node) => node.attributes.nibValues?.NSKey === objectKey,
        ),
      );
      const closed = await artifactMcpCall(client, {
        name: "close_binary",
        arguments: {},
      });
      assert.notEqual(closed.isError, true);
      assert.deepEqual(
        await artifactMcpResult(client, name, {
          path: localizable,
          value_filter: "%lld fichiers",
        }),
        sourceReport,
      );
      const opened = await artifactMcpCall(client, {
        name: "open_binary",
        arguments: { path: app },
      });
      assert.notEqual(opened.isError, true);
      assert.deepEqual(await artifactMcpResult(client, name), report);
      const selected = await artifactMcpCall(client, {
        name,
        arguments: { path: app },
      });
      assert.notEqual(selected.isError, true);
      assert.equal(selected.structuredContent.caller_input_path, app);
      assert.equal(selected.structuredContent.subject.identity.kind, "unknown");
      assert.deepEqual(selected.structuredContent.normalized_result, report);
    },
    { commands },
  );
const fixture = await VerifierFixture.open({
  prefix: "rea-apple-localization-",
});
await withVerifierFixture(fixture, async () => {
  const commands = await createVerifierCommands();
  fixture.releaseAfter(() => commands.close());
  const { app, localizable } = await buildFixture(fixture.path, commands);
  const { normalized_result: report } = await artifactCliEvidence(
    command,
    app,
    [],
    { commands },
  );
  verifyCompiled(report);
  const sourceReport = await verifySource(localizable, commands);
  await verifyMcp({ app, localizable, report, sourceReport, commands });
  console.log(
    "Apple localization CLI/MCP verified with Xcode binary plists, a source catalog and an exported Interface Builder table.",
  );
});

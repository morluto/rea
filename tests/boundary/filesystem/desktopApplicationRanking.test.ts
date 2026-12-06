import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createDesktopApplicationService } from "../../../src/composition/desktop.js";
import { desktopApplicationSchema } from "../../../src/domain/desktopApplication.js";
import { buildManagedPeFixture } from "../../../src/dotnet/ManagedPe.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const inspect = async (path: string) => {
  const service = createDesktopApplicationService();
  try {
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    return desktopApplicationSchema.parse(result.value.normalized_result);
  } finally {
    await service.close();
  }
};
const put = async (root: string, path: string, bytes: Buffer | string) => {
  const destination = join(root, path);
  await mkdir(join(destination, ".."), { recursive: true });
  await writeFile(destination, bytes);
};

/** A complete PE image whose CLI directory is cleared: a native Windows image. */
const nativePe = (): Buffer => {
  const bytes = buildManagedPeFixture({ references: [] });
  const pe = bytes.readUInt32LE(0x3c);
  const optional = pe + 24;
  const directories =
    optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
  bytes.fill(0, directories + 14 * 8, directories + 15 * 8);
  return bytes;
};

const pathsOf = (
  report: ReturnType<typeof desktopApplicationSchema.parse>,
  fileIds: readonly string[],
) => {
  const paths = new Map(report.files.map((file) => [file.file_id, file.path]));
  return fileIds.map((id) => paths.get(id));
};

it("recognises a native Qt release and points at its main executable", async () => {
  const root = await createTestTempDirectory("rea-desktop-native-qt-");
  await put(root, "x64dbg.exe", nativePe());
  await put(root, "Qt5Core.dll", nativePe());
  await put(root, "Qt5Widgets.dll", nativePe());
  await put(root, "platforms/qwindows.dll", nativePe());
  await put(root, "vcruntime140.dll", nativePe());
  await put(root, "plugins/helper.exe", nativePe());
  await put(root, "README.txt", "notes");
  const report = await inspect(root);
  expect(report.candidates).toHaveLength(1);
  expect(report.candidates[0]).toMatchObject({
    family: "native",
    confidence: "inferred",
  });
  // The shallowest executable is the main one; nested tools are not.
  expect(pathsOf(report, report.candidates[0]!.basis_file_ids)).toEqual([
    "x64dbg.exe",
  ]);
  expect(
    report.components.map(({ name, category }) => [name, category]),
  ).toEqual([
    ["Qt", "ui-framework"],
    ["Microsoft Visual C++ runtime", "runtime-library"],
  ]);
  const qt = report.components.find(({ name }) => name === "Qt")!;
  expect(pathsOf(report, qt.basis_file_ids).sort()).toEqual([
    "Qt5Core.dll",
    "platforms/qwindows.dll",
  ]);
  expect(
    report.next_probes.map((probe) => [
      probe.operation,
      pathsOf(report, [probe.file_id])[0],
      probe.priority,
    ]),
  ).toEqual([
    ["inspect_pe_imports", "x64dbg.exe", "application"],
    ["inspect_pe_resources", "x64dbg.exe", "application"],
  ]);
});

it("names shipped crash-reporting, analytics and update services by their file conventions", async () => {
  const root = await createTestTempDirectory("rea-desktop-services-");
  const app = "Notes.app/Contents";
  await put(root, `${app}/MacOS/Notes`, "main");
  for (const framework of [
    "Sentry.framework",
    "FirebaseCrashlytics.framework",
    "FirebaseAnalytics.framework",
    "Sparkle.framework",
  ])
    await put(
      root,
      `${app}/Frameworks/${framework}/Versions/A/Resources/Info.plist`,
      "plist",
    );
  await put(root, `${app}/Resources/app-update.yml`, "provider: generic");
  await put(root, "win/Tool.exe", nativePe());
  await put(root, "win/sentry.dll", nativePe());
  await put(root, "win/BugSplat64.dll", nativePe());
  await put(root, "win/BsSndRpt64.exe", nativePe());
  await put(root, "win/WinSparkle.dll", nativePe());
  await put(root, "win/Microsoft.AppCenter.Analytics.dll", nativePe());
  // Look-alikes of service files are not service markers.
  await put(root, "win/update.exe", nativePe());
  await put(root, "win/sentry-notes.txt", "notes");
  await put(root, "win/app-update.yml", "not under resources");
  const report = await inspect(root);
  const services = report.components.filter(({ category }) =>
    ["crash-reporting", "analytics", "auto-update"].includes(category),
  );
  expect(services.map(({ name, category }) => [name, category])).toEqual([
    ["Sentry", "crash-reporting"],
    ["BugSplat", "crash-reporting"],
    ["Firebase Crashlytics", "crash-reporting"],
    ["App Center Analytics", "analytics"],
    ["Firebase Analytics", "analytics"],
    ["Sparkle", "auto-update"],
    ["WinSparkle", "auto-update"],
    ["electron-updater", "auto-update"],
  ]);
  const basis = (name: string) =>
    pathsOf(
      report,
      services.find((service) => service.name === name)!.basis_file_ids,
    ).sort();
  expect(basis("Sentry")).toEqual([
    `${app}/Frameworks/Sentry.framework`,
    "win/sentry.dll",
  ]);
  expect(basis("BugSplat")).toEqual([
    "win/BsSndRpt64.exe",
    "win/BugSplat64.dll",
  ]);
  expect(basis("electron-updater")).toEqual([
    `${app}/Resources/app-update.yml`,
  ]);
  for (const service of services)
    expect(service).toMatchObject({
      confidence: "inferred",
      runtime_presence: "unknown",
    });
});

const SERVICE_FILES = [
  ["Sentry", "crash-reporting", "sentry.dll"],
  ["Sentry", "crash-reporting", "libsentry.so"],
  ["Sentry", "crash-reporting", "libsentry.dylib"],
  ["Sentry", "crash-reporting", "Sentry.framework"],
  ["BugSplat", "crash-reporting", "BugSplat.dll"],
  ["BugSplat", "crash-reporting", "BugSplat64.dll"],
  ["BugSplat", "crash-reporting", "BugSplatRc.dll"],
  ["BugSplat", "crash-reporting", "BugSplatRc64.dll"],
  ["BugSplat", "crash-reporting", "BsSndRpt.exe"],
  ["BugSplat", "crash-reporting", "BsSndRpt64.exe"],
  ["Firebase Crashlytics", "crash-reporting", "FirebaseCrashlytics.framework"],
  ["Firebase Crashlytics", "crash-reporting", "Crashlytics.framework"],
  ["Bugsnag", "crash-reporting", "Bugsnag.dll"],
  ["Bugsnag", "crash-reporting", "Bugsnag.framework"],
  ["App Center Crashes", "crash-reporting", "Microsoft.AppCenter.Crashes.dll"],
  ["App Center Crashes", "crash-reporting", "AppCenterCrashes.framework"],
  ["App Center Analytics", "analytics", "Microsoft.AppCenter.Analytics.dll"],
  ["App Center Analytics", "analytics", "AppCenterAnalytics.framework"],
  ["Firebase Analytics", "analytics", "FirebaseAnalytics.framework"],
  ["Mixpanel", "analytics", "Mixpanel.framework"],
  ["Sparkle", "auto-update", "Sparkle.framework"],
  ["WinSparkle", "auto-update", "WinSparkle.dll"],
  ["electron-updater", "auto-update", "resources/app-update.yml"],
] as const;

it.each(SERVICE_FILES)(
  "names %s (%s) from %s alone",
  async (name, category, path) => {
    const root = await createTestTempDirectory("rea-desktop-service-file-");
    // A framework is a directory; give it content so the entry exists.
    await put(
      root,
      path.endsWith(".framework") ? `${path}/Resources/Info.plist` : path,
      "content",
    );
    const report = await inspect(root);
    expect(
      report.components.map((component) => [
        component.name,
        component.category,
        pathsOf(report, component.basis_file_ids),
      ]),
    ).toEqual([[name, category, [path]]]);
  },
);

it("ranks a self-contained .NET release's own assemblies above counted runtime facades", async () => {
  const root = await createTestTempDirectory("rea-desktop-dotnet-rank-");
  const assembly = buildManagedPeFixture({ references: ["System.Runtime"] });
  for (const name of [
    "BeaconLib.dll",
    "Microsoft.Win32.Primitives.dll",
    "OpenRA.Game.dll",
    "RedAlert.dll",
    "System.Private.Xml.Linq.dll",
    "System.Xml.dll",
    "mscorlib.dll",
  ])
    await put(root, name, assembly);
  await put(root, "OpenRA.Game.pdb", "pdb");
  await put(root, "RedAlert.runtimeconfig.json", "{}");
  await put(root, "RedAlert.deps.json", "{}");
  const report = await inspect(root);
  expect(report.candidates.map(({ family }) => family)).toEqual(["dotnet"]);
  const rows = report.next_probes.map((probe) => [
    probe.operation,
    pathsOf(report, [probe.file_id])[0],
    probe.priority,
  ]);
  // The fixture embeds a manifest resource, so each assembly also gets a
  // resource inventory probe beside its metadata probe.
  expect(rows).toEqual([
    ["inspect_managed_artifact", "OpenRA.Game.dll", "application"],
    ["inspect_artifact", "OpenRA.Game.dll", "application"],
    ["inspect_managed_artifact", "RedAlert.dll", "application"],
    ["inspect_artifact", "RedAlert.dll", "application"],
    ["inspect_managed_artifact", "BeaconLib.dll", "dependency"],
    ["inspect_artifact", "BeaconLib.dll", "dependency"],
  ]);
  expect(report.deferred_probes).toEqual([
    expect.objectContaining({
      operation: "inspect_managed_artifact",
      reason: "runtime-facade",
      count: 4,
    }),
  ]);
});

it("gives each Godot pack carrier a selection probe for its inventory", async () => {
  const root = await createTestTempDirectory("rea-desktop-godot-probe-");
  const pck = Buffer.alloc(20);
  pck.write("GDPC");
  pck.writeUInt32LE(2, 4);
  pck.writeUInt32LE(4, 8);
  await put(root, "Pixelorama.exe", nativePe());
  await put(root, "Pixelorama.pck", pck);
  const report = await inspect(root);
  expect(report.candidates.map(({ family }) => family)).toEqual(["godot"]);
  expect(
    report.next_probes.map((probe) => [
      probe.operation,
      pathsOf(report, [probe.file_id])[0],
    ]),
  ).toEqual([["open_binary", "Pixelorama.pck"]]);
  expect(report.next_probes[0]!.rationale).toContain("inspect_artifact");
});

it.each([
  "wxmsw32u_core_vc14x_x64.dll",
  "libwx_gtk3u_core-3.2.so.0",
  "libwx_baseu-3.2.so.0",
  "libwx_osx_cocoau_core-3.2.dylib",
])("marks %s as wxWidgets", async (name) => {
  const root = await createTestTempDirectory("rea-desktop-wx-");
  await put(root, name, "library");
  const report = await inspect(root);
  expect(report.components.map(({ name: marker }) => marker)).toEqual([
    "wxWidgets",
  ]);
});

it("reads Unix mains without relying on host executable marking", async () => {
  const root = await createTestTempDirectory("rea-desktop-unix-main-");
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  const macho = Buffer.alloc(64);
  macho.writeUInt32LE(0xfeedfacf);
  // Written without the executable bit, as on a Windows host.
  await put(root, "game", elf);
  await put(root, "Game.app/Contents/MacOS/Game", macho);
  const report = await inspect(root);
  expect(report.candidates.map(({ family }) => family)).toEqual(["native"]);
  expect(pathsOf(report, report.candidates[0]!.basis_file_ids)).toEqual([
    "game",
  ]);
  const examined = report.files
    .filter((file) => file.read_status === "examined")
    .map((file) => file.path)
    .sort();
  expect(examined).toEqual(["Game.app/Contents/MacOS/Game", "game"]);
  expect(report.next_probes.map(({ operation }) => operation)).toEqual([
    "inspect_binary_hardening",
    "open_binary",
  ]);
});

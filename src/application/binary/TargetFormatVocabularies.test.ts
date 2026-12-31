import { describe, expect, expectTypeOf, it } from "vitest";

import {
  analysisSnapshotSchema,
  snapshotTarget,
} from "../../domain/analysisSnapshot.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import { openBinaryInputSchema } from "../../contracts/sessionLifecycleInputs.js";
import { createEvidence, parseEvidence } from "../../domain/evidence.js";
import { espAppTargetFixture } from "../../domain/espAppTarget.fixture.js";
import {
  createImmutableEvidenceBundle,
  parseEvidenceBundle,
} from "../../domain/evidenceBundle.js";
import { rawLoadAtEntry } from "../../domain/rawBinary.fixture.js";
import type {
  BINARY_TARGET_FORMAT_KINDS,
  TargetFormat,
} from "../../domain/targetFormats.js";
import { binaryTargetSummary } from "./BinaryTargetSummary.js";

type TargetFixtures = {
  readonly [Format in TargetFormat]: BinaryTarget & {
    readonly format: Format;
    readonly kind: (typeof BINARY_TARGET_FORMAT_KINDS)[Format];
  };
};

const identity = { path: "/fixture/target", sha256: "a".repeat(64) } as const;
const archive = { ...identity, kind: "archive" } as const;
const artifact = { ...identity, kind: "artifact" } as const;

const singleArchitectureTarget = <
  Format extends TargetFormat,
  Architecture extends Extract<
    BinaryTarget,
    { kind: "executable" }
  >["architecture"],
>(
  format: Format,
  architecture: Architecture,
) =>
  ({
    ...identity,
    kind: "executable",
    format,
    architecture,
    availableArchitectures: [architecture],
  }) as const;

const TARGETS: TargetFixtures = {
  "mach-o": singleArchitectureTarget("mach-o", "arm64"),
  "mach-o-universal": {
    ...identity,
    kind: "executable",
    format: "mach-o-universal",
    architecture: "arm64",
    availableArchitectures: ["x86_64", "arm64"],
    universalSlice: { offset: 0x4000, size: 0x4000 },
  },
  elf: singleArchitectureTarget("elf", "x86_64"),
  pe: {
    ...singleArchitectureTarget("pe", "x86_64"),
    executableRole: "application",
    managed: false,
  },
  "dos-mz": singleArchitectureTarget("dos-mz", "x86"),
  "dos-com": singleArchitectureTarget("dos-com", "x86"),
  "raw-binary": {
    ...singleArchitectureTarget("raw-binary", "m68k"),
    rawLoad: rawLoadAtEntry("0x1000"),
  },
  "esp-app-program": espAppTargetFixture(),
  "gamecube-dol": {
    ...singleArchitectureTarget("gamecube-dol", "powerpc"),
    byteOrder: "big",
    bits: 32,
    entryPoint: "0x80003100",
    entryPointSource: "dol-header",
    dol: {
      sections: [],
      bss: { address: 0, size: 0 },
      bssOverlaps: [],
      bssGaps: [],
      entryPoint: 0x8000_3100,
    },
  },
  "analysis-database": {
    ...identity,
    kind: "database",
    format: "analysis-database",
    databaseEngine: "hopper",
  },
  zip: { ...archive, format: "zip" },
  jar: { ...archive, format: "jar" },
  war: { ...archive, format: "war" },
  ear: { ...archive, format: "ear" },
  ipa: { ...archive, format: "ipa" },
  apk: { ...archive, format: "apk" },
  msix: { ...archive, format: "msix" },
  appx: { ...archive, format: "appx" },
  hap: { ...archive, format: "hap" },
  hsp: { ...archive, format: "hsp" },
  "app-pack": { ...archive, format: "app-pack" },
  asar: { ...archive, format: "asar" },
  ines: { ...archive, format: "ines" },
  "game-boy-rom": { ...archive, format: "game-boy-rom" },
  "gba-rom": { ...archive, format: "gba-rom" },
  nds: { ...archive, format: "nds" },
  "renpy-archive": { ...archive, format: "renpy-archive" },
  "anvil-region": { ...archive, format: "anvil-region" },
  "lua-bytecode": { ...archive, format: "lua-bytecode" },
  "mega-drive-rom": { ...archive, format: "mega-drive-rom" },
  "n64-rom": { ...archive, format: "n64-rom" },
  "psx-exe": { ...archive, format: "psx-exe" },
  "qt-rcc": { ...archive, format: "qt-rcc" },
  "godot-pck": { ...archive, format: "godot-pck" },
  unityfs: { ...archive, format: "unityfs" },
  wxapkg: { ...archive, format: "wxapkg" },
  jimage: { ...archive, format: "jimage" },
  tar: { ...archive, format: "tar" },
  ar: { ...archive, format: "ar" },
  "dotnet-resources": { ...archive, format: "dotnet-resources" },
  dds: { ...archive, format: "dds" },
  glb: { ...archive, format: "glb" },
  ktx: { ...archive, format: "ktx" },
  ktx2: { ...archive, format: "ktx2" },
  "ogg-opus": { ...archive, format: "ogg-opus" },
  "riff-xma2": { ...archive, format: "riff-xma2" },
  bink2: { ...archive, format: "bink2" },
  "vulkan-pipeline-cache": { ...archive, format: "vulkan-pipeline-cache" },
  uimage: { ...archive, format: "uimage" },
  nso: { ...archive, format: "nso" },
  nro: { ...archive, format: "nro" },
  "android-boot-image": { ...archive, format: "android-boot-image" },
  "android-dtbo": { ...archive, format: "android-dtbo" },
  iso9660: { ...archive, format: "iso9660" },
  "qualcomm-mbn": { ...archive, format: "qualcomm-mbn" },
  "apple-img4": { ...archive, format: "apple-img4" },
  "apple-pef": { ...archive, format: "apple-pef" },
  "mql-program": { ...archive, format: "mql-program" },
  "android-ota-payload": { ...archive, format: "android-ota-payload" },
  "android-vbmeta": { ...archive, format: "android-vbmeta" },
  "android-sparse-image": { ...archive, format: "android-sparse-image" },
  "android-super-image": { ...archive, format: "android-super-image" },
  "ubi-image": { ...archive, format: "ubi-image" },
  romfs: { ...archive, format: "romfs" },
  ext4: { ...archive, format: "ext4" },
  erofs: { ...archive, format: "erofs" },
  uf2: { ...archive, format: "uf2" },
  dfuse: { ...archive, format: "dfuse" },
  "amiga-hunk": { ...archive, format: "amiga-hunk" },
  bflt: { ...archive, format: "bflt" },
  dmg: { ...archive, format: "dmg" },
  pkg: { ...archive, format: "pkg" },
  "intel-hex": { ...archive, format: "intel-hex" },
  srec: { ...archive, format: "srec" },
  "esp-image": { ...archive, format: "esp-image" },
  "esp8266-image": { ...archive, format: "esp8266-image" },
  "esp-flash-image": {
    ...archive,
    format: "esp-flash-image",
    espFlash: { selected: true, flashOffset: null, partitionTableOffset: null },
  },
  fit: { ...archive, format: "fit" },
  "windows-prefetch": { ...archive, format: "windows-prefetch" },
  swf: { ...archive, format: "swf" },
  mcuboot: { ...archive, format: "mcuboot" },
  "ntfs-mft": { ...archive, format: "ntfs-mft" },
  "systemd-journal": { ...archive, format: "systemd-journal" },
  "auditd-log": { ...archive, format: "auditd-log" },
  "kubernetes-audit-log": { ...archive, format: "kubernetes-audit-log" },
  plist: { ...artifact, format: "plist" },
  javascript: { ...artifact, format: "javascript" },
  "source-map": { ...artifact, format: "source-map" },
  uefi: { ...artifact, format: "uefi" },
  evtx: { ...artifact, format: "evtx" },
  nettrace: { ...artifact, format: "nettrace" },
  "windows-minidump": { ...artifact, format: "windows-minidump" },
  sqlite: { ...artifact, format: "sqlite" },
  "windows-shortcut": { ...artifact, format: "windows-shortcut" },
  "python-pyc": { ...artifact, format: "python-pyc" },
  "delphi-map": { ...artifact, format: "delphi-map" },
  "maven-pom": { ...artifact, format: "maven-pom" },
  "openapi-json": { ...artifact, format: "openapi-json" },
  "jvm-class": {
    ...artifact,
    format: "jvm-class",
    jvmClass: {
      kind: "jvm-class",
      internal_name: "Fixture",
      major_version: 52,
      minor_version: 0,
      access_flags: 0x21,
      constant_pool_slots: 4,
      interface_count: 0,
      field_count: 0,
      method_count: 0,
      attribute_count: 0,
    },
  },
  baml: { ...artifact, format: "baml" },
  devicetree: { ...artifact, format: "devicetree" },
  "esp-nvs": { ...artifact, format: "esp-nvs" },
  deb: { ...artifact, format: "deb" },
  "labview-rsrc": { ...artifact, format: "labview-rsrc" },
  "hermes-bytecode": { ...artifact, format: "hermes-bytecode" },
};

const provider = { id: "fixture", name: "Fixture", version: "1" } as const;
const roundTrip = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value));

describe("target format vocabularies", () => {
  it("defines a target type for every canonical format", () => {
    expectTypeOf<BinaryTarget["format"]>().toEqualTypeOf<TargetFormat>();
  });

  it.each(Object.values(TARGETS))(
    "persists and projects $format targets",
    (target) => {
      const evidence = createEvidence(target, provider, {
        operation: "fixture",
        parameters: {},
        result: { observed: true },
      });
      expect(parseEvidence(roundTrip(evidence)).subject).toMatchObject({
        identity: {
          format: target.format,
          architecture: target.architecture ?? null,
        },
      });
      const bundle = createImmutableEvidenceBundle([evidence]);
      expect(parseEvidenceBundle(roundTrip(bundle)).artifacts).toEqual([
        {
          digest: { sha256: target.sha256 },
          format: target.format,
          architecture: target.architecture ?? null,
        },
      ]);
      expect(
        analysisSnapshotSchema.shape.target.parse(
          roundTrip(snapshotTarget(target)),
        ),
      ).toMatchObject({
        kind: target.kind,
        identity: { format: target.format },
      });
      expect(binaryTargetSummary(target)).toMatchObject({
        format: target.format,
        kind: target.kind,
      });
    },
  );

  it("accepts explicit format hints only for caller-selectable targets", () => {
    const hints = openBinaryInputSchema.shape.format.unwrap().options;
    const kinds = hints.map((hint) => [hint, TARGETS[hint].kind]);
    expect(Object.fromEntries(kinds)).toEqual({
      "dos-com": "executable",
      "raw-binary": "executable",
      "gamecube-dol": "executable",
      "esp-flash-image": "archive",
      "esp-app-program": "executable",
      "esp8266-image": "archive",
    });
  });

  it("reports the ESP app occurrence and caller-supplied dump offsets", () => {
    const app = espAppTargetFixture("ota_0");
    expect(binaryTargetSummary(app)).toEqual({
      path: app.path,
      sha256: app.sha256,
      kind: "executable",
      format: "esp-app-program",
      architecture: "riscv",
      occurrence_id: app.espApp.occurrence_id,
      chip: "esp32c3",
      flash_offset: 0,
      partition_table_offset: 0x9000,
      entry_point: "0x40380000",
    });
    expect(
      binaryTargetSummary({
        ...app,
        espFlash: {
          selected: true,
          flashOffset: null,
          partitionTableOffset: null,
        },
      }),
    ).toMatchObject({ flash_offset: null, partition_table_offset: null });
  });
});

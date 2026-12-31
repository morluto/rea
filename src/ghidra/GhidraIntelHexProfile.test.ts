import { expect, it } from "vitest";
import { expectResultValue } from "../../tests/support/expectResultValue.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { createHexRecordDecoder } from "../domain/firmware/hexRecords.js";
import { intelHexRecord } from "../domain/firmware/hexRecords.fixture.js";
import {
  planIntelHexProgram,
  type IntelHexSelection,
} from "../domain/firmware/intelHexProgram.js";
import { gamecubeDolTargetFixture } from "../domain/gamecubeDol.fixture.js";
import {
  createFunctionCoordinateContext,
  functionCoordinateContextsEqual,
} from "../domain/native/functionCoordinateContext.js";
import {
  binaryTargetIdentity,
  sameTargetCoordinates,
} from "../domain/targetIdentity.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  ghidraContainerRecovery,
  ghidraIntelHexUnsupportedReason,
  resolveGhidraAnalysisProfile,
  resolveGhidraIntelHexAnalysisProfile,
} from "./GhidraAnalysisProfile.js";
import type { AvailableGhidraInstallation } from "./GhidraInstallation.js";

const identity = { id: "ghidra", name: "Ghidra", version: null };
const installation: AvailableGhidraInstallation = {
  status: "available",
  platform: "linux",
  architecture: "x64",
  installDir: "/ghidra",
  analyzeHeadlessPath: "/ghidra/support/analyzeHeadless",
  applicationPropertiesPath: "/ghidra/Ghidra/application.properties",
  configurationDirectoryName: null,
  nativeDecompilerPath: null,
  providerVersion: "12.2",
  javaCommand: "/jdk/bin/java",
  javaHome: "/jdk",
  javaVersion: "25",
  javaRequirement: { minimumMajor: 25, maximumMajor: null, unresolved: null },
  checks: [],
};

const defaultSelection = { variant: "armv7-m", vectorAddress: 0 } as const;
const hexTarget = (
  selection: IntelHexSelection = defaultSelection,
  {
    firstTableAddress = 0,
    dataAddress = 0x300,
    dataByte = 0x42,
    reverseRecords = false,
    extraRegions = 0,
  } = {},
): Extract<BinaryTarget, { format: "intel-hex-program" }> => {
  const records = [
    intelHexRecord(0, firstTableAddress, [0, 2, 0, 32, 1, 2, 0, 0]),
    intelHexRecord(0, 0x80, [0, 2, 0, 32, 5, 2, 0, 0]),
    intelHexRecord(0, 0x200, [0x70, 0x47]),
    intelHexRecord(0, 0x204, [0x70, 0x47]),
    intelHexRecord(0, dataAddress, [dataByte]),
    ...Array.from({ length: extraRegions }, (_, index) =>
      intelHexRecord(0, 0x1000 + index * 8, [1, 2]),
    ),
  ];
  if (reverseRecords) records.reverse();
  const carrier = Buffer.from(
    [...records, intelHexRecord(1, 0), ""].join("\n"),
  );
  const decoder = expectResultValue(
    createHexRecordDecoder("intel-hex", carrier.length),
  );
  expectResultValue(decoder.write(carrier));
  const image = expectResultValue(decoder.finish());
  return {
    kind: "executable",
    format: "intel-hex-program",
    path: "/firmware.hex",
    sha256: sha256Hex(carrier),
    architecture: "arm",
    availableArchitectures: ["arm"],
    bits: 32,
    byteOrder: "little",
    intelHex: expectResultValue(planIntelHexProgram(image, selection)),
    packedSha256: sha256Hex(
      Buffer.concat(image.regions.map(({ bytes }) => bytes)),
    ),
  };
};

const profile = (target: ReturnType<typeof hexTarget>) =>
  expectResultValue(
    resolveGhidraIntelHexAnalysisProfile(target, identity, installation),
  );

it("sets no limit of its own on the number of regions", () => {
  const target = hexTarget(defaultSelection, { extraRegions: 1500 });
  expect(target.intelHex.regions).toHaveLength(1505);
  expect(ghidraIntelHexUnsupportedReason(target, "linux")).toBeNull();
  expect(profile(target).parameters.target_format).toBe("intel-hex-program");
});

it("commits the ordered initialized byte map at the default origin", () => {
  const target = hexTarget();
  expect(profile(target).parameters).toMatchObject({
    target_format: "intel-hex-program",
    carrier_sha256: target.sha256,
    packed_sha256: target.packedSha256,
    target_selection: {
      kind: "addressed-program",
      version: 1,
      architecture_variant: "armv7-m",
      vector_table_address: "0x0",
    },
    entry_point: "0x200",
    entry_context: "thumb-tmode-1-before-analysis",
    region_permissions: "rwx",
    processor_labels: "not-applied",
    image_base: "0x0",
    function_coordinate_context: createFunctionCoordinateContext({
      selection_version: 1,
      default_address_space: "ram",
      addressable_unit_size: 1,
      image_base: "0x0",
      language_id: "ARM:LE:32:Cortex",
      compiler_spec_id: "default",
      regions: (
        [
          ["0x0", "0002002001020000"],
          ["0x80", "0002002005020000"],
          ["0x200", "7047"],
          ["0x204", "7047"],
          ["0x300", "42"],
        ] as const
      ).map(([address, bytes], ordinal) => ({
        source_ordinal: ordinal,
        byte_address: address,
        length: bytes.length / 2,
        initialized: true,
        sha256: sha256Hex(Buffer.from(bytes, "hex")),
      })),
    }),
  });
  const displaced = hexTarget(
    { ...defaultSelection, vectorAddress: 0x100 },
    { firstTableAddress: 0x100 },
  );
  expect(displaced.intelHex.regions[0]?.start).toBe(0x80);
  expect(profile(displaced).parameters.image_base).toBe("0x0");
});

it("keeps distinct table and Reset selections separate with one coordinate map", () => {
  const first = hexTarget();
  const second = hexTarget({ ...defaultSelection, vectorAddress: 0x80 });
  const left = profile(first);
  const right = profile(second);
  expect(second.sha256).toBe(first.sha256);
  expect(second.packedSha256).toBe(first.packedSha256);
  expect(right.parameters.entry_point).toBe("0x204");
  expect(right.digest).not.toBe(left.digest);
  expect(functionCoordinateContextsEqual(left, right)).toBe(true);
  expect(
    sameTargetCoordinates(
      binaryTargetIdentity(first),
      binaryTargetIdentity(second),
    ),
  ).toBe(false);
});

it("distinguishes a moved region, changed backing bytes, and a changed decoder", () => {
  const target = hexTarget();
  const original = profile(target);
  const moved = hexTarget(defaultSelection, { dataAddress: 0x400 });
  const changed = hexTarget(defaultSelection, { dataByte: 0x43 });
  const v8 = hexTarget({ ...defaultSelection, variant: "armv8-m.main" });
  expect(moved.packedSha256).toBe(target.packedSha256);
  expect(changed.packedSha256).not.toBe(target.packedSha256);
  expect(v8.sha256).toBe(target.sha256);
  for (const other of [moved, changed, v8]) {
    const next = profile(other);
    expect(next.digest).not.toBe(original.digest);
    expect(functionCoordinateContextsEqual(original, next)).toBe(false);
  }
});

it("binds the exact carrier while ignoring record order and equivalent variant names in coordinates", () => {
  const original = profile(hexTarget());
  const reordered = hexTarget(defaultSelection, { reverseRecords: true });
  const alias = hexTarget({ ...defaultSelection, variant: "armv7e-m" });
  expect(profile(reordered).parameters.carrier_sha256).toBe(reordered.sha256);
  for (const other of [reordered, alias]) {
    const next = profile(other);
    expect(next.digest).not.toBe(original.digest);
    expect(functionCoordinateContextsEqual(original, next)).toBe(true);
  }
});

it("refuses even a matching language override and resolves the selected map without overrides", async () => {
  const target = hexTarget();
  const overridden = resolveGhidraIntelHexAnalysisProfile(
    target,
    identity,
    installation,
    { languageId: "ARM:LE:32:Cortex", compilerSpecId: "default" },
  );
  if (overridden.ok) throw new Error("Expected an override conflict");
  expect(projectAnalysisError(overridden.error)).toMatchObject({
    code: "configuration_invalid",
  });
  const ordinary = await resolveGhidraAnalysisProfile(
    target,
    identity,
    installation,
    new ArtifactResourceScope(),
  );
  expect(expectResultValue(ordinary).profile).toEqual(profile(target));
  const windows = await resolveGhidraAnalysisProfile(
    target,
    identity,
    { ...installation, platform: "win32" },
    new ArtifactResourceScope(),
  );
  expect(windows.ok).toBe(false);
});

it("keeps the legacy RAW and DOL coordinate commitments", async () => {
  const raw: BinaryTarget = {
    path: "/raw.bin",
    sha256: "a".repeat(64),
    kind: "executable",
    format: "raw-binary",
    architecture: "6502",
    availableArchitectures: ["6502"],
    rawLoad: {
      baseAddress: "0x8001",
      entryPoint: "0x8001",
      entrySource: { kind: "caller" },
    },
  };
  const dol = gamecubeDolTargetFixture();
  const resources = new ArtifactResourceScope();
  for (const [target, language_id, entry_point] of [
    [raw, "6502:LE:16:default", "0x8001"],
    [dol, "PowerPC:BE:32:default", "0x80003100"],
  ] as const) {
    const result = expectResultValue(
      await resolveGhidraAnalysisProfile(
        target,
        identity,
        installation,
        resources,
      ),
    );
    expect(result.profile?.parameters.function_coordinate_context).toEqual(
      createFunctionCoordinateContext({
        loader: "BinaryLoader",
        language_id,
        compiler_spec_id: "default",
        load_segment: null,
        address_coordinates: null,
        entry_point,
      }),
    );
  }
});

it.each([
  ["linux", "intel-hex", true],
  ["darwin", "intel-hex", true],
  ["win32", "intel-hex", false],
  ["linux", "srec", false],
  ["linux", "zip", false],
] as const)(
  "on %s, a %s container names its program format: %s",
  (platform, format, named) => {
    const container: BinaryTarget = {
      kind: "archive",
      format,
      path: "/firmware.hex",
      sha256: "a".repeat(64),
    };
    const recovery = ghidraContainerRecovery(container, platform);
    expect(recovery?.includes('format "intel-hex-program"') ?? false).toBe(
      named,
    );
  },
);

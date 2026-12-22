import { expect, it, vi } from "vitest";
import { expectResultValue } from "../../tests/support/expectResultValue.js";
import { ESP_IMAGE_LIMITATIONS } from "../domain/firmware/espImageFacts.js";
import { functionCoordinateContextsEqual } from "../domain/native/functionCoordinateContext.js";
import type { NativeLoadImageObservation } from "../domain/native/nativeLoadImage.js";
import { packagedSourcesDigest } from "../filesystem/ProducerIdentity.js";
import { silentLogger } from "../logger.js";
import { attestGhidraEspAppLoadImage } from "./GhidraEspAppLoadImage.js";
import { GHIDRA_COMMON_BRIDGE_SOURCES } from "./GhidraBridgeSources.js";
import type { EspAppTarget } from "./GhidraEspAppProfile.js";
import {
  ghidraProfileConfig,
  ghidraProfileInstallationHost,
  simulatedInstallDirectory,
} from "./GhidraInstallation.fixture.js";
import { attestGhidraNativeLoadImage } from "./GhidraLoadImageAttest.js";
import { GhidraProvider } from "./GhidraProvider.js";
import { ghidraProducerIdentity } from "./GhidraProducerIdentity.js";

type Mapping = NativeLoadImageObservation["mappings"][number];

const dumpSha256 = "a".repeat(64);
const firstDigest = "b".repeat(64);
const secondDigest = "c".repeat(64);
const slotSha256 = "d".repeat(64);
const firstOccurrence = `occ_${"1".repeat(64)}`;
const secondOccurrence = `occ_${"2".repeat(64)}`;

const target = (secondSlot = false): EspAppTarget => {
  const slotOffset = secondSlot ? 0x18000 : 0x8000;
  const flashOrigin = 0x8000;
  return {
    path: "/fixture/flash.bin",
    sha256: dumpSha256,
    kind: "executable",
    format: "esp-app-program",
    architecture: "riscv",
    availableArchitectures: ["riscv"],
    bits: 32,
    byteOrder: "little",
    espFlash: {
      selected: true,
      flashOffset: flashOrigin,
      partitionTableOffset: 0x9000,
    },
    espApp: {
      manifest_id: `agm_${"e".repeat(64)}`,
      root_sha256: dumpSha256,
      occurrence_id: secondSlot ? secondOccurrence : firstOccurrence,
      logical_path: secondSlot
        ? "partitions/ota_0.bin"
        : "partitions/factory.bin",
      slot_sha256: slotSha256,
      flash_offset: flashOrigin,
      table_address: 0x9000,
      slot_offset: slotOffset,
      slot_length: 0x10000,
      image_end: 0x80,
      chip: { target: "esp32c3", isa: "riscv", source: "ESP-IDF v6.1" },
      entry: 0x40380002,
      ranges: [
        {
          kind: "esp-image-segment",
          classification: "mapped",
          index: 0,
          header_offset: 24,
          load_addr: 0x42000020,
          data_len: 4,
          app_offset: 32,
          dump_offset: slotOffset + 32,
          flash_address: flashOrigin + slotOffset + 32,
          sha256: firstDigest,
        },
        {
          kind: "esp-image-segment",
          classification: "loaded",
          index: 2,
          header_offset: 60,
          load_addr: 0x40380000,
          data_len: 4,
          app_offset: 68,
          dump_offset: slotOffset + 68,
          flash_address: flashOrigin + slotOffset + 68,
          sha256: secondDigest,
        },
      ],
    },
  };
};

const mapping = (
  range: Pick<Mapping, "start" | "end" | "file_offset" | "sha256" | "writable">,
): Mapping => ({
  block: "segment",
  address_space: "ram",
  initialized: true,
  loaded: true,
  overlay: false,
  readable: true,
  executable: true,
  length: 4,
  source_file_index: 0,
  ...range,
});

const observations = (): NativeLoadImageObservation => ({
  executable_format: "Raw Binary",
  language_id: "RISCV:LE:32:default",
  compiler_spec_id: "gcc",
  image_base: "0x0",
  default_address_space: "ram",
  source_files: [
    {
      name: "flash.bin",
      size: 0x28000,
      original_sha256: dumpSha256,
      modified_sha256: dumpSha256,
    },
  ],
  mappings: [
    mapping({
      start: "0x40380000",
      writable: true,
      end: "0x40380003",
      file_offset: 0x8044,
      sha256: secondDigest,
    }),
    mapping({
      start: "0x42000020",
      writable: false,
      end: "0x42000023",
      file_offset: 0x8020,
      sha256: firstDigest,
    }),
  ],
  relocations: [],
  entry_points: ["0x40380002"],
  entry_context: [],
});

it("attests memory order and reports original image order with dump and flash coordinates", async () => {
  const measured = observations();
  const result = expectResultValue(
    await attestGhidraNativeLoadImage({
      target: target(),
      measured,
      operation: "inspect_native_load_image",
      client: {},
      mapSessionError: (error) => {
        throw error;
      },
    }),
  );
  expect(result).toMatchObject({
    status: "verified",
    format: "esp-app-program",
    target_sha256: dumpSha256,
    app: {
      occurrence_id: firstOccurrence,
      logical_path: "partitions/factory.bin",
      slot_sha256: slotSha256,
      flash_offset: 0x8000,
      table_address: 0x9000,
      slot_offset: 0x8000,
    },
    entry: { address: "0x40380002", file_offset: 0x8046 },
    regions: [
      {
        address: "0x42000020",
        size: 4,
        sha256: firstDigest,
        backing: {
          kind: "esp-app-segment",
          index: 0,
          classification: "mapped",
          app_offset: 32,
          dump_offset: 0x8020,
          flash_address: 0x10020,
        },
      },
      {
        address: "0x40380000",
        size: 4,
        sha256: secondDigest,
        backing: {
          kind: "esp-app-segment",
          index: 2,
          classification: "loaded",
          app_offset: 68,
          dump_offset: 0x8044,
          flash_address: 0x10044,
        },
      },
    ],
    observations: measured,
  });
});

it("retains the RISC-V control register space while refusing extra app memory or foreign backing", () => {
  const observed = observations();
  const registers = {
    block: "csr",
    start: "csreg:0x0",
    end: "csreg:0x3fff",
    address_space: "csreg",
    initialized: false,
    loaded: true,
    overlay: false,
    readable: true,
    writable: true,
    executable: false,
    length: 16384,
    source_file_index: null,
    file_offset: null,
    sha256: null,
  };
  observed.mappings.push(registers);
  const result = expectResultValue(
    attestGhidraEspAppLoadImage(target(), observed),
  );
  expect(result.status).toBe("verified");
  expect(result.observations.mappings).toContainEqual(registers);
  for (const extra of [
    { address_space: "ram", start: "0x0", end: "0x3fff" },
    { source_file_index: 0, file_offset: 0 },
    { executable: true },
    { initialized: true, sha256: firstDigest },
  ]) {
    const changed = observations();
    changed.mappings.push({ ...registers, ...extra });
    expect(
      expectResultValue(attestGhidraEspAppLoadImage(target(), changed)).status,
    ).toBe("mismatch");
  }
});

it("rejects identical bytes imported from the other slot and retains both offsets", () => {
  const result = attestGhidraEspAppLoadImage(target(true), observations());
  expect(result).toMatchObject({
    ok: true,
    value: {
      status: "mismatch",
      app: { occurrence_id: secondOccurrence },
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "esp_app_segment_mapping",
          matched: false,
          file_offset: 0x18044,
          expected: expect.objectContaining({ file_offset: 0x18044 }),
          observed: expect.objectContaining({ file_offset: 0x8044 }),
        }),
      ]),
    },
  });
});

it.each<[string, (measured: NativeLoadImageObservation) => void]>([
  [
    "original_file_sha256",
    (measured) => {
      measured.source_files[0]!.original_sha256 = slotSha256;
    },
  ],
  [
    "modified_file_sha256",
    (measured) => {
      measured.source_files[0]!.modified_sha256 = slotSha256;
    },
  ],
  [
    "source_file_covers_selected_slot",
    (measured) => {
      measured.source_files[0]!.size = 0x17fff;
    },
  ],
  [
    "entry_points",
    (measured) => {
      measured.entry_points.unshift("0x0");
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings[0]!.sha256 = firstDigest;
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings[0]!.file_offset = null;
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings[0]!.end = "0x40380004";
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings[0]!.writable = false;
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings[1]!.writable = true;
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings.pop();
    },
  ],
  [
    "esp_app_segment_mapping",
    (measured) => {
      measured.mappings.push({ ...measured.mappings[0]! });
    },
  ],
])("reports an applied load-image mismatch in %s", (name, change) => {
  const measured = observations();
  change(measured);
  expect(attestGhidraEspAppLoadImage(target(), measured)).toMatchObject({
    ok: true,
    value: {
      status: "mismatch",
      checks: expect.arrayContaining([
        expect.objectContaining({ name, matched: false }),
      ]),
      observations: measured,
    },
  });
});

it("commits the selected slot and leaves the producer of other targets unchanged", async () => {
  const installDir = await simulatedInstallDirectory("rea-esp-app-placement-");
  const launch = vi.fn(() => {
    throw new Error("Unexpected launch");
  });
  const provider = new GhidraProvider(
    ghidraProfileConfig({ GHIDRA_INSTALL_DIR: installDir }),
    silentLogger,
    {},
    ghidraProfileInstallationHost,
    launch,
  );
  expect(provider.inspectTargetSupport(target()).status).toBe("supported");
  const first = expectResultValue(
    await provider.resolveAnalysisProfile(target()),
  ).profile;
  const second = expectResultValue(
    await provider.resolveAnalysisProfile(target(true)),
  ).profile;
  const bridge = new URL("../../bridge/ghidra/", import.meta.url);
  const commonSources = Object.values(GHIDRA_COMMON_BRIDGE_SOURCES);

  expect(first?.parameters).toMatchObject({
    carrier_sha256: dumpSha256,
    target_selection: {
      kind: "esp-app",
      occurrence_id: firstOccurrence,
      chip: "esp32c3",
      flash_offset: 0x8000,
      partition_table_offset: 0x9000,
    },
    producer: {
      sources_sha256: packagedSourcesDigest(bridge, [
        ...commonSources,
        "ReaGhidraPrepareEspApp.java",
      ]),
    },
    loader: "BinaryLoader",
    language_id: "RISCV:LE:32:default",
    compiler_spec_id: "gcc",
    image_base: "0x0",
    entry_point: "0x40380002",
    region_permissions: { loaded: "rwx", mapped: "rx" },
    esp_app_backing: {
      slot_offset: 0x8000,
      slot_length: 0x10000,
      region_file_offsets: [0x8020, 0x8044],
    },
  });
  expect(second?.parameters.target_selection).toMatchObject({
    occurrence_id: secondOccurrence,
  });
  expect(first?.digest).not.toBe(second?.digest);
  expect(functionCoordinateContextsEqual(first, second)).toBe(true);
  expect(ghidraProducerIdentity().sources_sha256).toBe(
    packagedSourcesDigest(bridge, commonSources),
  );
  if (first === null) throw new Error("Expected an ESP app profile");
  const reused = provider.createClient(target(true), first);
  try {
    expect(await reused.execute("health", {})).toMatchObject({
      ok: false,
      error: {
        diagnostics: {
          target_selection: { occurrence_id: secondOccurrence },
        },
      },
    });
    expect(launch).not.toHaveBeenCalled();
  } finally {
    await reused.close();
  }
});

it("recovers the selected occurrence in an unsupported-host or configured-project refusal", async () => {
  const installDir = await simulatedInstallDirectory("rea-esp-app-refusal-");
  const config = ghidraProfileConfig({ GHIDRA_INSTALL_DIR: installDir });
  const unsupported = new GhidraProvider(
    config,
    silentLogger,
    {},
    {
      ...ghidraProfileInstallationHost,
      platform: "darwin",
    },
  );
  const project = new GhidraProvider(
    { ...config, ghidraExistingProject: { path: "/existing.gpr" } },
    silentLogger,
    {},
    ghidraProfileInstallationHost,
  );
  const diagnostics = {
    target_sha256: dumpSha256,
    target_selection: { occurrence_id: secondOccurrence },
  };
  expect(unsupported.inspectTargetSupport(target(true))).toMatchObject({
    status: "unsupported",
    code: "target_format_unsupported",
    diagnostics,
  });
  expect(await project.resolveAnalysisProfile(target(true))).toMatchObject({
    ok: false,
    error: {
      _tag: "ConfigurationError",
      settings: [
        expect.objectContaining({ setting: "REA_GHIDRA_PROJECT_PATH" }),
      ],
      diagnostics,
    },
  });
});

it.each([
  { pageBytes: 0x1_0000, inherited: [] },
  {
    pageBytes: 0x1_0000,
    inherited: [
      ESP_IMAGE_LIMITATIONS.declaredPages("esp32c6", 0x1_0000, 0x4220_0000),
    ],
  },
  { pageBytes: undefined, inherited: undefined },
])(
  "names the declared MMU page size behind flash placement once (%o)",
  ({ pageBytes, inherited }) => {
    const selected = target();
    const result = expectResultValue(
      attestGhidraEspAppLoadImage(
        {
          ...selected,
          espApp: {
            ...selected.espApp,
            ...(pageBytes === undefined ? {} : { mmu_page_bytes: pageBytes }),
            ...(inherited === undefined
              ? {}
              : {
                  partial_partition: {
                    allocated_bytes: 0x2_0000,
                    captured_bytes: 0x1_0000,
                    verified_image_end: 0x80,
                    image_coverage: "complete" as const,
                    limitations: [...inherited],
                  },
                }),
          },
        },
        observations(),
      ),
    );
    const notes = result.limitations.filter((line) =>
      line.includes("MMU page size"),
    );
    expect(notes).toHaveLength(pageBytes === undefined ? 0 : 1);
    if (pageBytes !== undefined) expect(notes[0]).toContain("64 KiB");
    expect(result).toMatchObject(
      pageBytes === undefined
        ? { status: "verified" }
        : { status: "verified", app: { mmu_page_bytes: pageBytes } },
    );
  },
);

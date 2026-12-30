import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  ddsBc7Fixture,
  glbFixture,
  ktx2Fixture,
  ktxFixture,
} from "../../../../src/artifacts/gpuAsset/gpuAsset.fixture.js";
import { analysisViewParentOf } from "../../../../src/application/analysisView/AnalysisViewEvidence.js";
import { artifactFormatDescriptor } from "../../../../src/artifacts/artifactFormats.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactInventorySummaryViewResultSchema } from "../../../../src/domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import {
  SAMPLE_PUBLIC_KEY,
  sampleAndroidVbmeta,
} from "../../../../src/domain/firmware/androidVbmeta.fixture.js";
import { dfuseFile } from "../../../../src/domain/firmware/dfuse.fixture.js";
import {
  RP2040_FAMILY,
  patternBytes,
  uf2Block,
  uf2File,
  uf2Image,
} from "../../../../src/domain/firmware/uf2.fixture.js";
import { arMember } from "../../../../src/artifacts/ar.fixture.js";
import {
  FIT_EMBEDDED,
  FIT_KERNEL,
  fitFixture,
} from "../../../../src/artifacts/fit/FitImage.fixture.js";
import { AR_MAGIC } from "../../../../src/domain/arFormat.js";
import { arArchive } from "../../../../src/domain/arFormat.fixture.js";
import { elf } from "../../../../src/domain/binaryTarget.fixture.js";
import {
  MIXED_ANDROID_SPARSE_EXPANDED,
  mixedAndroidSparseImage,
  oneBlockFillAndroidSparseImage,
} from "../../../../src/domain/firmware/androidSparseImage.fixture.js";
import {
  devicetreeFixture,
  dtString,
} from "../../../../src/domain/firmware/devicetree.fixture.js";
import {
  ubiImage,
  ubiLayoutPebs,
  ubiLebData,
} from "../../../../src/domain/firmware/ubiImage.fixture.js";
import { buildIso9660Image } from "../../../../src/domain/iso9660/iso9660.fixture.js";
import { sampleAndroidDtboV0 } from "../../../fixtures/androidDtbo.js";
import { androidSuperFixture } from "../../../fixtures/androidSuperImage.js";
import { buildJimage } from "../../../fixtures/jimage.js";
import {
  buildQtTables,
  buildRcc,
  embedQtTables,
} from "../../../fixtures/qtResources.js";
import { tarFixture } from "../../../fixtures/tar.js";
import { uf2SequenceWarning } from "../../../../src/domain/firmware/uf2.js";
import type { JsonValue } from "../../../../src/domain/jsonValue.js";
import {
  appendAvbFooter,
  buildBootImage,
  buildVendorBootImage,
  osVersionRaw,
  truncateImage,
} from "../../../fixtures/androidBootImage.js";
import { projectView } from "../../../fixtures/projectAnalysisView.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../fixtures/temporaryDirectory.js";
import {
  expectResultError,
  expectResultValue,
} from "../../../support/expectResultValue.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const analyzed = async (
  path: string,
  operation: "inspect_artifact" | "extract_artifact",
  parameters: Readonly<Record<string, JsonValue>> = {},
) => expectResultValue(await runProviderAnalysis(path, operation, parameters));

interface RegionFormat {
  readonly format: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly root: object;
  readonly summaryRoot?: object;
  readonly region: string;
  readonly regionFacts: object;
  readonly contents?: Uint8Array;
  readonly coverage?: "unknown";
  readonly paths?: readonly string[];
  readonly selected?: true;
  readonly limitation?: string;
  readonly probes?: readonly string[] | "program";
}

const slice = (
  bytes: Uint8Array,
  location: { readonly offset: number; readonly length: number } | null,
) => {
  if (location === null) throw new Error("Expected a stored region");
  return bytes.subarray(location.offset, location.offset + location.length);
};

const REGION_PROBE = ["extract_artifact"];
const FLASH = Uint8Array.from([1, 2, 3, 4]);
const APP = patternBytes(300, 9);
const ISO_README = Buffer.concat([
  Buffer.alloc(128 * 1024, 0x41),
  Buffer.from("installer readme\n"),
]);
const QT_FILES = [
  {
    path: "app/Main.qml",
    data: "Item {}\n",
    compression: "zstd" as const,
    modifiedMs: -1n,
  },
  { path: "app/qmldir", data: "module App\n" },
];
const arWithTarMarker = (size: number): Buffer => {
  const bytes = arArchive([{ name: "data.bin", data: Buffer.alloc(size) }]);
  bytes.write("ustar\0", 257, "ascii");
  return bytes;
};
const UNDECODABLE_JIMAGE = buildJimage(
  [
    {
      module: "app",
      path: "Big.class",
      data: "class body ".repeat(20_000),
      decompressor: "zip",
    },
    {
      module: "java.base",
      path: "Shared.class",
      data: "shared",
      decompressor: "compact-cp",
    },
  ],
  { tree: true },
);

it.each<RegionFormat>([
  {
    format: "srec",
    name: "a high-address S37 image",
    bytes: Buffer.from("S309FEDCBA98DEADBEEF92\nS705FEDCBA98CE\n"),
    root: {
      kind: "hex-records",
      variant: "S37",
      start_address: 0xfedc_ba98,
      start_address_record: "S7",
    },
    region: "0xfedcba98-0xfedcba9b.bin",
    regionFacts: { kind: "hex-record-region", start_address: 0xfedc_ba98 },
    contents: Buffer.from("deadbeef", "hex"),
    probes: REGION_PROBE,
  },
  {
    format: "srec",
    name: "a 24-bit S28 image",
    bytes: Buffer.from("S208FEDCBADEADBEEF2B\nS804FEDCBA67\n"),
    root: {
      kind: "hex-records",
      variant: "S28",
      lowest_address: 0xfe_dcba,
      highest_address: 0xfe_dcbd,
      start_address: 0xfe_dcba,
      start_address_record: "S8",
    },
    region: "0x00fedcba-0x00fedcbd.bin",
    regionFacts: { kind: "hex-record-region", length: 4 },
    contents: Buffer.from("deadbeef", "hex"),
    probes: REGION_PROBE,
  },
  {
    format: "uf2",
    name: "a UF2 image",
    bytes: uf2File([...uf2Image(RP2040_FAMILY, 0x1000_0000, APP)]),
    root: { kind: "uf2", family_count: 1, missing_block_count: 0 },
    region: "family-0xe48bff56/0x10000000-0x1000012b.bin",
    regionFacts: { kind: "uf2-region", family_name: "RP2040" },
    contents: APP,
    probes: REGION_PROBE,
  },
  {
    format: "dfuse",
    name: "a DfuSe image",
    bytes: dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          name: "Internal Flash",
          elements: [{ address: 0x0800_0000, data: FLASH }],
        },
      ],
    }),
    root: { kind: "dfuse", target_count: 1, element_count: 1 },
    region: "target-0/element-0-0x08000000-0x08000003.bin",
    regionFacts: { kind: "dfuse-element" },
    contents: FLASH,
    probes: REGION_PROBE,
  },
  {
    format: "android-vbmeta",
    name: "an Android vbmeta image",
    bytes: sampleAndroidVbmeta(),
    root: { kind: "android-vbmeta", algorithm_name: "SHA256_RSA2048" },
    summaryRoot: {
      kind: "android-vbmeta-summary",
      descriptor_count: 6,
      unknown_count: 1,
    },
    region: "public_key",
    regionFacts: { kind: "android-vbmeta-entry", role: "public-key" },
    contents: SAMPLE_PUBLIC_KEY,
    coverage: "unknown",
  },
  {
    format: "android-boot-image",
    name: "an Android boot image with an AVB footer",
    bytes: appendAvbFooter(
      buildBootImage({
        version: 4,
        kernel: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
        ramdisk: Buffer.from([0x1f, 0x8b, 0x08, 0, 0x61]),
        signature: Buffer.from("boot-signature"),
        osVersion: osVersionRaw(13, 0, 0, 2024, 11),
      }),
    ),
    root: {
      kind: "android-boot-image",
      header_version: 4,
      os_version: "13.0.0",
      security_patch_level: "2024-11",
      avb_footer_present: true,
      avb_footer_size: 64,
    },
    region: "ramdisk",
    regionFacts: { compression: "gzip" },
    contents: Buffer.from([0x1f, 0x8b, 0x08, 0, 0x61]),
  },
  {
    format: "android-boot-image",
    name: "an Android vendor_boot image",
    bytes: buildVendorBootImage({
      version: 4,
      name: "board",
      cmdline: "console=tty0",
      ramdisks: [
        { name: "platform", type: 1, bytes: Buffer.from("platform-bytes") },
        { name: "recovery", type: 2, bytes: Buffer.from("recovery-bytes") },
      ],
      dtb: Buffer.from("vendor-dtb"),
      bootconfig: Buffer.from("androidboot.hardware=test\n"),
    }),
    root: {
      image_kind: "vendor-boot",
      name: "board",
      command_line: "console=tty0",
      vendor_ramdisk_table_entry_count: 2,
      component_count: 4,
    },
    region: "vendor_ramdisk/recovery",
    regionFacts: {},
    contents: Buffer.from("recovery-bytes"),
  },
  {
    format: "dds",
    name: "a DDS texture",
    bytes: ddsBc7Fixture(),
    root: { kind: "dds", extent_check: "consistent" },
    region: "payload.bin",
    regionFacts: { kind: "gpu-asset-region", role: "payload" },
  },
  {
    format: "glb",
    name: "a GLB model",
    bytes: glbFixture(),
    root: { kind: "glb", extent_check: "consistent" },
    region: "images/0.png",
    regionFacts: { kind: "gpu-asset-region", role: "image" },
  },
  {
    format: "ktx",
    name: "a KTX texture",
    bytes: ktxFixture(),
    root: { kind: "ktx", extent_check: "consistent" },
    region: "levels/0.bin",
    regionFacts: { kind: "gpu-asset-region", role: "level" },
  },
  {
    format: "ktx2",
    name: "a KTX2 texture",
    bytes: ktx2Fixture(),
    root: { kind: "ktx2", extent_check: "consistent" },
    region: "dfd.bin",
    regionFacts: { kind: "gpu-asset-region", role: "data-format-descriptor" },
  },
  {
    format: "uf2",
    name: "a UF2 image whose blocks declare different counts",
    bytes: uf2File([
      uf2Block({
        address: 0x0800_0003,
        payload: [4],
        blockNo: 1,
        numBlocks: 2,
      }),
      uf2Block({
        address: 0x0800_0000,
        payload: [1, 2],
        blockNo: 0,
        numBlocks: 1,
      }),
      uf2Block({
        address: 0x0800_0002,
        payload: [3],
        blockNo: 0,
        numBlocks: 2,
      }),
    ]),
    root: { numbering_group_count: 2, repeated_block_count: 0 },
    limitation: uf2SequenceWarning(
      null,
      { address: 0x0800_0003, declared: 2 },
      1,
      0x0800_0000,
    ),
    region: "no-family/0x08000000-0x08000003.bin",
    regionFacts: { kind: "uf2-region" },
    contents: FLASH,
    probes: REGION_PROBE,
  },
  {
    format: "fit",
    name: "an embedded-data FIT image",
    bytes: FIT_EMBEDDED,
    root: { kind: "fit", default_configuration: "conf-1" },
    region: "images/kernel.bin",
    regionFacts: { kind: "fit-image", type: "kernel", arch: "arm64" },
    contents: FIT_KERNEL,
    paths: ["images/fdt-1.bin", "images/kernel.bin"],
    probes: ["inspect_devicetree", "open_binary"],
  },
  {
    format: "fit",
    name: "a FIT image with memory reservations",
    bytes: fitFixture({
      images: [{ name: "kernel", data: FIT_KERNEL }],
      memoryReservations: [
        { address: 0x8000_0000n, size: 0x1000n },
        { address: 0xa000_0000n, size: 0x2000n },
      ],
    }),
    root: { kind: "fit" },
    region: "images/kernel.bin",
    regionFacts: { kind: "fit-image" },
    contents: FIT_KERNEL,
    coverage: "unknown",
    paths: ["images/kernel.bin"],
  },
  {
    format: "fit",
    name: "a FIT image found after a large root property",
    bytes: devicetreeFixture({
      name: "",
      properties: { description: dtString("a".repeat(5000)) },
      children: [
        {
          name: "images",
          children: [{ name: "kernel", properties: { data: FIT_KERNEL } }],
        },
      ],
    }),
    root: { kind: "fit" },
    region: "images/kernel.bin",
    regionFacts: { kind: "fit-image" },
    contents: FIT_KERNEL,
    paths: ["images/kernel.bin"],
    coverage: "unknown",
  },
  {
    format: "android-sparse-image",
    name: "an Android sparse image followed by another",
    bytes: Buffer.concat([
      mixedAndroidSparseImage(),
      oneBlockFillAndroidSparseImage(1),
    ]),
    root: {
      kind: "android-sparse-image",
      trailing_bytes: oneBlockFillAndroidSparseImage(1).length,
    },
    region: "image.raw",
    regionFacts: {},
    contents: MIXED_ANDROID_SPARSE_EXPANDED,
    coverage: "unknown",
  },
  {
    format: "android-dtbo",
    name: "an Android DTBO image",
    bytes: sampleAndroidDtboV0().image,
    root: { kind: "android-dtbo" },
    region: "dtbo-0.dtbo",
    regionFacts: {},
    probes: ["extract_artifact", "inspect_devicetree"],
  },
  {
    format: "ar",
    name: "a Unix ar archive with stored tables",
    bytes: Buffer.concat([
      AR_MAGIC,
      arMember("/", "symbol table"),
      arMember("//", "very-long-object-name.o/\n"),
      arMember("/0", "stored bytes"),
    ]),
    root: {},
    region: "very-long-object-name.o",
    regionFacts: {},
    contents: Buffer.from("stored bytes"),
    paths: ["very-long-object-name.o"],
  },
  {
    format: "jimage",
    name: "a Java runtime image with a resource it cannot decode",
    bytes: UNDECODABLE_JIMAGE,
    root: { kind: "jimage" },
    region: "app/Big.class",
    regionFacts: {},
    contents: Buffer.from("class body ".repeat(20_000)),
    coverage: "unknown",
    selected: true,
  },
  {
    format: "qt-rcc",
    name: "a Qt resource file",
    bytes: buildRcc(QT_FILES),
    root: { kind: "qt-rcc" },
    region: "app/Main.qml",
    regionFacts: { kind: "qt-rcc-entry", modified_ms: -1 },
    contents: Buffer.from("Item {}\n"),
    paths: ["app/Main.qml", "app/qmldir"],
  },
  {
    format: "qt-rcc",
    name: "a program with embedded Qt resources",
    bytes: embedQtTables(elf(2, 1, 62), buildQtTables(QT_FILES), {
      order: "tree-first",
      alignment: 32,
    }),
    root: { kind: "qt-rcc" },
    region: "app/qmldir",
    regionFacts: { kind: "qt-rcc-entry" },
    contents: Buffer.from("module App\n"),
    paths: ["app/Main.qml", "app/qmldir"],
    probes: "program",
  },
  {
    format: "iso9660",
    name: "a Joliet ISO 9660 image with a fragmented file",
    bytes: buildIso9660Image({
      joliet: true,
      elTorito: true,
      volumeIdentifier: "INSTALLER",
      files: [
        {
          path: "README.TXT",
          bytes: ISO_README,
          extents: [128 * 1024, 17],
          fragmented: true,
        },
      ],
    }).bytes,
    root: {
      kind: "iso9660",
      volume_identifier: "INSTALLER",
      name_source: "joliet",
      el_torito_boot_record: true,
    },
    region: "README.TXT",
    regionFacts: { extent_layout: "fragmented", extent_count: 2 },
    contents: ISO_README,
    coverage: "unknown",
  },
])(
  "inspects, summarizes and extracts $name",
  async ({
    format,
    bytes,
    root,
    summaryRoot,
    region,
    regionFacts,
    contents,
    coverage = "complete",
    probes = [],
    paths,
    selected,
    limitation = artifactFormatDescriptor(format)?.readerLimitation,
  }) => {
    const directory = await createTestTempDirectory("rea-container-regions-");
    const path = join(directory, "input.bin");
    await writeFile(path, bytes);
    const evidence = await analyzed(path, "inspect_artifact");
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    const graph = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(graph.manifest.root_format).toBe(format);
    expect(graph.coverage.status).toBe(coverage);
    expect(graph.limitations).toEqual(
      expect.arrayContaining(limitation === undefined ? [] : [limitation]),
    );
    const operations = inspection.next_probes.map(({ operation }) => operation);
    if (probes === "program") expect(operations).toContain("open_binary");
    else expect(operations).toEqual(probes);
    const row = (logicalPath: string) => {
      const found = graph.occurrences.find(
        ({ logical_path }) => logical_path === logicalPath,
      );
      if (found === undefined) throw new Error(`Missing ${logicalPath}`);
      return found;
    };
    if (paths !== undefined)
      expect(
        graph.occurrences.map(({ logical_path }) => logical_path).sort(),
      ).toEqual([".", ...paths]);
    expect(row(".").format_metadata ?? {}).toMatchObject(root);
    expect(row(region).format_metadata ?? {}).toMatchObject(regionFacts);

    const parent = analysisViewParentOf(evidence);
    const summary = artifactInventorySummaryViewResultSchema.parse(
      projectView(parent, { kind: "summary" }),
    );
    expect(summary.summary.root_format_metadata).toMatchObject(
      summaryRoot ?? { ...row(".").format_metadata },
    );
    expect(
      projectView(parent, {
        kind: "inventory",
        collection: "occurrences",
        logical_paths: [region],
        fields: ["logical_path", "format_metadata"],
      }),
    ).toMatchObject({
      items: [
        {
          logical_path: region,
          ...(row(region).format_metadata == null
            ? {}
            : { format_metadata: row(region).format_metadata }),
        },
      ],
    });

    const outputRoot = join(directory, "out");
    const extracted = artifactExtractionResultSchema.parse(
      (
        await analyzed(path, "extract_artifact", {
          output_root: outputRoot,
          ...(selected === undefined
            ? {}
            : { occurrence_ids: [row(region).occurrence_id] }),
        })
      ).normalized_result,
    );
    expect(extracted.containment_verified).toBe(true);
    expect(extracted.coverage.status).toBe(coverage);
    expect(extracted.limitations).toEqual(
      expect.arrayContaining(graph.limitations),
    );
    expect(
      (await readFile(join(outputRoot, region))).equals(
        contents ?? slice(bytes, row(region).source_location),
      ),
    ).toBe(true);
  },
);

it.each([
  {
    name: "a UBI volume with a missing LEB",
    bytes: ubiImage([
      ...ubiLayoutPebs([
        { id: 0, name: "rootfs", type: "dynamic", reservedPebs: 4 },
      ]),
      { kind: "leb", volId: 0, lnum: 1, data: ubiLebData(0x31), sqnum: 2n },
    ]),
    region: "volumes/rootfs",
    code: "artifact_operation_failed",
    details: {
      reason: "unavailable",
      detail: expect.stringContaining("volumes/rootfs"),
    },
  },
  {
    name: "an ISO 9660 image with an interleaved file",
    bytes: buildIso9660Image({
      files: [
        { path: "units.bin", bytes: Buffer.from("units"), interleaved: true },
      ],
    }).bytes,
    region: "units.bin",
    code: "artifact_operation_failed",
    details: { reason: "unavailable" },
  },
  {
    name: "a Java runtime image with an undecodable resource",
    bytes: UNDECODABLE_JIMAGE,
    region: "java.base/Shared.class",
    code: "artifact_operation_failed",
    details: { reason: "unavailable" },
  },
  {
    name: "a raw Android super image",
    bytes: androidSuperFixture("raw"),
    region: "slot-0/system_a",
    code: "unsupported_target",
    details: {},
  },
])(
  "inventories $name but refuses to extract it",
  async ({ bytes, region, code, details }) => {
    const directory = await createTestTempDirectory("rea-container-refused-");
    const path = join(directory, "input.bin");
    await writeFile(path, bytes);
    const inspection = artifactInspectionResultSchema.parse(
      (await analyzed(path, "inspect_artifact")).normalized_result,
    );
    expect(
      inspection.substeps[0]?.evidence.normalized_result.occurrences,
    ).toContainEqual(
      expect.objectContaining({ logical_path: region, artifact_id: null }),
    );
    const refused = await runProviderAnalysis(path, "extract_artifact", {
      output_root: join(directory, "out"),
    });
    expect(projectAnalysisError(expectResultError(refused))).toMatchObject({
      code,
      details: { operation: "extract_artifact", ...details },
    });
    expect(await readdir(directory)).toEqual(["input.bin"]);
  },
);

it.each([
  ["tar", "PS-X EXE", tarFixture([{ name: "PS-X EXE", data: "report" }])],
  [
    "tar",
    "PK\u0003\u0004notes",
    tarFixture([{ name: "PK\u0003\u0004notes", data: "report" }]),
  ],
  ["tar", "NES\u001a", tarFixture([{ name: "NES\u001a", data: "report" }])],
  ["ar", "data.bin", arWithTarMarker(256)],
  ["ar", "data.bin", arWithTarMarker(512)],
] as const)(
  "reads %s member %j whose bytes look like another format",
  async (format, member, bytes) => {
    const path = await createTestTempFile("rea-claims-", "package.bin", bytes);
    const inspection = artifactInspectionResultSchema.parse(
      (await analyzed(path, "inspect_artifact")).normalized_result,
    );
    const graph = inspection.substeps[0]?.evidence.normalized_result;
    expect(graph?.manifest.root_format).toBe(format);
    expect(graph?.coverage.status).toBe("complete");
    expect(graph?.occurrences).toContainEqual(
      expect.objectContaining({ logical_path: member }),
    );
  },
);

const withWord = (image: Buffer, offset: number, value: number): Buffer => {
  image.writeUInt32LE(value, offset);
  return image;
};

it.each([
  ["unsupported", withWord(buildBootImage({ version: 0 }), 40, 5)],
  ["unsupported", withWord(buildVendorBootImage({ version: 4 }), 8, 5)],
  ["malformed", withWord(buildBootImage({ version: 0 }), 36, 1024)],
  ["truncated", truncateImage(buildBootImage({ version: 0 }))],
] as const)(
  "reports an Android boot image as %s, then reads a valid one",
  async (kind, bytes) => {
    const path = await createTestTempFile("rea-boot-refusal-", "a.img", bytes);
    const refused = await runProviderAnalysis(path, "inspect_artifact", {});
    expect(projectAnalysisError(expectResultError(refused))).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      details: {
        operation: "inspect_artifact",
        path,
        failure_kind: kind,
        format: "android-boot-image",
      },
    });
    await writeFile(path, buildBootImage({ version: 0 }));
    await analyzed(path, "inspect_artifact");
  },
);

it("refuses a DfuSe image with a wrong CRC unless the policy records it", async () => {
  const bytes = dfuseFile({
    targets: [
      {
        alternateSetting: 0,
        elements: [{ address: 0x0800_0000, data: FLASH }],
      },
    ],
  });
  const calculated = bytes.readUInt32LE(bytes.length - 4);
  bytes.writeUInt32LE(0, bytes.length - 4);
  const directory = await createTestTempDirectory("rea-dfuse-crc-");
  const path = join(directory, "input.dfu");
  await writeFile(path, bytes);
  const checksums = {
    algorithm: "dfu-crc32",
    declared_crc32: "00000000",
  };
  const outputRoot = join(directory, "out");
  for (const [operation, parameters] of [
    ["inspect_artifact", {}],
    ["extract_artifact", { output_root: outputRoot }],
  ] as const)
    expect(
      projectAnalysisError(
        expectResultError(
          await runProviderAnalysis(path, operation, parameters),
        ),
      ),
    ).toMatchObject({
      code: "artifact_integrity_mismatch",
      details: {
        ...checksums,
        logical_path: ".",
        calculated_crc32: calculated.toString(16).padStart(8, "0"),
      },
    });
  expect(await readdir(directory)).toEqual(["input.dfu"]);
  const inspection = artifactInspectionResultSchema.parse(
    (
      await analyzed(path, "inspect_artifact", {
        integrity_policy: "record-and-continue",
      })
    ).normalized_result,
  );
  expect(inspection.contradictions).toEqual([
    expect.objectContaining(checksums),
  ]);
});

it("passes the caller's vbmeta descriptor count to the reader", async () => {
  const path = await createTestTempFile(
    "rea-vbmeta-count-",
    "vbmeta.img",
    sampleAndroidVbmeta(),
  );
  const refused = await runProviderAnalysis(path, "inspect_artifact", {
    artifact_limits: { android_vbmeta: { descriptor_count: 1 } },
  });
  expect(projectAnalysisError(expectResultError(refused))).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: {
        parameter: "artifact_limits.android_vbmeta.descriptor_count",
        effective_value: 1,
      },
    },
  });
});

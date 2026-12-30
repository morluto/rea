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
  uf2File,
  uf2Image,
} from "../../../../src/domain/firmware/uf2.fixture.js";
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
  readonly probes?: readonly string[];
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
    const limitation = artifactFormatDescriptor(format)?.readerLimitation;
    expect(graph.limitations).toEqual(
      expect.arrayContaining(limitation === undefined ? [] : [limitation]),
    );
    expect(inspection.next_probes.map(({ operation }) => operation)).toEqual(
      probes,
    );
    const row = (logicalPath: string) => {
      const found = graph.occurrences.find(
        ({ logical_path }) => logical_path === logicalPath,
      );
      if (found === undefined) throw new Error(`Missing ${logicalPath}`);
      return found;
    };
    expect(row(".").format_metadata).toMatchObject(root);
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
        { logical_path: region, format_metadata: row(region).format_metadata },
      ],
    });

    const outputRoot = join(directory, "out");
    const extracted = artifactExtractionResultSchema.parse(
      (await analyzed(path, "extract_artifact", { output_root: outputRoot }))
        .normalized_result,
    );
    expect(extracted.containment_verified).toBe(true);
    expect(
      (await readFile(join(outputRoot, region))).equals(
        contents ?? slice(bytes, row(region).source_location),
      ),
    ).toBe(true);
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

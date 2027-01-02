import { expect, it } from "vitest";

import {
  FIT_DEVICETREE,
  FIT_KERNEL,
  fitFixture,
} from "../../../../src/artifacts/fit/FitImage.fixture.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import {
  cells,
  dtString,
} from "../../../../src/domain/firmware/devicetree.fixture.js";
import { createTestTempFile } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const inspectFit = async (bytes: Buffer) => {
  const path = await createTestTempFile("rea-fit-probes-", "boot.itb", bytes);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  return {
    operations: inspection.next_probes.map(({ operation }) => operation),
    kernel: inspection.substeps[0]?.evidence.normalized_result.occurrences.find(
      ({ logical_path }) => logical_path === "images/kernel.bin",
    ),
  };
};

it.each([
  { label: "known", properties: { algo: dtString("aes256") } },
  { label: "missing", properties: {} },
  { label: "malformed", properties: { algo: Buffer.from([0xff, 0]) } },
])(
  "suggests no direct analysis for compressed or ciphered images ($label algorithm)",
  async ({ label, properties }) => {
    const { operations, kernel } = await inspectFit(
      fitFixture({
        images: [
          {
            name: "kernel",
            data: FIT_KERNEL,
            properties: {
              type: dtString("flat_dt"),
              compression: dtString("none"),
              load: cells(0x4020_0000),
            },
            children: [{ name: "cipher", properties }],
          },
          {
            name: "fdt-1",
            data: FIT_DEVICETREE,
            properties: {
              type: dtString("flat_dt"),
              compression: dtString("gzip"),
            },
          },
        ],
      }),
    );
    expect(kernel?.format_metadata).toMatchObject({
      cipher_present: true,
      cipher_algo: label === "known" ? "aes256" : null,
    });
    expect(operations).not.toContain("inspect_devicetree");
    expect(operations).not.toContain("open_binary");
  },
);

it.each([
  {
    label: "matching entry",
    arch: "arm",
    load: cells(0x400000),
    entry: cells(0x400000),
    bytes: 4,
    allowed: true,
  },
  {
    label: "unrelated hash warning",
    arch: "arm",
    load: cells(0x400000),
    bytes: 4,
    allowed: true,
    unsupportedHash: true,
  },
  {
    label: "absent entry",
    arch: "arm",
    load: cells(0x400000),
    bytes: 4,
    allowed: true,
  },
  {
    label: "missing architecture",
    load: cells(0x400000),
    bytes: 4,
    allowed: false,
  },
  {
    label: "unsupported architecture",
    arch: "mips",
    load: cells(0x400000),
    bytes: 4,
    allowed: false,
  },
  {
    label: "empty image",
    arch: "arm",
    load: cells(0x400000),
    bytes: 0,
    allowed: false,
  },
  {
    label: "misaligned load",
    arch: "arm",
    load: cells(0x400001),
    bytes: 4,
    allowed: false,
  },
  {
    label: "mapping beyond address width",
    arch: "arm",
    load: cells(0xfffffffc),
    bytes: 8,
    allowed: false,
  },
  {
    label: "divergent entry",
    arch: "arm",
    load: cells(0x400000),
    entry: cells(0x400004),
    bytes: 4,
    allowed: false,
  },
  {
    label: "unreadable entry",
    arch: "arm",
    load: cells(0x400000),
    entry: cells(1, 2, 3),
    bytes: 4,
    allowed: false,
  },
])("offers admitted raw analysis ($label)", async (item) => {
  const { operations, kernel } = await inspectFit(
    fitFixture({
      images: [
        {
          name: "kernel",
          data: Buffer.alloc(item.bytes, 1),
          ...("unsupportedHash" in item
            ? {
                children: [
                  {
                    name: "hash-unsupported",
                    properties: {
                      algo: dtString("crc16-ccitt"),
                      value: Buffer.alloc(2),
                    },
                  },
                ],
              }
            : {}),
          properties: {
            compression: dtString("none"),
            load: item.load,
            ...("arch" in item ? { arch: dtString(item.arch) } : {}),
            ...("entry" in item ? { entry: item.entry } : {}),
          },
        },
      ],
    }),
  );
  expect(operations.includes("open_binary")).toBe(item.allowed);
  expect(kernel?.declared_size).toBe(item.bytes);
});

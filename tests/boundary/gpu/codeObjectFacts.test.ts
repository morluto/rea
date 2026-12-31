import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";

import {
  gpuCodeObjectsSchema,
  type GpuCodeObjectsInput,
} from "../../../src/domain/gpu/gpuCodeObjects.js";
import { GpuCodeObjectsProvider } from "../../../src/gpu/GpuCodeObjectsProvider.js";
import {
  ccobFixture,
  cubinFixture,
  cudaFixture,
  elfFixture,
  hipFixture,
  ptxFixture,
} from "../../fixtures/gpu/codeObjects.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

const inspectGpu = async (
  path: string,
  options: Partial<Omit<GpuCodeObjectsInput, "path">> = {},
) => {
  const result = await closedAfterTest(new GpuCodeObjectsProvider()).inspect({
    path,
    analysis: "kernels",
    ...options,
  });
  if (!result.ok) throw result.error;
  return gpuCodeObjectsSchema.parse(result.value);
};

it("inventories a complete CCOB stream containing ordinary CCOB payload text", async () => {
  const root = await createTestTempDirectory("rea-ccob-embedded-marker-");
  const bundle = hipFixture(Buffer.from("ordinary CCOB marker"), "host-other"),
    compressed = deflateSync(bundle, { level: 0 });
  expect(compressed.indexOf("CCOB")).toBeGreaterThan(0);
  for (const version of [1, 2] as const) {
    const width = version === 1 ? 20 : 24,
      header = Buffer.from(
        ccobFixture(version, "zlib", bundle).subarray(0, width),
      );
    if (version === 2) header.writeUInt32LE(width + compressed.length, 8);
    const bytes = Buffer.concat([header, compressed]),
      path = join(root, `v${version}`);
    await writeFile(path, bytes);
    const report = await inspectGpu(path, { analysis: "inventory" });
    expect(report.coverage).toMatchObject({
      discovery: "complete",
      payloads: "not-requested",
    });
    expect(report.objects).toHaveLength(3);
    expect(report.objects[0]).toMatchObject({
      kind: "hip-bundle",
      inspection: "complete",
      encoded_size: compressed.length,
      decoded_size: bundle.length,
      sha256: createHash("sha256").update(bundle).digest("hex"),
      location: { offset: width, size: compressed.length },
    });
    expect(
      report.objects
        .slice(1)
        .map(({ bundle_id, inspection }) => [bundle_id, inspection]),
    ).toEqual([
      ["host-x86_64-unknown-linux", "complete"],
      ["host-other", "complete"],
    ]);
  }
});

it("keeps embedded Clang bundle reads inside their native section", async () => {
  const root = await createTestTempDirectory("rea-gpu-section-range-");
  const magic = Buffer.from("__CLANG_OFFLOAD_BUNDLE__"),
    truncated = magic,
    complete = Buffer.concat([magic, Buffer.alloc(8)]);
  const cases = [
    ["truncated-zero-neighbor", truncated, Buffer.alloc(8)],
    [
      "truncated-one-neighbor",
      truncated,
      Buffer.from([1, ...Array(7).fill(0)]),
    ],
    ["complete", complete, Buffer.alloc(8)],
  ] as const;
  const reports = [];
  for (const [name, bundle, adjacent] of cases) {
    const bytes = elfFixture(62, [
        { name: ".hip_fatbin", bytes: bundle },
        { name: ".data", bytes: adjacent },
      ]),
      path = join(root, name);
    await writeFile(path, bytes);
    const report = await inspectGpu(path);
    expect(report.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    reports.push(report);
  }
  const [zeroNeighbor, oneNeighbor, completeReport] = reports;
  expect(zeroNeighbor!.coverage).toMatchObject({
    discovery: "partial",
    payloads: "partial",
  });
  expect(oneNeighbor!.coverage).toMatchObject({
    discovery: "partial",
    payloads: "partial",
  });
  expect(zeroNeighbor!.objects[0]).toMatchObject({
    kind: "native-section",
    inspection: "malformed",
    location: { size: 24, section_name: ".hip_fatbin" },
  });
  expect(oneNeighbor!.objects[0]).toMatchObject({
    kind: "native-section",
    inspection: "malformed",
    location: { size: 24, section_name: ".hip_fatbin" },
  });
  expect(completeReport!.coverage).toMatchObject({
    discovery: "complete",
    payloads: "complete",
  });
  expect(completeReport!.objects[0]).toMatchObject({
    kind: "native-section",
    inspection: "complete",
    location: { size: 32, section_name: ".hip_fatbin" },
  });
});

it("compares equivalent PTX targets and retains family-specific CUDA targets", async () => {
  const root = await createTestTempDirectory("rea-gpu-target-spelling-");
  for (const [name, target, payloadTarget, ptx, flags] of [
    [
      "compute",
      "sm_80",
      "compute_80",
      ptxFixture.replace(".target sm_80", ".target compute_80"),
      0,
    ],
    [
      "family",
      "sm_100f",
      "sm_100f",
      ptxFixture.replace(".target sm_80", ".target sm_100f"),
      0x200000,
    ],
  ] as const) {
    const bytes = cudaFixture("none", [
        {
          kind: 1,
          target: name === "compute" ? 80 : 100,
          bytes: Buffer.from(ptx),
          flags,
        },
      ]),
      path = join(root, name);
    await writeFile(path, bytes);
    const report = await inspectGpu(path);
    expect(report.objects[0]).toMatchObject({
      target,
      payload_target: payloadTarget,
      target_consistency: "consistent",
    });
    expect(report.coverage.payloads).toBe("complete");
  }
});

it("reads CUDA V2 parameter records", async () => {
  const root = await createTestTempDirectory("rea-cubin-v2-parameter-"),
    bytes = cudaFixture("none", [
      {
        kind: 2,
        target: 80,
        bytes: cubinFixture({ architecture: 80, v2ParameterSize: 20000 }),
      },
    ]),
    path = join(root, "large-parameter.cubin");
  await writeFile(path, bytes);
  const report = await inspectGpu(path);
  expect(report.kernels[0]).toMatchObject({
    parameter_count: 1,
    parameter_bytes: 20000,
    parameters: [{ ordinal: 0, offset: 0, size: 20000 }],
  });
  expect(report.coverage.payloads).toBe("complete");
});

it("resolves CUBIN SHN_XINDEX symbols through their ELF extension table", async () => {
  const root = await createTestTempDirectory("rea-cubin-shndx-cli-");
  const bytes = cubinFixture({ extendedSectionIndex: true });
  const path = join(root, "extended.cubin");
  await writeFile(path, bytes);
  const report = await inspectGpu(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  expect(report.artifact.sha256).toBe(sha256);
  expect(report.objects[0]!.sha256).toBe(sha256);
  expect(report.kernels).toHaveLength(1);
  expect(report.kernels[0]).toMatchObject({
    name: "add_one",
    parameter_count: 2,
    parameter_bytes: 12,
    shared_bytes: 1056,
    sources: {
      parameters: expect.objectContaining({ section_index: 65537 }),
      shared: expect.objectContaining({ section_index: 65538 }),
    },
  });

  const malformedBytes = Buffer.from(bytes);
  const sectionTable = Number(malformedBytes.readBigUInt64LE(40));
  const sectionCount = Number(
    malformedBytes.readBigUInt64LE(sectionTable + 32),
  );
  let indexTable: number | undefined;
  for (let index = 0; index < sectionCount; index++)
    if (malformedBytes.readUInt32LE(sectionTable + index * 64 + 4) === 18) {
      indexTable = index;
      break;
    }
  expect(indexTable).toBeDefined();
  malformedBytes.writeBigUInt64LE(4n, sectionTable + indexTable! * 64 + 32);
  const malformedPath = join(root, "short-shndx.cubin");
  await writeFile(malformedPath, malformedBytes);
  const malformedReport = await inspectGpu(malformedPath);
  expect(malformedReport.objects[0]!.inspection).toBe("malformed");
  expect(malformedReport.coverage.payloads).toBe("partial");
});

it("extracts entry parameters declared in PTX 1.3 bodies", async () => {
  const root = await createTestTempDirectory("rea-ptx-legacy-cli-");
  const text = `.version 1.3\n.target sm_80\n.address_size 64\n.entry kernel {\n.param .u32 input;\nret;\n}\n`;
  const path = join(root, "legacy.ptx");
  await writeFile(path, text);
  const report = await inspectGpu(path);
  expect(report.kernels).toEqual([
    expect.objectContaining({
      name: "kernel",
      parameter_count: 1,
      parameter_bytes: 4,
      parameters: [
        expect.objectContaining({
          ordinal: 0,
          name: "input",
          offset: 0,
          size: 4,
          type: ".u32",
        }),
      ],
    }),
  ]);
  const malformedPath = join(root, "truncated.ptx");
  await writeFile(
    malformedPath,
    `.version 1.3\n.target sm_80\n.entry kernel {\n.param .u32 input\n`,
  );
  const malformedReport = await inspectGpu(malformedPath);
  expect(malformedReport.objects[0]!.inspection).toBe("malformed");
  expect(malformedReport.coverage.payloads).toBe("partial");
});

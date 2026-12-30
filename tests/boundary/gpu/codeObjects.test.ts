import { zstdByteFrame } from "../../fixtures/zstandardByteFrame.js";
import {
  gpuCodeObjectsViewRequestSchema,
  projectGpuCodeObjectsView,
} from "../../../src/domain/analysisView/gpuCodeObjectsView.js";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync, zstdCompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { encode } from "@msgpack/msgpack";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { runWithAnalysisOperationSnapshot } from "../../../src/domain/analysisOperationSnapshot.js";
import {
  MAXIMUM_ZSTD_MAX_FRAMES,
  MINIMUM_ZSTD_MAX_FRAMES,
} from "../../../src/domain/analysisResourceLimits.js";
import { spirvFixture } from "../../../src/domain/spirv.fixture.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  gpuCodeObjectsPartialSchema,
  gpuCodeObjectsSchema,
  inspectGpuCodeObjectsInputSchema,
  type GpuCodeObjectsInput,
} from "../../../src/domain/gpu/gpuCodeObjects.js";
import { GpuCodeObjectsProvider } from "../../../src/gpu/GpuCodeObjectsProvider.js";
import { GpuInventory } from "../../../src/gpu/GpuInventory.js";
import { nextGpuContainerOffset } from "../../../src/gpu/GpuSource.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  cudaFixture,
  cubinFixture,
  ccobFixture,
  hipFixture,
  peGpuFixture,
  elfFixture,
  ptxFixture,
  amdAbiFixture,
  amdDescriptorNoteFixture,
  amdFixture,
  amdNoteFixture,
  amdPalMetadataFixture,
  llvmBitcodeFixture,
  msgpackWithIntegerKeys,
} from "../../fixtures/gpu/codeObjects.js";
const inspect = async (
  bytes: Buffer,
  options: Partial<Omit<GpuCodeObjectsInput, "path">> = {},
) => {
  const root = await createTestTempDirectory("rea-gpu-"),
    path = join(root, "no-format-extension");
  await writeFile(path, bytes);
  const provider = new GpuCodeObjectsProvider();
  onTestFinished(() => provider.close());
  return provider.inspect({ path, analysis: "kernels", ...options });
};

const inspectSuccessfully = async (...args: Parameters<typeof inspect>) => {
  const result = await inspect(...args);
  if (!result.ok) throw result.error;
  return result;
};

it("refuses a missing GPU file as the shared selected-file input refusal", async () => {
  const root = await createTestTempDirectory("rea-gpu-missing-");
  const provider = new GpuCodeObjectsProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: join(root, "absent.cubin"),
    analysis: "kernels",
  });
  if (result.ok) throw new Error("Missing GPU file was admitted");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    retry_class: "change_first",
    details: { issues: [{ path: ["path"], reason: "invalid_value" }] },
    remediation: {
      action: "Select an existing, readable regular file as path, then retry.",
    },
  });
});

it("keeps shader header candidates on the object page without deriving kernel targets", async () => {
  const { value } = await inspectSuccessfully(
    elfFixture(62, [{ name: ".rodata", flags: 2n, bytes: spirvFixture() }]),
  );
  expect(value.coverage).toMatchObject({
    discovery: "complete",
    payloads: "partial",
  });
  const page = (collection: "objects" | "targets") =>
    projectGpuCodeObjectsView(
      {
        predicateType: "rea.analysis",
        evidenceId: `ev_${"b".repeat(64)}`,
        operation: "inspect_gpu_code_objects",
        normalizedResult: value,
        sealedResult: true,
        limitations: [],
      },
      gpuCodeObjectsViewRequestSchema.parse({
        kind: "gpu-code-objects",
        collection,
      }),
    );
  expect(page("objects")).toMatchObject({
    ok: true,
    value: {
      items: [
        {
          kind: "spirv-candidate",
          location: { section_name: ".rodata", size: 20 },
        },
      ],
    },
  });
  expect(page("targets")).toMatchObject({ ok: true, value: { items: [] } });
});

const retainedPtxPage = async (source: string) => {
  const result = await inspectSuccessfully(Buffer.from(source));
  const artifact = result.value.ptx_artifacts[0]!;
  const parent = {
    predicateType: "rea.analysis",
    evidenceId: `ev_${"b".repeat(64)}`,
    operation: "inspect_gpu_code_objects",
    normalizedResult: result.value,
    sealedResult: true,
    limitations: [],
  } as const;
  return (offset: number, limit: number) =>
    projectGpuCodeObjectsView(
      parent,
      gpuCodeObjectsViewRequestSchema.parse({
        kind: "gpu-code-objects",
        collection: "ptx",
        object_id: artifact.object_id,
        offset,
        limit,
      }),
    );
};

it("fits retained PTX text and metadata into the serialized page allowance", async () => {
  const source = ptxFixture + "\n// " + "😀".repeat(262000);
  const page = await retainedPtxPage(source);
  const first = page(0, source.length);
  if (!first.ok) throw first.error;
  if (!("ptx" in first.value) || first.value.ptx === null)
    throw new Error("Expected a PTX page");
  const serialized = JSON.stringify({
    ...first.value,
    view_digest: "a".repeat(64),
  });
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(1_048_576);
  const next = first.value.coverage.next_offset;
  expect(next).toBe(first.value.ptx.text.length);
  if (next === null) throw new Error("Expected a continuation");
  const second = page(next, source.length);
  if (!second.ok) throw second.error;
  if (!("ptx" in second.value) || second.value.ptx === null)
    throw new Error("Expected a PTX continuation");
  expect(first.value.ptx.text + second.value.ptx.text).toBe(source);
  expect(second.value.coverage.next_offset).toBeNull();
});

it("continues a retained PTX page before a split Unicode character", async () => {
  const source = ptxFixture.replace(".target", "// 😀\n.target");
  const page = await retainedPtxPage(source);
  const boundary = source.indexOf("😀");
  const first = page(0, boundary + 1);
  if (!first.ok) throw first.error;
  if (!("ptx" in first.value) || first.value.ptx === null)
    throw new Error("Expected a PTX page");
  expect(first.value.ptx.text).toBe(source.slice(0, boundary));
  expect(first.value.coverage.next_offset).toBe(boundary);
  const second = page(first.value.coverage.next_offset!, source.length);
  if (!second.ok) throw second.error;
  if (!("ptx" in second.value) || second.value.ptx === null)
    throw new Error("Expected the next PTX page");
  expect(first.value.ptx.text + second.value.ptx.text).toBe(source);
  expect(second.value.coverage.next_offset).toBeNull();
  expect(page(boundary + 1, 2).ok).toBe(false);
  expect(page(boundary, 1).ok).toBe(false);
});

it("reports a Zstandard frame-count refusal as an adjustable GPU limit", async () => {
  const compressed = Buffer.concat([zstdByteFrame(0x61), zstdByteFrame(0x62)]);
  const entry = Buffer.alloc(64 + Math.ceil(compressed.length / 8) * 8);
  entry.writeUInt16LE(1, 0);
  entry.writeUInt16LE(0x101, 2);
  entry.writeUInt32LE(64, 4);
  entry.writeBigUInt64LE(BigInt(entry.length - 64), 8);
  entry.writeUInt32LE(compressed.length, 16);
  entry.writeUInt32LE(80, 28);
  entry.writeBigUInt64LE(0x11n | 0x8000n, 40);
  entry.writeBigUInt64LE(2n, 56);
  compressed.copy(entry, 64);
  const header = Buffer.alloc(16);
  header.writeUInt32LE(0xba55ed50);
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(16, 6);
  header.writeBigUInt64LE(BigInt(entry.length), 8);
  const result = await runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "zstd.max_frames": 1 } },
    () => inspect(Buffer.concat([header, entry])),
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "cpu",
    limit: {
      setting: "zstd.max_frames",
      effective_value: 1,
      source: "runtime",
      minimum: MINIMUM_ZSTD_MAX_FRAMES,
      maximum: MAXIMUM_ZSTD_MAX_FRAMES,
      unit: "count",
    },
  });
});

it.each(["none", "zstd", "lz4"] as const)(
  "reads selected CUDA metadata and PTX with %s compression",
  async (compression) => {
    const result = await inspectSuccessfully(cudaFixture(compression));
    expect(result.value.coverage).toMatchObject({
      discovery: "complete",
      payloads: "complete",
    });
    expect(
      result.value.kernels.map((row) => [
        row.name,
        row.parameter_count,
        row.parameter_bytes,
        row.shared_bytes,
        row.registers.physical,
      ]),
    ).toEqual([
      ["add_one", 2, 12, 32, null],
      ["add_one", 2, 12, 1056, 10],
    ]);
    expect(result.value.ptx_artifacts[0]!.text).toBe(ptxFixture);
    expect(
      result.value.kernels[1]!.parameters.map((row) => [
        row.ordinal,
        row.offset,
        row.size,
      ]),
    ).toEqual([
      [0, 0, 8],
      [1, 8, 4],
    ]);
  },
);

it("keeps each kernel resource location in its own payload", async () => {
  const inspected = await inspectSuccessfully(cudaFixture("none"));
  const report = inspected.value;
  const kernelIndex = report.kernels.findIndex(
    ({ representation }) => representation === "cuda-elf-metadata",
  );
  const kernel = report.kernels[kernelIndex];
  const sibling = report.objects.find(({ kind }) => kind === "ptx");
  if (
    !kernel?.sources.parameters ||
    sibling === undefined ||
    sibling.decoded_size === null ||
    sibling.decoded_size < 1
  )
    throw new Error(
      "Fixture needs a CUBIN parameter site and a decoded PTX sibling",
    );
  expect(kernel.sources.parameters.container_id).toBe(kernel.object_id);
  for (const container_id of [null, sibling.id]) {
    const replacement = {
      container_id,
      offset: 0,
      size: 1,
      section_index: null,
      section_name: null,
    };
    const kernels = report.kernels.with(kernelIndex, {
      ...kernel,
      sources: { ...kernel.sources, parameters: replacement },
    });
    expect(
      gpuCodeObjectsSchema.safeParse({ ...report, kernels }),
    ).toMatchObject({
      success: false,
      error: {
        issues: [
          expect.objectContaining({
            path: ["kernels", kernelIndex, "sources", "parameters"],
          }),
        ],
      },
    });
  }
});

it("observes cancellation during a cubin kernel directory read", async () => {
  const cubin = cubinFixture();
  const section = Number(cubin.readBigUInt64LE(40)) + 64;
  const offset = Number(cubin.readBigUInt64LE(section + 24));
  const size = Number(cubin.readBigUInt64LE(section + 32));
  const names = cubin.subarray(offset, offset + size);
  const compressionHeader = Buffer.alloc(24);
  compressionHeader.writeUInt32LE(2);
  compressionHeader.writeBigUInt64LE(BigInt(names.length), 8);
  compressionHeader.writeBigUInt64LE(1n, 16);
  const encodedNames = Buffer.concat([
    compressionHeader,
    zstdCompressSync(names),
  ]);
  const bytes = Buffer.concat([cubin, encodedNames]);
  bytes.writeBigUInt64LE(0x800n, section + 8);
  bytes.writeBigUInt64LE(BigInt(cubin.length), section + 24);
  bytes.writeBigUInt64LE(BigInt(encodedNames.length), section + 32);

  const controller = new AbortController();
  const inventory = new GpuInventory(
    { path: "/artifacts/cubin", analysis: "kernels" },
    controller.signal,
  );
  const cancelled = new Error("kernel directory read cancelled");
  let payloadReads = 0;
  let pendingAbort: NodeJS.Immediate | undefined;
  try {
    await expect(
      inventory.inspect({
        size: bytes.length,
        containerId: null,
        read: async (at, count) => {
          if (at === 0 && count === bytes.length && ++payloadReads === 1)
            pendingAbort = setImmediate(() => controller.abort(cancelled));
          return bytes.subarray(at, at + count);
        },
      }),
    ).rejects.toMatchObject({ reason: "cancelled", cause: cancelled });
    expect(payloadReads).toBe(1);
  } finally {
    if (pendingAbort !== undefined) clearImmediate(pendingAbort);
  }
});
it("decodes a CUDA 0x2000 LZ4 entry to the exact declared payload", async () => {
  const ptx = Buffer.from(ptxFixture),
    bytes = cudaFixture("lz4", [{ kind: 1, target: 80, bytes: ptx }]),
    entry = 16;
  expect(bytes.readBigUInt64LE(entry + 40)).toBe(0x2011n);
  const result = await inspectSuccessfully(bytes);
  expect(result.value.objects[0]).toMatchObject({
    kind: "ptx",
    compression: "lz4",
    compression_id: "cuda-flags:0x2011",
    decoded_size: ptx.length,
    inspection: "complete",
    sha256: createHash("sha256").update(ptx).digest("hex"),
  });
  expect(result.value.coverage.payloads).toBe("complete");
  expect(result.value.ptx_artifacts.map((row) => row.text)).toEqual([
    ptxFixture,
  ]);
});
it("rejects a CUDA LZ4 entry whose declared decoded length disagrees", async () => {
  const bytes = cudaFixture("lz4", [
      { kind: 1, target: 80, bytes: Buffer.from(ptxFixture) },
    ]),
    entry = 16;
  bytes.writeBigUInt64LE(
    BigInt(Buffer.byteLength(ptxFixture) + 16),
    entry + 56,
  );
  const result = await inspectSuccessfully(bytes);
  expect(result.value.objects[0]).toMatchObject({
    compression: "lz4",
    inspection: "malformed",
    sha256: null,
  });
  expect(result.value.coverage.payloads).toBe("partial");
  expect(result.value.ptx_artifacts).toEqual([]);
});
it("preserves CUDA inventory and selection across an oversized declared decoded length", async () => {
  const bytes = cudaFixture("zstd", [
    { kind: 2, target: 90, bytes: cubinFixture({ architecture: 90 }) },
    { kind: 1, target: 80, bytes: Buffer.from(ptxFixture) },
  ]);
  const firstEntry = 16;
  const declared = 1n << 53n;
  const encoded = bytes.readUInt32LE(firstEntry + 16);
  bytes.writeBigUInt64LE(declared, firstEntry + 56);
  const inventory = await inspectSuccessfully(bytes, { analysis: "inventory" });
  expect(inventory.value.artifact).toMatchObject({
    path: expect.stringContaining("no-format-extension"),
    file_size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(inventory.value.objects).toMatchObject([
    {
      target: "sm_90",
      inspection: "inventory",
      encoded_size: encoded,
      decoded_size: null,
      location: { offset: firstEntry + 64, size: encoded },
      limitations: [expect.stringContaining(String(declared))],
    },
    { target: "sm_80", inspection: "inventory" },
  ]);
  for (const [targets, inspection] of [
    [undefined, "capacity"],
    [["sm_80"], "not-selected"],
  ] as const) {
    const result = await inspectSuccessfully(
      bytes,
      targets ? { targets: [...targets] } : {},
    );
    expect(result.value.objects).toMatchObject([
      { id: inventory.value.objects[0]!.id, target: "sm_90", inspection },
      {
        id: inventory.value.objects[1]!.id,
        target: "sm_80",
        inspection: "complete",
      },
    ]);
    expect(result.value.kernels.map(({ name }) => name)).toEqual(["add_one"]);
  }
});
it("retains the unsupported legacy CUDA compression declaration and extents", async () => {
  const result = await inspectSuccessfully(
    cudaFixture("legacy", [
      { kind: 1, target: 80, bytes: Buffer.from(ptxFixture), flags: 4 },
    ]),
  );
  expect(result.value.objects[0]).toMatchObject({
    compression: "unsupported",
    compression_id: expect.stringContaining("cuda-flags:0x1015"),
    encoded_size: deflateSync(Buffer.from(ptxFixture)).length,
    decoded_size: Buffer.byteLength(ptxFixture),
    inspection: "unsupported",
  });
  expect(result.value.ptx_artifacts).toEqual([]);
  expect(result.value.kernels).toEqual([]);
  expect(result.value.objects[0]!.limitations.join(" ")).toContain(
    "compression/version is not supported",
  );
});
it.each([1, 2, 3] as const)(
  "reads CCOB v%d zlib/Zstd and retains exact decoded provenance",
  async (version) => {
    for (const method of ["zlib", "zstd"] as const) {
      const result = await inspectSuccessfully(ccobFixture(version, method));
      expect(result.value.kernels[0]).toMatchObject({
        name: "add_one",
        parameter_count: 2,
        parameter_bytes: 12,
        registers: { sgpr: 6, vgpr: 2 },
        shared_bytes: 0,
      });
      expect(result.value.objects[2]!.location.container_id).toBe(
        result.value.objects[0]!.id,
      );
    }
  },
);
it("does not decode unselected payloads and keeps stable positional identities", async () => {
  const bytes = cudaFixture("zstd");
  const inventory = await inspect(bytes, { analysis: "inventory" }),
    selected = await inspect(bytes, { targets: ["sm_90"] });
  if (!inventory.ok) throw inventory.error;
  if (!selected.ok) throw selected.error;
  expect(inventory.value.kernels).toEqual([]);
  expect(selected.value.objects.map((row) => row.id)).toEqual(
    inventory.value.objects.map((row) => row.id),
  );
  expect(selected.value.ptx_artifacts).toEqual([]);
  expect(selected.value.kernels).toHaveLength(1);
  expect(selected.value.coverage.payloads).toBe("partial");
});
it.each(["cubin", "ptx"] as const)(
  "retains conflicting container and %s target declarations as partial facts",
  async (kind) => {
    const bytes = cudaFixture("none", [
      {
        kind: kind === "cubin" ? 2 : 1,
        target: 80,
        bytes:
          kind === "cubin"
            ? cubinFixture({ architecture: 90 })
            : Buffer.from(ptxFixture.replace("sm_80", "sm_90")),
      },
    ]);
    const result = await inspectSuccessfully(bytes, { targets: ["sm_80"] });
    expect(result.value.objects[0]).toMatchObject({
      target: "sm_80",
      payload_target: "sm_90",
      target_consistency: "conflict",
      inspection: "partial",
    });
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.kernels).toHaveLength(1);
    expect(result.value.kernels[0]!.limitations.join(" ")).toContain(
      "inventory sm_80; payload sm_90",
    );
    const unexamined = await inspectSuccessfully(bytes, { targets: ["sm_90"] });
    expect(unexamined.value.objects[0]).toMatchObject({
      target: "sm_80",
      payload_target: null,
      target_consistency: "unexamined",
      inspection: "not-selected",
    });
    expect(unexamined.value.coverage.payloads).toBe("partial");
  },
);
it("keeps CUBIN base-only agreement distinct from verified feature-profile agreement", async () => {
  const bytes = cudaFixture("none", [
    { kind: 2, target: 90, bytes: cubinFixture({ architecture: 90 }) },
  ]);
  bytes.writeBigUInt64LE(bytes.readBigUInt64LE(16 + 40) | 0x100000n, 16 + 40);
  const result = await inspectSuccessfully(bytes, { targets: ["sm_90a"] });
  expect(result.value.objects[0]).toMatchObject({
    target: "sm_90a",
    payload_target: "sm_90",
    target_consistency: "base-only",
    inspection: "complete",
  });
});
it.each([
  [100, 0x06006402],
  [101, 0x06006502],
  [103, 0x05006702],
  [120, 0x06007802],
  [121, 0x06007902],
])(
  "reads ABI-qualified CUDA target sm_%d from released NVIDIA header flags",
  async (architecture, flags) => {
    const result = await inspectSuccessfully(
      cubinFixture({ osAbi: 0x41, flags }),
    );
    expect(result.value.objects[0]).toMatchObject({
      target: `sm_${architecture}`,
      payload_target: `sm_${architecture}`,
      target_consistency: "single-source",
      inspection: "complete",
      cuda_target_header: {
        os_abi: 0x41,
        flags: `0x${flags.toString(16).padStart(8, "0")}`,
      },
    });
  },
);
it("keeps unsupported CUDA flag layouts unknown while retaining raw header evidence", async () => {
  const result = await inspectSuccessfully(
    cubinFixture({ osAbi: 0x41, flags: 0x06016402 }),
  );
  expect(result.value.objects[0]).toMatchObject({
    target: null,
    payload_target: null,
    target_consistency: "unknown",
    inspection: "partial",
    cuda_target_header: { os_abi: 0x41, flags: "0x06016402" },
  });
  expect(result.value.kernels).toHaveLength(1);
  expect(result.value.kernels[0]!.limitations.join(" ")).toContain(
    "target encoding is unknown",
  );
  const inventory = await inspectSuccessfully(
    cubinFixture({ osAbi: 0x41, flags: 0x06016402 }),
    { analysis: "inventory" },
  );
  expect(inventory.value.coverage.discovery).toBe("partial");
});
it("discovers standalone AMD targets before exact selection", async () => {
  const bytes = amdFixture(),
    target = "amdgcn-amd-amdhsa--gfx900";
  const inventory = await inspect(bytes, { analysis: "inventory" });
  const selected = await inspect(bytes, { targets: [target] });
  const skipped = await inspect(bytes, {
    targets: ["amdgcn-amd-amdhsa--gfx1100"],
  });
  if (!inventory.ok) throw inventory.error;
  if (!selected.ok) throw selected.error;
  if (!skipped.ok) throw skipped.error;
  expect(inventory.value.objects[0]).toMatchObject({
    target,
    inspection: "inventory",
    sha256: null,
  });
  expect(inventory.value.kernels).toEqual([]);
  expect(selected.value.objects[0]).toMatchObject({
    target,
    inspection: "complete",
    id: inventory.value.objects[0]!.id,
  });
  expect(selected.value.kernels).toHaveLength(1);
  expect(selected.value.kernels[0]).toMatchObject({
    representation: "amdgpu-metadata",
    parameter_bytes: 12,
  });
  expect(skipped.value.objects[0]).toMatchObject({
    target,
    inspection: "not-selected",
    sha256: null,
  });
  expect(skipped.value.kernels).toEqual([]);
  expect(skipped.value.coverage.payloads).toBe("partial");
});
it("derives V3 AMDGPU processor identity from ELF flags when the note omits it", async () => {
  const bytes = amdFixture(false, undefined, null);
  bytes.writeUInt32LE(0x12c, 48);
  const inventory = await inspectSuccessfully(bytes, { analysis: "inventory" });
  expect(inventory.value.objects[0]).toMatchObject({
    target: "gfx900",
    target_consistency: "single-source",
    inspection: "inventory",
  });
  const selected = await inspectSuccessfully(bytes, { targets: ["gfx900"] });
  expect(selected.value.objects[0]).toMatchObject({
    payload_target: "gfx900",
    amd_pal_metadata: null,
    amd_target_metadata: {
      os_abi: 64,
      abi: "amdhsa",
      note_coverage: "complete",
      notes: [{ target: null, target_state: "absent" }],
    },
  });
  expect(selected.value.kernels).toHaveLength(1);
  expect(selected.value.kernels[0]).toMatchObject({ parameter_bytes: 12 });
});
it("distinguishes an invalid MessagePack target from legacy note coverage", async () => {
  const legacy = Buffer.alloc(20);
  legacy.writeUInt32LE(4, 0);
  legacy.writeUInt32LE(4, 4);
  legacy.writeUInt32LE(10, 8); // YAML rather than MessagePack
  legacy.write("AMD\0", 12);
  const declared = "amdgcn-amd-amdhsa--gfx900";
  for (const [bytes, target, state, limitation] of [
    [
      amdFixture(false, undefined, 123),
      null,
      "invalid",
      /target is not a string/u,
    ],
    [amdFixture(false, legacy), declared, "declared", /Legacy AMDGPU YAML/u],
  ] as const) {
    const result = await inspectSuccessfully(bytes);
    const row = result.value.objects[0]!;
    expect(row).toMatchObject({
      target,
      payload_target: target,
      amd_target_metadata: {
        note_coverage: "partial",
        notes: [{ target, target_state: state }],
      },
    });
    expect(row.limitations.join(" ")).toMatch(limitation);
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.kernels.map(({ name }) => name)).toEqual(["add_one"]);
  }
});
it("keeps AMDGPU processor identity unknown when ELF flags are unassigned", async () => {
  const bytes = amdFixture(false, undefined, null);
  bytes.writeUInt32LE(0x17f, 48);
  const result = await inspectSuccessfully(bytes, { analysis: "inventory" });
  expect(result.value.objects[0]).toMatchObject({
    target: null,
    target_consistency: "unknown",
    inspection: "inventory",
  });
});
const palNote = (bytes: Buffer, metadata: Buffer) => ({
  container_id: "file@0",
  section_index: 2,
  section_name: ".note",
  offset: bytes.indexOf(metadata),
  size: metadata.length,
});
it("reports PAL-ABI target, ABI and declared pipeline facts without HSA kernels", async () => {
  const metadata = amdPalMetadataFixture();
  const bytes = amdAbiFixture(65, metadata);
  const inventory = await inspectSuccessfully(bytes, { analysis: "inventory" });
  const header = {
    processor: "gfx1030",
    os_abi: 65,
    abi: "amdpal",
    note_coverage: "complete",
    notes: [
      {
        target: null,
        target_state: "absent",
        location: palNote(bytes, metadata),
      },
    ],
  };
  expect(inventory.value.objects[0]).toMatchObject({
    target: "gfx1030",
    inspection: "inventory",
    amd_target_metadata: header,
    amd_pal_metadata: null,
    limitations: [],
  });
  expect(inventory.value.coverage.discovery).toBe("complete");
  const selected = await inspectSuccessfully(bytes, { targets: ["gfx1030"] });
  expect(selected.value.objects[0]).toMatchObject({
    target: "gfx1030",
    inspection: "complete",
    amd_target_metadata: header,
    limitations: [],
  });
  expect(selected.value.objects[0]!.amd_pal_metadata).toEqual({
    version: { major: 3, minor: 0 },
    pipelines: [
      {
        index: 0,
        name: "triangle",
        type: "VsPs",
        api: "Vulkan",
        shaders: [
          { stage: ".vertex", hardware_mapping: [".vs"] },
          { stage: ".pixel", hardware_mapping: [".ps"] },
        ],
        hardware_stages: [
          {
            stage: ".vs",
            entry_point: "_amdgpu_vs_main",
            entry_point_symbol: "main_vs",
            sgpr_count: 20,
            vgpr_count: 12,
            agpr_count: null,
            wavefront_size: 32,
            lds_size: null,
            scratch_memory_size: 0,
          },
          {
            stage: ".ps",
            entry_point: "_amdgpu_ps_main",
            entry_point_symbol: null,
            sgpr_count: 10,
            vgpr_count: 6,
            agpr_count: null,
            wavefront_size: null,
            lds_size: 256,
            scratch_memory_size: null,
          },
        ],
        location: palNote(bytes, metadata),
      },
    ],
  });
  expect(selected.value.kernels).toEqual([]);
  expect(selected.value.coverage.payloads).toBe("complete");
  expect(gpuCodeObjectsSchema.safeParse(selected.value).success).toBe(true);
});
it("keeps a PAL-ABI object without metadata unsupported with its target", async () => {
  for (const analysis of ["inventory", "kernels"] as const) {
    const result = await inspectSuccessfully(amdAbiFixture(65, null), {
      analysis,
    });
    expect(result.value.objects[0]).toMatchObject({
      target: "gfx1030",
      inspection: "unsupported",
      amd_target_metadata: { os_abi: 65, abi: "amdpal", notes: [] },
      amd_pal_metadata: null,
      limitations: [
        "No AMDGPU PAL MessagePack pipeline metadata was available",
      ],
    });
  }
});
it("keeps the version of an LLVM PAL note that omits amdpal.version null", async () => {
  const metadata = msgpackWithIntegerKeys({
    "amdpal.pipelines": [
      {
        ".hardware_stages": {
          ".ps": { ".entry_point_symbol": "ps_main", ".sgpr_count": 1 },
        },
        ".registers": new Map([[0x2c0a, 0x22f0000]]),
      },
    ],
  });
  const result = await inspectSuccessfully(amdAbiFixture(65, metadata));
  expect(result.value.objects[0]).toMatchObject({
    inspection: "complete",
    limitations: [],
    amd_pal_metadata: {
      version: null,
      pipelines: [{ hardware_stages: [{ stage: ".ps", sgpr_count: 1 }] }],
    },
  });
});
it("keeps an unexpected PAL scalar unknown and coverage partial", async () => {
  const metadata = Buffer.from(
    encode({
      "amdpal.version": [3, 0],
      "amdpal.pipelines": [
        { ".hardware_stages": { ".cs": { ".sgpr_count": "many" } } },
      ],
    }),
  );
  const result = await inspectSuccessfully(amdAbiFixture(65, metadata));
  const row = result.value.objects[0]!;
  expect(row.inspection).toBe("partial");
  expect(row.amd_pal_metadata?.pipelines[0]?.hardware_stages).toMatchObject([
    { stage: ".cs", sgpr_count: null },
  ]);
  expect(row.limitations).toEqual([
    "AMDGPU PAL note 0 pipeline 0 stage .cs .sgpr_count is not an unsigned integer; it remains unknown",
  ]);
});
it.each([
  ["truncated MessagePack", () => amdPalMetadataFixture().subarray(0, 40)],
  [
    "a binary pipeline entry",
    () =>
      Buffer.from(
        encode({
          "amdpal.version": [3, 0],
          "amdpal.pipelines": [
            { ".type": "Cs", ".hardware_stages": {} },
            new Uint8Array(0),
          ],
        }),
      ),
  ],
  [
    "a non-map hardware stage table",
    () =>
      Buffer.from(
        encode({
          "amdpal.version": [3, 0],
          "amdpal.pipelines": [
            { ".type": "Cs", ".hardware_stages": {} },
            { ".type": "Cs", ".hardware_stages": [".cs"] },
          ],
        }),
      ),
  ],
])("reports a PAL note with %s as malformed", async (label, metadata) => {
  for (const analysis of ["inventory", "kernels"] as const) {
    const result = await inspectSuccessfully(amdAbiFixture(65, metadata()), {
      analysis,
    });
    expect(result.value.objects[0]).toMatchObject({
      target: "gfx1030",
      inspection: "malformed",
      amd_target_metadata: { abi: "amdpal" },
    });
  }
  const retained = await inspectSuccessfully(amdAbiFixture(65, metadata()));
  expect(
    retained.value.objects[0]!.amd_pal_metadata?.pipelines.map(
      ({ index, type }) => ({ index, type }),
    ) ?? [],
  ).toEqual(
    label === "truncated MessagePack" ? [] : [{ index: 0, type: "Cs" }],
  );
});
it("shares one decoded-value allowance across a code object's PAL notes", async () => {
  const note = amdDescriptorNoteFixture(
    Buffer.from(
      encode({ "amdpal.pipelines": Array.from({ length: 65536 }, () => ({})) }),
    ),
  );
  const bytes = elfFixture(224, [
    {
      name: ".note",
      type: 7,
      bytes: Buffer.concat([note, note, note, note, note]),
    },
  ]);
  bytes[7] = 65;
  const result = await inspectSuccessfully(bytes, { analysis: "inventory" });
  const row = result.value.objects[0]!;
  expect(row).toMatchObject({ inspection: "capacity", amd_pal_metadata: null });
  expect(row.limitations.join(" ")).toContain("262144-value");
});
it.each([
  [66, "mesa3d", /Mesa3D-ABI metadata is outside/u],
  [0, "unknown", /OS ABI 0 is not a recognized AMDGPU runtime ABI/u],
] as const)(
  "never reads OS ABI %s notes under the HSA schema",
  async (osAbi, abi, limitation) => {
    const note = amdNoteFixture();
    const result = await inspectSuccessfully(
      amdAbiFixture(osAbi, note.subarray(20, 20 + note.readUInt32LE(4))),
    );
    const row = result.value.objects[0]!;
    expect(row).toMatchObject({
      target: "gfx1030",
      inspection: "unsupported",
      amd_target_metadata: {
        os_abi: osAbi,
        abi,
        note_coverage: "partial",
        notes: [],
      },
      amd_pal_metadata: null,
    });
    expect(row.limitations.join(" ")).toMatch(limitation);
    expect(result.value.kernels).toEqual([]);
  },
);
it.each([false, true])(
  "keeps HIP bitcode representation unsupported with wrapped=%s and no declared processor",
  async (wrapped) => {
    const payload = llvmBitcodeFixture(wrapped),
      bytes = hipFixture(payload, "hip-amdgcn-amd-amdhsa--");
    for (const analysis of ["inventory", "kernels"] as const) {
      const result = await inspectSuccessfully(bytes, { analysis });
      const row = result.value.objects.find(({ kind }) => kind === "amdgpu")!;
      expect(row).toMatchObject({
        bundle_id: "hip-amdgcn-amd-amdhsa--",
        target: null,
        payload_target: null,
        inspection: analysis === "inventory" ? "inventory" : "unsupported",
        encoded_size: payload.length,
        location: { size: payload.length },
        sha256:
          analysis === "inventory"
            ? null
            : createHash("sha256").update(payload).digest("hex"),
      });
      expect(row.limitations.join(" ")).toContain("LLVM bitcode");
      expect(row.limitations.join(" ")).not.toContain("not an ELF image");
      expect(result.value.coverage).toMatchObject({
        discovery: "partial",
        payloads: analysis === "inventory" ? "not-requested" : "partial",
      });
      expect(result.value.kernels).toEqual([]);
    }
  },
);
it.each([
  ["amdgcn", "gfx900:xnack+"],
  ["amdgcn", "gfx900+xnack"],
  ["amdgcn", "gfx900:sramecc-:xnack+"],
  ["amdgpu", "gfx900:xnack+"],
  ["amdgpu9", "gfx900:xnack+"],
  ["amdgpu9.00", "gfx900:sramecc-:xnack+"],
])(
  "preserves matching AMDGPU %s note features with ELF processor flags (%s)",
  async (triple, target) => {
    const noteTarget = `${triple}-amd-amdhsa--${target}`;
    const payload = amdFixture(false, undefined, noteTarget);
    payload.writeUInt32LE(0x12c, 48);
    const result = await inspectSuccessfully(
      hipFixture(payload, `hipv4-amdgcn-amd-amdhsa--${target}`),
      { targets: [target] },
    );
    expect(
      result.value.objects.find(({ kind }) => kind === "amdgpu"),
    ).toMatchObject({
      target,
      payload_target: noteTarget,
      target_consistency: "consistent",
      inspection: "complete",
    });
    expect(result.value.kernels).toHaveLength(1);
    expect(result.value.coverage.payloads).toBe("complete");
  },
);
it.each(["amdgcn", "amdgpu9.00"])(
  "does not choose between conflicting AMDGPU %s note and ELF processor identities",
  async (triple) => {
    const declared = `${triple}-amd-amdhsa--gfx900:xnack+`;
    const bytes = amdFixture(false, undefined, declared);
    bytes.writeUInt32LE(0x141, 48); // EF_AMDGPU_MACH gfx1100
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]).toMatchObject({
      target: null,
      payload_target: null,
      target_consistency: "unknown",
      inspection: "partial",
      amd_target_metadata: {
        flags: "0x00000141",
        processor: "gfx1100",
        note_coverage: "complete",
        notes: [{ target: declared, target_state: "declared" }],
      },
    });
    expect(result.value.objects[0]!.limitations.join(" ")).toContain(
      "processor flags conflict with target note metadata",
    );
    expect(result.value.kernels).toHaveLength(1);
  },
);
it.each([
  "producer-specific-gpu-target",
  "amdgpu9.00-amd-amdhsa--gfx900:xnack",
])(
  "retains the unrecognized AMDGPU note target %s without substituting ELF processor flags",
  async (noteTarget) => {
    const result = await inspectSuccessfully(
      hipFixture(amdFixture(false, undefined, noteTarget)),
      { targets: ["gfx900"] },
    );
    const row = result.value.objects.find(({ kind }) => kind === "amdgpu");
    expect(row).toMatchObject({
      target: "gfx900",
      payload_target: noteTarget,
      target_consistency: "unknown",
      inspection: "complete",
    });
    expect(result.value.coverage.payloads).toBe("complete");
    expect(result.value.kernels).toMatchObject([
      { name: "add_one", parameter_bytes: 12, registers: { sgpr: 6, vgpr: 2 } },
    ]);
    expect(row?.limitations.join(" ")).not.toContain(
      "Conflicting target declarations",
    );
    expect(result.value.kernels[0]?.limitations.join(" ")).not.toContain(
      "Conflicting target declarations",
    );
  },
);
it("retains kernels from conflicting AMDGPU notes without choosing either note or ELF flags", async () => {
  const first = amdNoteFixture();
  const second = amdNoteFixture(false, "amdgcn-amd-amdhsa--gfx1100");
  const bytes = amdFixture(false, second);
  const firstDescriptor = bytes.indexOf(first) + 20;
  const result = await inspectSuccessfully(bytes);
  expect(result.value.objects).toMatchObject([
    {
      kind: "amdgpu",
      target: null,
      payload_target: null,
      target_consistency: "unknown",
      inspection: "partial",
      amd_target_metadata: {
        note_coverage: "complete",
        notes: [
          {
            target: "amdgcn-amd-amdhsa--gfx900",
            target_state: "declared",
            location: { offset: firstDescriptor, size: first.readUInt32LE(4) },
          },
          {
            target: "amdgcn-amd-amdhsa--gfx1100",
            target_state: "declared",
            location: {
              offset: firstDescriptor + first.length,
              size: second.readUInt32LE(4),
            },
          },
        ],
      },
    },
  ]);
  expect(result.value.objects[0]?.limitations).toContainEqual(
    expect.stringMatching(
      /conflicting processor targets.*identity is unknown/iu,
    ),
  );
  expect(result.value.coverage).toMatchObject({
    discovery: "partial",
    payloads: "partial",
  });
  expect(result.value.kernels).toMatchObject([
    { name: "add_one", parameter_bytes: 12, registers: { sgpr: 6, vgpr: 2 } },
    { name: "add_one", parameter_bytes: 12, registers: { sgpr: 6, vgpr: 2 } },
  ]);
  expect(new Set(result.value.kernels.map(({ id }) => id)).size).toBe(2);
  const selected = await inspectSuccessfully(bytes, { targets: ["gfx900"] });
  expect(selected.value.objects[0]).toMatchObject({
    target: null,
    payload_target: null,
    target_consistency: "unknown",
    inspection: "not-selected",
  });
  expect(selected.value.kernels).toEqual([]);
});
it.each(
  [
    "amdgcn-amd-amdhsa-unknown-",
    "amdgpu9.00-amd-amdhsa--",
    "amdgpu9.00-amd-amdhsa-unknown-",
  ].flatMap((prefix) =>
    (
      [
        ["gfx900", "gfx900", "consistent"],
        ["gfx1100", "gfx900", "conflict"],
        ["gfx900", "gfx900:xnack+", "unknown"],
        ["gfx900", "gfx900+xnack", "unknown"],
        ["gfx900+xnack", "gfx900", "unknown"],
        ["GFX900", "gfx900", "unknown"],
        ["gfx900", "GFX900", "unknown"],
      ] as const
    ).map(([inventoryTarget, payloadTargetId, consistency]) => ({
      inventoryTarget,
      payloadTarget: `${prefix}${payloadTargetId}`,
      consistency,
    })),
  ),
)(
  "compares AMDGPU inventory $inventoryTarget with note $payloadTarget as $consistency",
  async ({ inventoryTarget, payloadTarget, consistency }) => {
    const bytes = hipFixture(
      amdFixture(false, undefined, payloadTarget),
      `hipv4-amdgcn-amd-amdhsa--${inventoryTarget}`,
    );
    const result = await inspectSuccessfully(bytes, {
      targets: [inventoryTarget],
    });
    const row = result.value.objects.find((value) => value.kind === "amdgpu")!;
    expect(row.payload_target).toBe(payloadTarget);
    expect(result.value.kernels).toHaveLength(1);
    if (consistency === "conflict") {
      expect(row).toMatchObject({
        target: inventoryTarget,
        target_consistency: "conflict",
        inspection: "partial",
      });
      expect(result.value.coverage.payloads).toBe("partial");
      expect(result.value.kernels[0]!.limitations.join(" ")).toContain(
        "Conflicting target declarations",
      );
    } else {
      expect(row).toMatchObject({
        target: inventoryTarget,
        target_consistency: consistency,
        inspection: "complete",
      });
      expect(result.value.coverage.payloads).toBe("complete");
      expect(result.value.kernels[0]!.limitations.join(" ")).not.toContain(
        "Conflicting target declarations",
      );
    }
  },
);
it.each([
  "hipv4-amdgcn-amd-amdhsa--gfx900",
  "hipv4-amdgcn-amd-amdhsa-gfx900",
  "hipv4-amdgcn-amd-amdhsa-opaque",
  "hipv4-amdgpu9.00-amd-amdhsa--gfx900",
])("keeps discovered HIP targets selectable for %s", async (targetId) => {
  const bytes = hipFixture(amdFixture(), targetId);
  const inventory = await inspectSuccessfully(bytes, { analysis: "inventory" });
  const row = inventory.value.objects.find((value) => value.kind === "amdgpu")!;
  const expectedTarget = targetId.endsWith("opaque")
    ? "amdgcn-amd-amdhsa--gfx900"
    : "gfx900";
  expect(row.target).toBe(expectedTarget);
  const selected = await inspectSuccessfully(bytes, {
    targets: [expectedTarget],
  });
  expect(selected.value.kernels).toHaveLength(1);
  expect(
    selected.value.objects.find((value) => value.kind === "amdgpu"),
  ).toMatchObject({
    target: expectedTarget,
    payload_target: "amdgcn-amd-amdhsa--gfx900",
    target_consistency: targetId.endsWith("opaque")
      ? "single-source"
      : "consistent",
    inspection: "complete",
  });
});
it.each(["gfx11-generic", "gfx9-4-generic"] as const)(
  "preserves and exactly selects the generic AMDGPU processor %s",
  async (processor) => {
    const noteTarget = `amdgcn-amd-amdhsa--${processor}`;
    const payload = amdFixture(false, undefined, noteTarget);
    payload.writeUInt32LE(processor === "gfx11-generic" ? 0x54 : 0x5f, 48);
    const bytes = hipFixture(payload, `hipv4-amdgcn-amd-amdhsa--${processor}`);
    const result = await inspectSuccessfully(bytes, { targets: [processor] });
    expect(
      result.value.objects.find(({ kind }) => kind === "amdgpu"),
    ).toMatchObject({
      kind: "amdgpu",
      target: processor,
      payload_target: noteTarget,
      target_consistency: "consistent",
      inspection: "complete",
    });
    expect(result.value.kernels).toHaveLength(1);
  },
);
it("recognizes a modern AMDGPU triple inside compressed CCOB v3", async () => {
  const targetId = "hipv4-amdgpu9.00-amd-amdhsa--gfx900";
  const bytes = ccobFixture(3, "zstd", hipFixture(amdFixture(), targetId));
  const result = await inspectSuccessfully(bytes);
  expect(
    result.value.objects.find(({ bundle_id }) => bundle_id === targetId),
  ).toMatchObject({
    kind: "amdgpu",
    target: "gfx900",
    payload_target: "amdgcn-amd-amdhsa--gfx900",
    target_consistency: "consistent",
    inspection: "complete",
  });
  expect(result.value.kernels).toHaveLength(1);
});
it("bounds standalone AMD note discovery before retaining metadata", async () => {
  const result = await inspectSuccessfully(
    elfFixture(224, [
      { name: ".note", type: 7, bytes: Buffer.alloc(8 * 1024 * 1024 + 1) },
    ]),
    { analysis: "inventory" },
  );
  expect(result.value.objects[0]).toMatchObject({
    target: "gfx900",
    inspection: "capacity",
  });
  expect(result.value.objects[0]!.limitations).toContainEqual(
    expect.stringMatching(/note discovery.*8 MiB.*metadata budget/iu),
  );
  expect(result.value.kernels).toEqual([]);
});
it("reads PE raw-size fallback and ELF-host section locations", async () => {
  for (const bytes of [
    peGpuFixture(),
    elfFixture(62, [{ name: ".nv_fatbin", bytes: cudaFixture() }]),
  ]) {
    const result = await inspectSuccessfully(bytes);
    expect(result.value.kernels).toHaveLength(2);
    expect(result.value.objects[0]!.location.section_index).not.toBeNull();
    expect(result.value.objects[1]!.location.container_id).toBe(
      result.value.objects[0]!.id,
    );
  }
});
it("coalesces aliased CUDA metadata before expanding the temporary index", async () => {
  const bytes = cubinFixture({ globalRecords: 65536, globalAliases: 1024 });
  expect(bytes.length).toBeLessThan(1024 * 1024);
  const result = await inspectSuccessfully(bytes);
  expect(result.value.objects[0]!.inspection).toBe("complete");
  expect(result.value.kernels).toHaveLength(1);
  expect(result.value.kernels[0]!.registers.physical).toBe(10);
});
it("retains unknown PTX virtual counts and partial payload coverage", async () => {
  const result = await inspectSuccessfully(
    Buffer.from(ptxFixture.replace("%r<9>", "r0, r1, %r<4>, %s<8>")),
  );
  expect(result.value.kernels[0]!.registers.virtual[0]).toEqual({
    type: ".b32",
    count: 14,
  });
  const unsupported = await inspectSuccessfully(
    Buffer.from(ptxFixture.replace("%r<9>", "%r[4]")),
  );
  expect(unsupported.value.objects[0]!.inspection).toBe("partial");
  expect(unsupported.value.coverage.payloads).toBe("partial");
  expect(unsupported.value.kernels[0]!.registers.virtual[0]).toEqual({
    type: ".b32",
    count: null,
  });
});
it.each(["spaced", "compact", "mixed"])(
  "counts %s PTX register keywords while retaining byte provenance",
  async (spacing) => {
    const directive = spacing === "spaced" ? ".reg " : ".reg";
    const header = ".version 8.8\n.target sm_80\n// GPU 寄存器 🎯\n";
    const entry = `.entry k() { ${directive}.b32 %r<4>; ${spacing === "mixed" ? ".reg " : directive}.b32 r0, r1, %r4; ${directive}.b64 %rd<2>; ret; }`;
    const source = header + entry;
    const result = await inspectSuccessfully(Buffer.from(source));
    expect(result.value.objects[0]!.inspection).toBe("complete");
    expect(result.value.coverage.payloads).toBe("complete");
    expect(result.value.ptx_artifacts[0]!.text).toBe(source);
    const kernel = result.value.kernels[0]!;
    expect(kernel.registers.virtual).toEqual([
      { type: ".b32", count: 7 },
      { type: ".b64", count: 2 },
    ]);
    expect(kernel.location).toMatchObject({
      offset: Buffer.byteLength(header),
      size: Buffer.byteLength(entry),
    });
  },
);
it("keeps unsupported compact PTX register types partial", async () => {
  const result = await inspectSuccessfully(
    Buffer.from(ptxFixture.replace(".reg .b32", ".reg.v2.b32")),
  );
  expect(result.value.objects[0]!.inspection).toBe("partial");
  expect(result.value.coverage.payloads).toBe("partial");
  expect(result.value.kernels[0]!.registers.virtual).toEqual([
    { type: ".v2 .b32", count: null },
    { type: ".b64", count: 5 },
  ]);
});
it.each([64, 65])(
  "counts all %d scalar names in one PTX register list",
  async (count) => {
    const names = Array.from(
      { length: count },
      (_, index) => `%r${index}`,
    ).join(", ");
    const result = await inspectSuccessfully(
      Buffer.from(
        `.version 8.8\n.target sm_80\n.address_size 64\n.entry k() { .reg .b32 ${names}; ret; }\n`,
      ),
    );
    expect(result.value.objects[0]!.inspection).toBe("complete");
    expect(result.value.coverage.payloads).toBe("complete");
    expect(result.value.kernels[0]!.registers.virtual).toEqual([
      { type: ".b32", count },
    ]);
  },
);
it("retains PTX kernels before and after a long scalar register list", async () => {
  const names = Array.from({ length: 65 }, (_, index) => `%r${index}`).join(
    ", ",
  );
  const result = await inspectSuccessfully(
    Buffer.from(
      `.version 8.8\n.target sm_80\n.address_size 64\n.entry before() { ret; }\n.entry affected() { .reg .b32 ${names}; ret; }\n.entry after() { ret; }\n`,
    ),
  );
  expect(result.value.objects[0]!.inspection).toBe("complete");
  expect(result.value.coverage.payloads).toBe("complete");
  expect(result.value.kernels.map((kernel) => kernel.name)).toEqual([
    "before",
    "affected",
    "after",
  ]);
  expect(result.value.kernels[1]!.registers.virtual).toEqual([
    { type: ".b32", count: 65 },
  ]);
});
it("retains later PTX kernels when a virtual register total overflows", async () => {
  const result = await inspectSuccessfully(
    Buffer.from(
      ".version 8.8\n.target sm_80\n.address_size 64\n.entry before() { ret; }\n.entry affected() { .reg .b32 %r<9007199254740991>, %s; ret; }\n.entry after() { ret; }\n",
    ),
  );
  expect(result.value.objects[0]!.inspection).toBe("partial");
  expect(result.value.coverage.payloads).toBe("partial");
  expect(result.value.kernels.map((kernel) => kernel.name)).toEqual([
    "before",
    "affected",
    "after",
  ]);
  expect(result.value.kernels[1]!.registers.virtual).toEqual([
    { type: ".b32", count: null },
  ]);
});
it.each([
  ".entry k { ret; }",
  ".entry k() { ret; }",
  ".entry k .maxntid 1 { ret; }",
])("inspects PTX entry with optional parameters: %s", async (entry) => {
  const result = await inspectSuccessfully(
    Buffer.from(`.version 7.0\n.target sm_80\n.address_size 64\n${entry}`),
  );
  expect(result.value.objects[0]!.inspection).toBe("complete");
  expect(result.value.coverage.payloads).toBe("complete");
  expect(result.value.kernels).toMatchObject([
    { name: "k", parameter_count: 0, parameter_bytes: 0, parameters: [] },
  ]);
});
it.each([
  ["parameter", ".u64 output", ".u64 .vendor_specific output"],
  ["shared", "scratch[32]", "scratch[]"],
] as const)(
  "marks unknown PTX %s declarations partial while retaining known facts",
  async (kind, from, to) => {
    const bytes = Buffer.from(ptxFixture.replace(from, to));
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]!.inspection).toBe("partial");
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.ptx_artifacts[0]!.text).toBe(bytes.toString());
    const kernel = result.value.kernels[0]!;
    expect(kernel.registers.virtual[0]).toEqual({ type: ".b32", count: 9 });
    expect(kernel.limitations.join(" ")).toContain(`PTX ${kind} declarations`);
    if (kind === "parameter") {
      expect(kernel.parameter_count).toBe(2);
      expect(kernel.parameter_bytes).toBeNull();
      expect(
        kernel.parameters.map(({ size, offset }) => [size, offset]),
      ).toEqual([
        [null, null],
        [4, null],
      ]);
      expect(kernel.shared_bytes).toBe(32);
    } else {
      expect(kernel.parameter_bytes).toBe(12);
      expect(kernel.shared_bytes).toBeNull();
    }
  },
);
it.each([
  ".ptr .global",
  ".ptr .global .align 16",
  ".ptr.global.align 16",
  ".ptr .global.align 16",
  ".ptr.global .align 16",
])(
  "keeps PTX pointer qualifiers %s complete through the provider",
  async (qualifiers) => {
    const bytes = Buffer.from(
      ptxFixture.replace(".u64 output", `.u64 ${qualifiers} output`),
    );
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]!.inspection).toBe("complete");
    expect(result.value.coverage.payloads).toBe("complete");
    expect(result.value.ptx_artifacts[0]!.text).toBe(bytes.toString());
    expect(result.value.kernels[0]).toMatchObject({
      parameter_count: 2,
      parameter_bytes: 12,
      parameters: [
        { name: "output", offset: 0, size: 8 },
        { name: "value", offset: 8, size: 4 },
      ],
    });
  },
);
it.each([".align 8 .b8", ".b8 .align 8"])(
  "retains PTX array parameter identity and layout with %s",
  async (type) => {
    const bytes = Buffer.from(
      ptxFixture.replace(".u64 output", `${type} payload[8]`),
    );
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]!.inspection).toBe("complete");
    expect(result.value.coverage.payloads).toBe("complete");
    expect(result.value.ptx_artifacts[0]!.text).toBe(bytes.toString());
    expect(result.value.kernels[0]).toMatchObject({
      parameter_count: 2,
      parameter_bytes: 12,
      parameters: [
        { name: "payload", type: ".b8", offset: 0, size: 8 },
        { name: "value", offset: 8, size: 4 },
      ],
    });
  },
);
it.each(["9007199254740991", "0x1fffffffffffff"])(
  "retains PTX parameter facts when aligning an extent of %s exceeds the exact range",
  async (extent) => {
    const result = await inspectSuccessfully(
      Buffer.from(
        `.version 8.0
.target sm_80
.entry wide(.param .b8 payload[${extent}], .param .u32 count, .param .u8 tail) { ret; }
.entry later(.param .u32 value) { ret; }`,
      ),
    );
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.kernels).toMatchObject([
      {
        name: "wide",
        parameter_bytes: null,
        parameters: [
          { name: "payload", offset: 0, size: 9007199254740991 },
          { name: "count", offset: null, size: 4 },
          { name: "tail", offset: null, size: 1 },
        ],
      },
      {
        name: "later",
        parameter_bytes: 4,
        parameters: [{ name: "value", offset: 0, size: 4 }],
      },
    ]);
  },
);

it.each([
  ".b8 .align 3",
  ".b8 .align 4503599627370495",
  ".align 8 .b8 .align 8",
])(
  "retains PTX names and partial layout for unsupported alignment %s",
  async (type) => {
    const bytes = Buffer.from(
      ptxFixture.replace(".u64 output", `${type} payload[8]`),
    );
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]!.inspection).toBe("partial");
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.kernels[0]).toMatchObject({
      parameter_count: 2,
      parameter_bytes: null,
      parameters: [
        { name: "payload", type: ".b8", offset: null, size: null },
        { name: "value", offset: null, size: 4 },
      ],
    });
  },
);
it.each(["whitespace", "comment"] as const)(
  "recognizes standalone PTX after more than 64 KiB of leading %s",
  async (kind) => {
    const prefix =
      kind === "whitespace"
        ? " ".repeat(70 * 1024)
        : `/*${"x".repeat(70 * 1024)}*/\n`;
    const bytes = Buffer.from(prefix + ptxFixture);
    const inventory = await inspect(bytes, { analysis: "inventory" });
    const selected = await inspect(bytes, { targets: ["sm_80"] });
    if (!inventory.ok) throw inventory.error;
    if (!selected.ok) throw selected.error;
    expect(inventory.value.objects[0]!.target).toBe("sm_80");
    expect(selected.value.kernels).toHaveLength(1);
    expect(selected.value.kernels[0]!.location.offset).toBeGreaterThan(
      64 * 1024,
    );
  },
);
it("uses a later module target when selecting standalone PTX", async () => {
  const bytes = Buffer.from(
    ".version 8.8\n.target sm_80\n.entry first() { ret; }\n.target sm_90\n",
  );
  const inventory = await inspect(bytes, { analysis: "inventory" });
  const selected = await inspect(bytes, { targets: ["sm_90"] });
  if (!inventory.ok) throw inventory.error;
  if (!selected.ok) throw selected.error;
  expect(inventory.value.objects[0]!.target).toBe("sm_90");
  expect(selected.value.kernels.map(({ name }) => name)).toEqual(["first"]);
});
it("reports invalid standalone PTX encoding in inventory and kernel inspection", async () => {
  const header = Buffer.from(
    ".version 8.0\n.target sm_80\n.address_size 64\n// ",
  );
  const entry = Buffer.from("\n.visible .entry hello() { ret; }\n");
  const malformed = Buffer.concat([header, Buffer.from([0xff]), entry]);
  const valid = Buffer.concat([header, Buffer.from("café"), entry]);
  for (const analysis of ["inventory", "kernels"] as const) {
    const result = await inspectSuccessfully(malformed, { analysis });
    expect(result.value).toMatchObject({
      format: "ptx",
      artifact: {
        sha256: createHash("sha256").update(malformed).digest("hex"),
      },
      coverage: {
        discovery: "partial",
        payloads: analysis === "kernels" ? "partial" : "not-requested",
      },
      objects: [{ kind: "ptx", target: null, inspection: "malformed" }],
      kernels: [],
      ptx_artifacts: [],
    });
    expect(result.value.objects[0]!.limitations).toContain(
      "PTX is not valid UTF-8 text",
    );

    const control = await inspectSuccessfully(valid, { analysis });
    expect(control.value.coverage.discovery).toBe("complete");
    expect(control.value.objects[0]!.target).toBe("sm_80");
    if (analysis === "kernels") {
      expect(control.value.kernels.map(({ name }) => name)).toEqual(["hello"]);
      expect(
        Buffer.from(control.value.ptx_artifacts[0]!.text).equals(valid),
      ).toBe(true);
    }
  }
});

it.each([
  [
    "an unmatched close",
    ".version 8.0\n.target sm_80\n.entry k() { ret; }}\n.target sm_90\n",
  ],
  ["a close before the first target", ".version 8.0\n}\n.target sm_90\n"],
  [
    "a truncated entry body",
    ".version 8.0\n.target sm_80\n.target sm_90\n.entry k() { ret;\n",
  ],
])("keeps the standalone PTX target unknown after %s", async (_label, text) => {
  const malformed = Buffer.from(text);
  const valid = Buffer.from(
    ".version 8.0\n.target sm_80\n.entry k() { ret; }\n.target sm_90\n",
  );
  for (const analysis of ["inventory", "kernels"] as const) {
    const result = await inspectSuccessfully(malformed, { analysis });
    expect(result.value.coverage.discovery).toBe("partial");
    expect(result.value.objects).toMatchObject([{ kind: "ptx", target: null }]);
    expect(result.value.objects[0]!.inspection).not.toBe("complete");
    expect(result.value.objects[0]!.limitations).toContain(
      "Malformed PTX text prevents complete target discovery.",
    );

    const control = await inspectSuccessfully(valid, { analysis });
    expect(control.value.coverage.discovery).toBe("complete");
    expect(control.value.objects).toMatchObject([
      {
        kind: "ptx",
        target: "sm_90",
        inspection: analysis === "kernels" ? "complete" : "inventory",
        limitations: [],
      },
    ]);
  }
});

it("keeps a UTF-8 character split by the standalone PTX scan budget unexamined", async () => {
  const budget = 16 * 1024 * 1024;
  const header = Buffer.from(".version 8.0\n.target sm_80\n// ");
  const bytes = Buffer.concat([
    header,
    Buffer.alloc(budget - header.length - 1, 0x20),
    Buffer.from("é\n"),
  ]);
  const result = await inspectSuccessfully(bytes, { analysis: "inventory" });
  expect(result.value.coverage.discovery).toBe("partial");
  expect(result.value.objects).toMatchObject([
    { kind: "ptx", target: null, inspection: "partial" },
  ]);
  expect(result.value.objects[0]!.limitations).toEqual([
    "PTX target scan reached the 16 MiB text budget before all module directives were examined.",
  ]);
});
it.each(["truncated", "invalid", "extension"] as const)(
  "retains earlier AMD kernel declarations after a later %s note",
  async (kind) => {
    const tail = Buffer.alloc(kind === "truncated" ? 3 : 24);
    if (kind !== "truncated") {
      tail.writeUInt32LE(7, 0);
      tail.writeUInt32LE(kind === "invalid" ? 1 : 3, 4);
      tail.writeUInt32LE(32, 8);
      tail.write("AMDGPU\0", 12);
      tail[20] = kind === "invalid" ? 0xc1 : 0xd4;
    }
    const payloadTarget = "amdgcn-amd-amdhsa--gfx900";
    for (const { bytes, target, consistency } of [
      {
        bytes: amdFixture(false, tail),
        target: payloadTarget,
        consistency: "single-source",
      },
      {
        bytes: hipFixture(amdFixture(false, tail)),
        target: "gfx900",
        consistency: "consistent",
      },
    ]) {
      const result = await inspectSuccessfully(bytes);
      expect(result.value.kernels).toHaveLength(1);
      expect(result.value.kernels[0]).toMatchObject({
        name: "add_one",
        parameter_bytes: 12,
        registers: { sgpr: 6, vgpr: 2 },
      });
      expect(
        result.value.objects.find((row) => row.kind === "amdgpu")!.inspection,
      ).toBe(kind === "extension" ? "unsupported" : "malformed");
      const identity = {
        target,
        payload_target: payloadTarget,
        target_consistency: consistency,
      };
      expect(
        result.value.objects.find((row) => row.kind === "amdgpu"),
      ).toMatchObject(identity);
      expect(result.value.coverage.payloads).toBe("partial");
      const selected = await inspectSuccessfully(bytes, { targets: [target] });
      expect(
        selected.value.objects.find((row) => row.kind === "amdgpu"),
      ).toMatchObject(identity);
      expect(selected.value.kernels).toEqual(result.value.kernels);
      expect(selected.value.coverage.payloads).toBe("partial");
      const skipped = await inspectSuccessfully(bytes, {
        targets: [target === "gfx900" ? payloadTarget : "gfx900"],
      });
      expect(
        skipped.value.objects.find((row) => row.kind === "amdgpu"),
      ).toMatchObject(
        target === payloadTarget
          ? {
              ...identity,
              inspection: kind === "extension" ? "unsupported" : "malformed",
            }
          : {
              target,
              payload_target: null,
              target_consistency: "unexamined",
              inspection: "not-selected",
            },
      );
      expect(skipped.value.kernels).toEqual([]);
    }
  },
);
it("bounds cumulative CUDA records across separate in-range metadata sections", async () => {
  const record = Buffer.from("042f0800010000000a000000", "hex"),
    records = Buffer.alloc(record.length * 131073);
  for (let offset = 0; offset < records.length; offset += record.length)
    record.copy(records, offset);
  const result = await inspectSuccessfully(
    elfFixture(190, [
      { name: ".nv.info", type: 0x70000000, bytes: records },
      { name: ".nv.info", type: 0x70000000, bytes: records },
    ]),
  );
  expect(result.value.objects[0]!.inspection).toBe("capacity");
  expect(result.value.objects[0]!.limitations.join(" ")).toContain(
    "aggregate record/symbol visits",
  );
});
it.each(["section-names", "symbols"] as const)(
  "retains partial CUBIN coverage when %s are unavailable",
  async (missing) => {
    const bytes = cubinFixture();
    if (missing === "section-names") bytes.writeUInt16LE(0, 62);
    else bytes.writeUInt32LE(1, Number(bytes.readBigUInt64LE(40)) + 3 * 64 + 4);
    const result = await inspectSuccessfully(bytes);
    expect(result.value.objects[0]!.inspection).toBe("partial");
    expect(result.value.coverage.payloads).toBe("partial");
    expect(result.value.kernels).toHaveLength(missing === "symbols" ? 0 : 1);
    expect(result.value.objects[0]!.limitations.join(" ")).toContain(
      missing === "symbols"
        ? "kernel declaration coverage is unknown"
        : "named metadata coverage is partial",
    );
  },
);
it.each(["add_one", "kérnel_日本"])(
  "decodes UTF-8 CUBIN symbol name %s without a name limitation",
  async (name) => {
    const result = await inspectSuccessfully(cubinFixture({ name }));
    const [kernel] = result.value.kernels;
    expect(kernel).toMatchObject({ name, symbol: name });
    expect(kernel!.limitations.join(" ")).not.toContain("not valid UTF-8");
  },
);
it("preserves non-UTF-8 CUBIN symbol bytes in the kernel name", async () => {
  const bytes = cubinFixture();
  const symbolName = bytes.indexOf(Buffer.from("\0add_one\0"));
  expect(symbolName).toBeGreaterThanOrEqual(0);
  bytes[symbolName + 1] = 0xff;
  const result = await inspectSuccessfully(bytes);
  const [kernel] = result.value.kernels;
  expect(kernel?.name).toBe("ÿdd_one");
  expect(kernel!.limitations).toContain(
    `CUDA kernel symbol name is not valid UTF-8; name shows its bytes as Latin-1 (base64 ${Buffer.from("\xffdd_one", "latin1").toString("base64")})`,
  );
});

it.each([9, 10])(
  "preserves parameters and register coverage for text count %d",
  async (textRegisters) => {
    const name = "kernel_" + "argument".repeat(64);
    const result = await inspectSuccessfully(
      cubinFixture({ name, textRegisters, globalRegisters: 10 }),
    );
    const conflict = textRegisters !== 10;
    expect(result.value.kernels[0]).toMatchObject({
      name,
      parameter_count: 2,
      registers: { physical: conflict ? null : 10 },
    });
    expect(result.value.objects[0]!.inspection).toBe(
      conflict ? "partial" : "complete",
    );
    expect(result.value.coverage.payloads).toBe(
      conflict ? "partial" : "complete",
    );
    expect(
      result.value.kernels[0]!.limitations.some((value) =>
        value.includes("Conflicting"),
      ),
    ).toBe(conflict);
  },
);
it.each([
  ["declares no argument records", "", 0],
  ["declares only a parameter constant bank", "040a08000100000010020800", null],
  ["declares only constant-bank parameter offsets", "040c040000000000", null],
] as const)(
  "reads a CUBIN kernel whose nv.info %s",
  async (_case, argumentRecords, expected) => {
    const nvccZeroParameterKernelInfo =
      "043704007e00000003500000031bff00041c0400100000000436040008000000";
    const result = await inspectSuccessfully(
      cubinFixture({
        kernelInfo: `${nvccZeroParameterKernelInfo}${argumentRecords}`,
      }),
    );
    expect(result.value.kernels[0]).toMatchObject({
      name: "add_one",
      parameter_count: expected,
      parameter_bytes: expected,
      parameters: [],
    });
    expect(result.value.objects[0]!.inspection).toBe("complete");
  },
);
it("iterates flat concatenated fatbins beyond the genuine container nesting limit", async () => {
  const result = await inspectSuccessfully(
    Buffer.concat(Array.from({ length: 20 }, () => cudaFixture())),
  );
  expect(result.value.objects).toHaveLength(40);
  expect(result.value.kernels).toHaveLength(40);
  expect(result.value.coverage.discovery).toBe("complete");
});
it("reports checksum corruption and unknown compression as partial, retaining known entries", async () => {
  const corrupt = ccobFixture();
  corrupt[16] = corrupt[16]! ^ 1;
  const result = await inspectSuccessfully(corrupt);
  expect(result.value.coverage.discovery).toBe("partial");
  expect(result.value.objects[0]!.inspection).toBe("malformed");
  const unknown = ccobFixture();
  unknown.writeUInt16LE(99, 6);
  const unsupported = await inspectSuccessfully(unknown);
  expect(unsupported.value.objects[0]!.inspection).toBe("unsupported");
});
it("rejects out-of-range bundle entries without guessing a payload", async () => {
  const bytes = hipFixture();
  bytes.writeBigUInt64LE(BigInt(bytes.length + 1), 32);
  const result = await inspect(bytes);
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTargetFailureError" },
  });
});

it("reports short Clang bundle, CCOB and CUDA fatbin headers as truncated", async () => {
  const cases = [
    [ccobFixture(1, "zlib").subarray(0, 4), "hip-bundle", 4, 20],
    [ccobFixture(1, "zlib").subarray(0, 19), "hip-bundle", 19, 20],
    [ccobFixture(2, "zlib").subarray(0, 20), "hip-bundle", 20, 24],
    [ccobFixture(3, "zlib").subarray(0, 24), "hip-bundle", 24, 32],
    [hipFixture().subarray(0, 24), "hip-bundle", 24, 32],
    [hipFixture().subarray(0, 31), "hip-bundle", 31, 32],
    [cudaFixture().subarray(0, 4), "cuda-fatbin", 4, 16],
    [cudaFixture().subarray(0, 15), "cuda-fatbin", 15, 16],
  ] as const;
  for (const [bytes, format, availableBytes, requiredBytes] of cases) {
    const result = await inspect(bytes, { analysis: "inventory" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "truncated",
          format,
          offset: 0,
          field: "header",
          extent: { availableBytes, requiredBytes },
        },
      },
    });
  }
});

const cutGpuMagics = [
  ["cuda-fatbin", "CUDA fatbinary", cudaFixture().subarray(0, 4), 16],
  [
    "hip-bundle",
    "Clang offload bundle",
    Buffer.from("__CLANG_OFFLOAD_BUNDLE__", "latin1"),
    32,
  ],
  ["hip-bundle", "CCOB", Buffer.from("CCOB", "latin1"), 20],
] as const;

it.each(
  cutGpuMagics.flatMap(([format, label, magic, requiredBytes]) =>
    Array.from({ length: magic.length - 1 }, (_, index) => ({
      format,
      label,
      bytes: magic.subarray(0, index + 1),
      requiredBytes,
    })),
  ),
)(
  "reports a $label magic with $bytes.length observed bytes at EOF as truncated",
  async ({ format, label, bytes, requiredBytes }) => {
    const result = await inspect(bytes, { analysis: "inventory" });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: {
          kind: "truncated",
          format,
          detail: `${label} header is truncated`,
          offset: 0,
          field: "header",
          extent: { availableBytes: bytes.length, requiredBytes },
        },
      },
    });
  },
);

it.each(cutGpuMagics)(
  "keeps a longer %s file that diverges inside the %s magic unsupported",
  async (_format, _label, magic) => {
    const bytes = Buffer.alloc(40);
    magic.copy(bytes, 0, 0, magic.length - 1);
    bytes[magic.length - 1] = magic[magic.length - 1]! ^ 0xff;
    const result = await inspect(bytes, { analysis: "inventory" });
    expect(result).toMatchObject({
      ok: false,
      error: { failure: { kind: "unsupported" } },
    });
  },
);

it("preserves standalone PTX BOM and trailing NUL bytes in the retained text artifact", async () => {
  const bytes = Buffer.from("\uFEFF" + ptxFixture + "\0");
  const result = await inspectSuccessfully(bytes);
  expect(
    Buffer.compare(Buffer.from(result.value.ptx_artifacts[0]!.text), bytes),
  ).toBe(0);
  expect(result.value.ptx_artifacts[0]!.byte_length).toBe(bytes.length);
});
it("rejects a changed full-file identity before applying positional object selection", async () => {
  const bytes = cudaFixture();
  const result = await inspect(bytes, {
    expected_sha256: "0".repeat(64),
    object_ids: ["file@10"],
  });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisArtifactChangedError" },
  });
});
it("iterates mixed plain/CCOB bundles without counting flat records as nesting", async () => {
  const records = Array.from({ length: 20 }, (_, index) =>
    index % 2 === 0 ? hipFixture() : ccobFixture(),
  );
  const result = await inspectSuccessfully(Buffer.concat(records));
  expect(result.value.kernels).toHaveLength(20);
  expect(result.value.coverage.discovery).toBe("complete");
});
it("does not recognize a CCOB signature after its first byte is corrupted", async () => {
  const bytes = ccobFixture(3, "zlib");
  bytes[0] = bytes[0]! | 0x80;
  const result = await inspect(bytes);
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTargetFailureError" },
  });
});
it("requires the PTX version directive before any module content", async () => {
  const result = await inspect(Buffer.from(`unexpected-prefix ${ptxFixture}`));
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTargetFailureError" },
  });
});
it("retains an embedded CCOB with a corrupted signature as unsupported", async () => {
  const bytes = ccobFixture(3, "zlib");
  bytes[0] = bytes[0]! | 0x80;
  const result = await inspectSuccessfully(
    elfFixture(62, [{ name: ".hip_fatbin", bytes }]),
  );
  expect(result.value.coverage.discovery).toBe("partial");
  expect(result.value.kernels).toEqual([]);
  expect(result.value.objects).toContainEqual(
    expect.objectContaining({
      kind: "native-section",
      inspection: "unsupported",
      limitations: expect.arrayContaining([
        "No supported CUDA/HIP container or PTX declarations were identified",
      ]),
    }),
  );
});
it.each([
  ["unknown COFF machine", 0xffff],
  ["x86 machine with a PE32+ optional header", 0x14c],
] as const)(
  "discovers PE GPU sections with %s",
  async (_description, machine) => {
    const bytes = peGpuFixture();
    const pe = bytes.readUInt32LE(60);
    bytes.writeUInt16LE(machine, pe + 4);
    const result = await inspectSuccessfully(bytes);
    expect(result.value.format).toBe("pe");
    expect(result.value.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(result.value.coverage).toMatchObject({
      discovery: "complete",
      payloads: "complete",
    });
    expect(result.value.kernels.map(({ name }) => name)).toEqual([
      "add_one",
      "add_one",
    ]);
    expect(result.value.ptx_artifacts[0]!.text).toBe(ptxFixture);
  },
);
it("does not dispatch a high-bit-corrupted DOS signature to the PE parser", async () => {
  const bytes = peGpuFixture(Buffer.from(ptxFixture));
  bytes[0] = bytes[0]! | 0x80;
  const result = await inspect(bytes);
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTargetFailureError" },
  });
});
it("preserves the PE layout refusal at the GPU provider boundary", async () => {
  const result = await inspect(pe(0x014c, 4));
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTargetFailureError",
      message: expect.stringContaining("overlapping PE header"),
    },
  });
});
it.each(["zlib", "zstd"] as const)(
  "uses each legacy CCOB v1 %s stream boundary across alignment padding",
  async (codec) => {
    const first = ccobFixture(1, codec),
      second = ccobFixture(2, "zlib"),
      padding = Buffer.alloc((8 - (first.length % 8)) % 8);
    const result = await inspectSuccessfully(
      Buffer.concat([first, padding, second]),
    );
    const bundles = result.value.objects.filter(
      ({ kind }) => kind === "hip-bundle",
    );
    expect(bundles).toHaveLength(2);
    expect(
      bundles.map(({ inspection, decoded_size }) => [inspection, decoded_size]),
    ).toEqual([
      ["complete", expect.any(Number)],
      ["complete", expect.any(Number)],
    ]);
    expect(bundles[0]!.sha256).toBe(bundles[1]!.sha256);
    expect(bundles[0]!.encoded_size).toBe(first.length - 20);
    expect(bundles[0]!.location.size).toBe(first.length - 20);
    expect(bundles[1]!.metadata_location.offset).toBe(
      first.length + padding.length,
    );
    expect(result.value.kernels).toHaveLength(2);
    expect(result.value.coverage.discovery).toBe("complete");
  },
);
it("keeps a later CCOB bundle after a truncated legacy v1 stream", async () => {
  const truncated = ccobFixture(1, "zlib").subarray(0, -1),
    later = ccobFixture(2, "zlib");
  const result = await inspectSuccessfully(Buffer.concat([truncated, later]));
  const bundles = result.value.objects.filter(
    ({ kind }) => kind === "hip-bundle",
  );
  expect(bundles).toHaveLength(2);
  expect(bundles.map(({ inspection }) => inspection)).toEqual([
    "malformed",
    "complete",
  ]);
  expect(result.value.kernels).toHaveLength(1);
  expect(result.value.coverage.discovery).toBe("partial");
  expect(bundles[0]!.limitations.join(" ")).toContain(
    "uncertain recovery candidate",
  );
});
it.each(["checksum", "decoded-size"] as const)(
  "preserves a completed v1 codec extent after a bad %s declaration",
  async (declaration) => {
    const bundle = hipFixture(
        Buffer.from("ordinary CCOB marker"),
        "host-other",
      ),
      compressed = deflateSync(bundle, { level: 0 }),
      header = Buffer.from(ccobFixture(1, "zlib", bundle).subarray(0, 20));
    if (declaration === "checksum") header[12] = header[12]! ^ 1;
    else header.writeUInt32LE(bundle.length + 1, 8);
    const first = Buffer.concat([header, compressed]);
    const result = await inspectSuccessfully(
      Buffer.concat([first, ccobFixture(2, "zlib")]),
    );
    const wrappers = result.value.objects.filter(
      ({ kind }) => kind === "hip-bundle",
    );
    expect(wrappers.map(({ inspection }) => inspection)).toEqual([
      "malformed",
      "complete",
    ]);
    expect(wrappers[0]).toMatchObject({
      encoded_size: compressed.length,
      location: { size: compressed.length },
    });
    expect(wrappers[0]!.limitations.join(" ")).not.toContain("recovery");
    expect(wrappers[1]!.metadata_location.offset).toBe(first.length);
    expect(result.value.coverage.discovery).toBe("partial");
  },
);
it("continues at the declared CCOB boundary after an unsupported codec", async () => {
  const unknown = ccobFixture();
  unknown.writeUInt16LE(99, 6);
  const result = await inspectSuccessfully(
    Buffer.concat([unknown, ccobFixture()]),
  );
  expect(result.value.kernels).toHaveLength(1);
  expect(result.value.coverage.discovery).toBe("partial");
});

it.each([
  { label: "exact JSON integer", decoded: 1n << 28n, projected: 1 << 28 },
  {
    label: "outside exact JSON integer range",
    decoded: 1n << 53n,
    projected: null,
  },
])(
  "keeps later CCOB v3 bundles after a decoded size $label exceeds capacity",
  async ({ decoded, projected }) => {
    const first = ccobFixture(3, "zlib");
    first.writeBigUInt64LE(decoded, 16);
    const result = await inspectSuccessfully(
      Buffer.concat([first, ccobFixture(3, "zlib")]),
    );
    const wrappers = result.value.objects.filter(
      ({ kind }) => kind === "hip-bundle",
    );
    expect(wrappers).toMatchObject([
      {
        inspection: "capacity",
        encoded_size: first.length - 32,
        decoded_size: projected,
        location: { offset: 32, size: first.length - 32 },
      },
      { inspection: "complete", metadata_location: { offset: first.length } },
    ]);
    if (projected === null)
      expect(wrappers[0]?.limitations).toContain(
        `Declared decoded size is ${String(decoded)} bytes, outside the exact integer range of decoded_size`,
      );
    expect(result.value.coverage.discovery).toBe("partial");
    expect(result.value.kernels.map(({ name }) => name)).toEqual(["add_one"]);
  },
);

it("refuses escaped PTX report expansion while preserving bounded interrupted facts", async () => {
  const text = ptxFixture + "\n//" + "\u0001".repeat(3 * 1024 * 1024);
  const result = await inspect(Buffer.from(text));
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError" },
  });
  if (result.ok) throw new Error("expected representation capacity refusal");
  expect(projectAnalysisError(result.error)).toMatchObject({
    details: {
      reported_limits: {
        boundary: "gpu-retained-report-bytes",
        maximum: 16_777_216,
      },
    },
  });
  const partial = gpuCodeObjectsPartialSchema.parse(
    parseEvidence(result.error.partialObservation).normalized_result,
  );
  expect(partial.ptx_artifacts).toEqual([]);
  expect(partial.objects).toHaveLength(1);
  expect(partial.artifact.sha256).toBeNull();
});

it("distinguishes impossible Clang bundle counts from a framed over-capacity directory", async () => {
  const empty = Buffer.alloc(32);
  Buffer.from("__CLANG_OFFLOAD_BUNDLE__").copy(empty);
  const emptyResult = await inspectSuccessfully(empty, {
    analysis: "inventory",
  });
  expect(emptyResult.value.objects).toEqual([]);
  const truncated = hipFixture().subarray(0, 32);
  for (const count of [65537n, 0xffffffffffffffffn]) {
    const bytes = Buffer.from(truncated);
    bytes.writeBigUInt64LE(count, 24);
    const result = await inspect(bytes, { analysis: "inventory" });
    if (result.ok) throw new Error("Expected malformed directory");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
    });
  }
  const framed = Buffer.alloc(32 + 65537 * 25);
  Buffer.from("__CLANG_OFFLOAD_BUNDLE__").copy(framed);
  framed.writeBigUInt64LE(65537n, 24);
  for (let index = 0; index < 65537; index++) {
    const row = 32 + index * 25;
    framed.writeBigUInt64LE(BigInt(framed.length), row);
    framed.writeBigUInt64LE(1n, row + 16);
    framed[row + 24] = 0x78;
  }
  const result = await inspect(framed, { analysis: "inventory" });
  if (result.ok) throw new Error("Expected directory capacity failure");
  const projected = projectAnalysisError(result.error);
  expect(projected.details).not.toHaveProperty("limit");
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "memory",
      reported_limits: {
        boundary: "hip-bundle-entries",
        maximum: 65_536,
        lower_bound: 65537,
      },
      refusal: { kind: "fixed_ceiling", limit: 65536, unit: "count" },
    },
  });
});

it("checks Clang bundle ID bounds before the retained directory allowance", async () => {
  const name = "host-" + "x".repeat(65_537 - 5);
  const header = Buffer.alloc(56);
  header.write("__CLANG_OFFLOAD_BUNDLE__");
  header.writeBigUInt64LE(1n, 24);
  header.writeBigUInt64LE(BigInt(header.length + name.length), 32);
  header.writeBigUInt64LE(1n, 40);
  header.writeBigUInt64LE(BigInt(name.length), 48);
  const framed = Buffer.concat([header, Buffer.from(name), Buffer.alloc(1)]);
  const limited = await inspect(framed, { analysis: "inventory" });
  if (limited.ok) throw new Error("Expected a directory capacity failure");
  const projected = projectAnalysisError(limited.error);
  expect(projected.details).not.toHaveProperty("limit");
  expect(projected.details?.refusal).toMatchObject({
    kind: "fixed_ceiling",
    limit: 65536,
    unit: "bytes",
  });
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      resource: "memory",
      reported_limits: {
        boundary: "hip-bundle-id-bytes",
        required: 65537,
        maximum: 65_536,
        maximum_object_bytes: 134_217_728,
        maximum_report_bytes: 16_777_216,
      },
    },
  });

  const short = Buffer.from(header);
  short.writeBigUInt64LE(BigInt(short.length), 32);
  short.writeBigUInt64LE(0n, 40);
  const overlaps = Buffer.from(framed);
  overlaps.writeBigUInt64LE(BigInt(header.length + 1), 32);
  for (const bytes of [short, overlaps]) {
    const result = await inspect(bytes, { analysis: "inventory" });
    if (result.ok) throw new Error("Expected a malformed bundle directory");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
    });
  }
});

it("keeps Clang directory sizes as report lower bounds even at the last entry", async () => {
  const id = "x".repeat(2048);
  const bytes = hipFixture(Buffer.alloc(0), id, [
    { id, bytes: Buffer.alloc(0) },
  ]);
  const partial = await inspect(bytes, {
    analysis: "inventory",
    max_report_bytes: 2000,
  });
  if (partial.ok) throw new Error("Expected an unfinished directory");
  const { details } = projectAnalysisError(partial.error);
  expect(details).toMatchObject({
    reported_limits: {
      boundary: "hip-bundle-directory-bytes",
      lower_bound: bytes.length - id.length,
    },
    limit: { parameter: "max_report_bytes", effective_value: 2000 },
    refusal: { kind: "adjustable_budget" },
  });
  expect(details?.reported_limits).not.toHaveProperty("required");
  expect(details?.limit).not.toHaveProperty("required_value");

  const final = await inspect(bytes, {
    analysis: "inventory",
    max_report_bytes: bytes.length - 1,
  });
  if (final.ok) throw new Error("Expected the final ID to exceed the budget");
  const atDirectorySize = await inspect(bytes, {
    analysis: "inventory",
    max_report_bytes: bytes.length,
  });
  if (atDirectorySize.ok)
    throw new Error("Expected retained facts to exceed directory bytes");
  expect(projectAnalysisError(atDirectorySize.error).code).toBe(
    "resource_constraint",
  );
  const last = projectAnalysisError(final.error).details;
  expect(last).toMatchObject({
    reported_limits: {
      boundary: "hip-bundle-directory-bytes",
      lower_bound: bytes.length,
    },
    limit: { parameter: "max_report_bytes", effective_value: bytes.length - 1 },
  });
  expect(last?.reported_limits).not.toHaveProperty("required");
  expect(last?.limit).not.toHaveProperty("required_value");
  expect(last?.refusal).not.toHaveProperty("required_value");
  const recovered = await inspectSuccessfully(bytes, { analysis: "inventory" });
  expect(recovered.value.objects).toHaveLength(3);
});

it.each([256, 257])(
  "reports aggregate Clang directory capacity for %i admissible IDs",
  async (count) => {
    const idBytes = 65_536;
    const entryBytes = 24 + idBytes;
    const directoryEnd = 32 + count * entryBytes;
    const framed = Buffer.alloc(directoryEnd + 1, 0x78);
    framed.write("__CLANG_OFFLOAD_BUNDLE__");
    framed.writeBigUInt64LE(BigInt(count), 24);
    for (let index = 0; index < count; index++) {
      const row = 32 + index * entryBytes;
      framed.writeBigUInt64LE(BigInt(directoryEnd), row);
      framed.writeBigUInt64LE(1n, row + 8);
      framed.writeBigUInt64LE(BigInt(idBytes), row + 16);
    }
    const result = await inspect(framed, { analysis: "inventory" });
    if (result.ok) throw new Error("Expected directory capacity failure");
    const projected = projectAnalysisError(result.error);
    expect(projected.details).not.toHaveProperty("limit");
    expect(projected.details).toMatchObject({
      reported_limits: {
        boundary: "hip-bundle-directory-bytes",
        maximum: 16_777_216,
        lower_bound: count === 256 ? directoryEnd : directoryEnd - idBytes,
      },
      refusal: { kind: "fixed_ceiling", limit: 16_777_216, unit: "bytes" },
    });
  },
);

it.each([
  ["max_parser_entries", 1, 2, 3],
  ["max_token_bytes", 25, 31, 51],
] as const)(
  "keeps %s open to larger requirements in the next Clang bundle",
  async (parameter, initial, first, second) => {
    const bytes = Buffer.concat([
      hipFixture(Buffer.alloc(0)),
      hipFixture(Buffer.alloc(0), undefined, [
        { id: "host-" + "x".repeat(46), bytes: Buffer.alloc(0) },
      ]),
    ]);
    const run = (budget: number) =>
      inspect(bytes, { analysis: "inventory", [parameter]: budget });
    const limited = await run(initial);
    if (limited.ok) throw new Error("Expected a first bundle refusal");
    const { details } = projectAnalysisError(limited.error);
    expect(details?.reported_limits).toMatchObject({ lower_bound: first });
    expect(details?.limit).not.toHaveProperty("required_value");
    const next = await run(first);
    if (next.ok) throw new Error("Expected a second bundle refusal");
    expect(
      projectAnalysisError(next.error).details?.reported_limits,
    ).toMatchObject(
      parameter === "max_parser_entries"
        ? { lower_bound: second }
        : { required: second },
    );
    const recovered = await run(second);
    if (!recovered.ok) throw recovered.error;
    expect(recovered.value.objects).toHaveLength(5);
  },
);

const budgetRefusal = (
  parameter: string,
  effective_value: number,
  facts: object = {},
) => ({
  code: "resource_constraint",
  details: {
    limit: { parameter, effective_value, ...facts },
    refusal: { kind: "adjustable_budget", control: parameter },
  },
});

const refusal = async (...args: Parameters<typeof inspect>) => {
  const result = await inspect(...args);
  if (result.ok) throw new Error("Expected the GPU inspection to be refused");
  return projectAnalysisError(result.error);
};

const capacityOf = (parameter: string) => ({
  inspection: "capacity",
  limitations: expect.arrayContaining([
    expect.stringContaining(`(parameter: ${parameter})`),
  ]),
});

const bundleInspections = ({
  value,
}: Awaited<ReturnType<typeof inspectSuccessfully>>) =>
  value.objects
    .filter(({ kind }) => kind === "hip-bundle")
    .map(({ inspection }) => inspection);

const ccobV1 = (codec: "zlib" | "zstd", bundle: Buffer, encoded: Buffer) =>
  Buffer.concat([ccobFixture(1, codec, bundle).subarray(0, 20), encoded]);

const storedV1 = (bundle: Buffer) => {
  const encoded = deflateSync(bundle, { level: 0 });
  return { encoded, bytes: ccobV1("zlib", bundle, encoded) };
};

const byteFrames = (bytes: Buffer, step: number) =>
  Array.from({ length: Math.ceil(bytes.length / step) }, (_, index) =>
    zstdCompressSync(bytes.subarray(index * step, (index + 1) * step)),
  );

const host = "host-x86_64";
const smallBundle = hipFixture(Buffer.from("x"), host);
const paddedPtx = Buffer.from(`${ptxFixture}\n//${"a".repeat(4096)}`);

const ptxOfLength = (length: number) => {
  const header = ".version 8.8\n.target sm_80\n// ";
  const footer = "\n.visible .entry k() { ret; }\n";
  return Buffer.from(
    `${header}${"x".repeat(length - header.length - footer.length)}${footer}`,
  );
};

const inFatbinSection = (bytes: Buffer) =>
  elfFixture(62, [{ name: ".hip_fatbin", type: 1, bytes }]);

const emptySections = (machine: number, count: number, bytes = 0) =>
  elfFixture(
    machine,
    Array.from({ length: count }, (_, index) => ({
      name: `.s${String(index)}`,
      type: 1,
      bytes: Buffer.alloc(bytes),
    })),
  );

it.each([
  {
    parameter: "max_report_bytes",
    bytes: Buffer.from(ptxFixture),
    analysis: "kernels",
    low: 64,
    enough: 1024 * 1024,
    facts: { default_value: 16 * 1024 * 1024, maximum: 16 * 1024 * 1024 },
  },
  {
    parameter: "max_report_bytes",
    bytes: paddedPtx,
    analysis: "kernels",
    low: 2048,
    enough: 1024 * 1024,
    facts: {},
  },
  {
    parameter: "max_token_bytes",
    bytes: hipFixture(),
    analysis: "inventory",
    low: 25,
    enough: 31,
    facts: { required_value: 31, maximum: 65_536 },
  },
  {
    parameter: "max_object_bytes",
    bytes: Buffer.from(ptxFixture),
    analysis: "kernels",
    low: 64,
    enough: 4096,
    facts: { maximum: 128 * 1024 * 1024 },
  },
  {
    parameter: "max_object_bytes",
    bytes: Buffer.from(`${ptxFixture}\n//${"z".repeat(32 * 1024)}`),
    analysis: "kernels",
    low: 1,
    enough: 64 * 1024,
    facts: {},
  },
  {
    parameter: "max_structure_bytes",
    bytes: amdFixture(),
    analysis: "inventory",
    low: 64,
    enough: 65_536,
    facts: { maximum: 512 * 1024 * 1024 },
  },
  {
    parameter: "max_structure_bytes",
    bytes: peGpuFixture(),
    analysis: "inventory",
    low: 64,
    enough: 65_536,
    facts: {},
  },
] as const)(
  "refuses $parameter=$low as an adjustable budget and accepts $enough",
  async ({ parameter, bytes, analysis, low, enough, facts }) => {
    const refused = await refusal(bytes, { analysis, [parameter]: low });
    expect(refused).toMatchObject({
      retryable: false,
      ...budgetRefusal(parameter, low, {
        control_kind: "parameter",
        unit: "bytes",
        ...facts,
      }),
    });
    expect(
      await inspect(bytes, { analysis, [parameter]: enough }),
    ).toMatchObject({ ok: true });
  },
);

it("reports a lower bound when the first over-budget ID or entry leaves the total unknown", async () => {
  const token = await refusal(hipFixture(), {
    analysis: "inventory",
    max_token_bytes: 4,
  });
  expect(token).toMatchObject(budgetRefusal("max_token_bytes", 4));
  expect(token.details?.reported_limits).toMatchObject({
    boundary: "hip-bundle-id-bytes",
    lower_bound: 25,
  });
  expect(token.details?.reported_limits).not.toHaveProperty("required");

  const entries = await refusal(hipFixture(), {
    analysis: "inventory",
    max_parser_entries: 1,
  });
  expect(entries).toMatchObject(
    budgetRefusal("max_parser_entries", 1, {
      control_kind: "parameter",
      maximum: 65_536,
      unit: "count",
    }),
  );
  expect(entries.details?.reported_limits).toMatchObject({ lower_bound: 2 });

  for (const { details } of [token, entries])
    expect(details?.limit).not.toHaveProperty("required_value");
  await inspectSuccessfully(hipFixture(), {
    analysis: "inventory",
    max_parser_entries: 2,
  });
});

it.each([
  {
    parameter: "max_metadata_bytes",
    bytes: amdFixture(),
    low: 16,
    enough: 65_536,
  },
  {
    parameter: "max_parser_visits",
    bytes: amdFixture(),
    low: 2,
    enough: 4096,
  },
  {
    parameter: "max_parser_visits",
    bytes: cubinFixture(),
    low: 1,
    enough: 4096,
  },
])(
  "marks an object incomplete at $parameter=$low and completes it at $enough",
  async ({ parameter, bytes, low, enough }) => {
    const limited = await inspectSuccessfully(bytes, { [parameter]: low });
    expect(limited.value.objects[0]).toMatchObject(capacityOf(parameter));
    const raised = await inspectSuccessfully(bytes, { [parameter]: enough });
    expect(raised.value.objects[0]?.inspection).toBe("complete");
    expect(raised.value.kernels.length).toBeGreaterThan(0);
  },
);

it("keeps CUDA payloads partial until the work budget covers them", async () => {
  const limited = await inspectSuccessfully(cudaFixture("none"), {
    max_work_bytes: 32,
  });
  expect(limited.value.coverage.payloads).toBe("partial");
  expect(limited.value.objects).toContainEqual(
    expect.objectContaining(capacityOf("max_work_bytes")),
  );
  const raised = await inspectSuccessfully(cudaFixture("none"), {
    max_work_bytes: 1024 * 1024,
  });
  expect(raised.value.coverage.payloads).toBe("complete");
});

it("reads the structure of a file larger than the object budget", async () => {
  const { value } = await inspectSuccessfully(emptySections(62, 6, 8), {
    analysis: "inventory",
    max_object_bytes: 256,
    max_structure_bytes: 65_536,
  });
  expect(value.format).toBe("elf");
  expect(value.coverage.discovery).toBe("complete");
});

it("names the smallest report budget that fits an empty inventory", async () => {
  const bytes = emptySections(62, 6, 8);
  const refused = await refusal(bytes, {
    analysis: "inventory",
    max_report_bytes: 500,
  });
  expect(refused).toMatchObject(budgetRefusal("max_report_bytes", 500));
  expect(refused.details?.limit).not.toHaveProperty("required_value");
  const { minimum_report_bytes: minimum } = z
    .object({ minimum_report_bytes: z.number() })
    .parse(refused.details?.reported_limits);
  expect(minimum).toBeGreaterThan(500);
  await inspectSuccessfully(bytes, {
    analysis: "inventory",
    max_report_bytes: minimum,
  });
});

it("scans for containers in reads no larger than the object budget", async () => {
  const source = Buffer.concat([Buffer.alloc(2048), Buffer.from("CCOB")]);
  const calls: Array<{ size: number; limit: number }> = [];
  const nextOffset = await nextGpuContainerOffset(
    {
      size: source.length,
      containerId: null,
      maxObjectBytes: 512,
      async read(offset, size) {
        return source.subarray(offset, offset + size);
      },
      async readBounded(offset, size, limit) {
        calls.push({ size, limit });
        return source.subarray(offset, offset + size);
      },
    },
    0,
  );
  expect(nextOffset).toBe(2048);
  expect(calls.length).toBeGreaterThan(1);
  for (const { size, limit } of calls)
    expect(Math.max(size, limit)).toBeLessThanOrEqual(512);

  const { value } = await inspectSuccessfully(
    Buffer.concat([smallBundle, Buffer.alloc(2048)]),
    { analysis: "inventory", max_object_bytes: 512 },
  );
  expect(value.format).toBe("hip-bundle");
  expect(value.coverage.discovery).toBe("complete");
});

it.each([
  [
    "an entry parameter",
    (type: string) =>
      `.version 8.8\n.target sm_80\n.address_size 64\n.visible .entry wide_param(${type}) {\nret;\n}\n`,
  ],
  [
    "a body parameter",
    (type: string) =>
      `.version 1.3\n.target sm_10\n.entry wide_body() {\n${type};\nret;\n}\n`,
  ],
])("keeps the 128-token limit fixed for %s", async (_name, source) => {
  const { value } = await inspectSuccessfully(
    Buffer.from(source(`.param .u32 p${"[1]".repeat(45)}`)),
  );
  expect(value.objects[0]).toMatchObject({
    inspection: "capacity",
    limitations: expect.arrayContaining([
      "PTX parameter declaration exceeds the fixed 128-token syntax limit",
    ]),
  });
  expect(value.objects[0]?.limitations.join("\n")).not.toContain(
    "(parameter: max_parser_entries)",
  );
});

it("does not count one parameter's tokens as parser entries", async () => {
  const { value } = await inspectSuccessfully(
    Buffer.from(
      ".version 8.8\n.target sm_80\n.address_size 64\n.visible .entry add_one(.param .align 8 .u32 x[4]) {\nret;\n}\n",
    ),
    { max_parser_entries: 4 },
  );
  expect(value.objects[0]?.inspection).toBe("complete");
  expect(value.kernels.map(({ name }) => name)).toEqual(["add_one"]);
});

const inventoryWithin = (
  bytes: Buffer,
  max_object_bytes: number,
  options: Parameters<typeof inspect>[1] = {},
) =>
  inspectSuccessfully(bytes, {
    analysis: "inventory",
    max_object_bytes,
    ...options,
  });
const cutAt = (budget: number) => ({
  kind: "hip-bundle",
  inspection: "capacity",
  limitations: expect.arrayContaining([
    expect.stringContaining(
      `Legacy CCOB v1 compressed payload exceeds the ${String(budget)}-byte object budget (parameter: max_object_bytes)`,
    ),
  ]),
});
const half = Math.floor(smallBundle.length / 2);
const prefixFrames = Buffer.concat(
  byteFrames(smallBundle.subarray(0, half), 4),
);
const frames = Buffer.concat([
  prefixFrames,
  zstdCompressSync(smallBundle.subarray(half)),
]);
const manyFrames = ccobV1("zstd", smallBundle, frames);
const longBundle = hipFixture(
  Buffer.from("p".repeat(smallBundle.length)),
  host,
);
const sibling = storedV1(longBundle);

it("CCOB v1 recovers the next container after a corrupt payload", async () => {
  const corrupt = Buffer.from(ccobFixture(1, "zlib", smallBundle));
  corrupt.fill(0xff, 20);
  const report = await inventoryWithin(
    Buffer.concat([
      corrupt,
      ccobFixture(2, "zlib", smallBundle),
      Buffer.alloc(600),
    ]),
    512,
  );
  expect(bundleInspections(report)).toEqual(["malformed", "complete"]);
  expect(report.value.objects).toHaveLength(4);
});

it.each([
  { gap: 0, expected: ["malformed", "complete"] },
  { gap: 1, expected: ["capacity"] },
])(
  "CCOB v1 recovers a container $gap bytes past the object budget as $expected",
  async ({ gap, expected }) => {
    const corrupt = ccobV1("zlib", smallBundle, Buffer.alloc(180, 0xff));
    const report = await inventoryWithin(
      Buffer.concat([
        corrupt,
        Buffer.alloc(gap, 0xff),
        ccobFixture(2, "zlib", smallBundle),
      ]),
      corrupt.length,
    );
    expect(bundleInspections(report)).toEqual(expected);
  },
);

it("CCOB v1 reports a payload cut by the object budget as capacity, not corruption", async () => {
  const { encoded, bytes } = storedV1(smallBundle);
  expect(encoded.length).toBeGreaterThan(smallBundle.length);
  const cut = await inventoryWithin(bytes, smallBundle.length);
  expect(cut.value.objects[0]).toMatchObject(cutAt(smallBundle.length));
  const raised = await inventoryWithin(bytes, bytes.length + 64);
  expect(raised.value.objects[0]?.inspection).toBe("complete");
});

const skippable = Buffer.alloc(25);
skippable.writeUInt32LE(0x184d2a50, 0);
skippable.writeUInt32LE(17, 4);
const emptyFrame = zstdCompressSync(Buffer.alloc(0));

it.each([
  {
    name: "the last data frame",
    complete: prefixFrames,
    encoded: frames,
    cuts: [0, 1, 2, 3],
  },
  {
    name: "a skippable tail",
    complete: frames,
    encoded: Buffer.concat([frames, skippable]),
    cuts: [0, 1, 2, 3, 6, 10],
  },
  {
    name: "an empty tail frame",
    complete: frames,
    encoded: Buffer.concat([frames, emptyFrame]),
    cuts: [0, 1, 2, 3, 5, emptyFrame.length - 1],
  },
])(
  "CCOB v1 reports a budget that ends inside $name and refills the window after a sibling",
  async ({ complete, encoded, cuts }) => {
    const bytes = ccobV1("zstd", smallBundle, encoded);
    for (const extra of cuts) {
      const budget = complete.length + extra;
      expect(smallBundle.length).toBeLessThanOrEqual(budget);
      expect(budget).toBeLessThan(encoded.length);
      const cut = await inventoryWithin(bytes, budget);
      expect(cut.value.objects).toEqual([
        expect.objectContaining(cutAt(budget)),
      ]);

      const refilled = await inventoryWithin(
        Buffer.concat([sibling.bytes, bytes]),
        sibling.encoded.length + 20 + budget,
      );
      expect(bundleInspections(refilled)).toEqual(["complete", "complete"]);
      expect(
        refilled.value.objects.filter(({ kind }) => kind === "hip-bundle")[1]
          ?.encoded_size,
      ).toBe(encoded.length);
    }
  },
);

it("CCOB v1 completes a payload of several frames within the budget", async () => {
  const report = await inventoryWithin(manyFrames, frames.length + 64);
  expect(report.value.objects[0]?.inspection).toBe("complete");
});

it("CCOB v1 continues discovery after a payload that fills the budget exactly", async () => {
  const frame = zstdCompressSync(smallBundle);
  const exact = ccobV1("zstd", smallBundle, frame);
  const next = hipFixture(Buffer.from("next"), host);
  const window = sibling.encoded.length + 20 + frame.length;
  const work = longBundle.length + smallBundle.length;
  for (const [bytes, budget, max_work_bytes] of [
    [
      Buffer.concat([exact, Buffer.alloc(4)]),
      Math.max(smallBundle.length, frame.length),
    ],
    [
      Buffer.concat([exact, next]),
      Math.max(smallBundle.length, frame.length + 1),
    ],
    ...[0, 1].map(
      (extra) =>
        [
          Buffer.concat([sibling.bytes, exact, next]),
          window + extra,
          window + extra + work,
        ] as const,
    ),
  ] as const) {
    const { value } = await inventoryWithin(
      bytes,
      budget,
      max_work_bytes === undefined ? {} : { max_work_bytes },
    );
    expect(value.coverage.discovery).toBe("complete");
    expect(value.objects[0]?.inspection).toBe("complete");
    if (bytes.length > exact.length + 4)
      expect(new Set(value.objects.map((o) => o.inspection))).toEqual(
        new Set(["complete"]),
      );
  }
});

it("CCOB v1 charges the work of a refilled window once", async () => {
  const firstBundle = hipFixture(Buffer.alloc(200, 0x31), host);
  const first = storedV1(firstBundle);
  const secondBundle = hipFixture(Buffer.alloc(120, 0x41), host);
  const [start, end] = [
    zstdCompressSync(secondBundle.subarray(0, 60)),
    zstdCompressSync(secondBundle.subarray(60)),
  ];
  const encoded = Buffer.concat([start, end]);
  const budget = first.encoded.length + 20 + start.length;
  expect(budget).toBeGreaterThanOrEqual(
    Math.max(secondBundle.length, encoded.length),
  );
  const report = await inventoryWithin(
    Buffer.concat([first.bytes, ccobV1("zstd", secondBundle, encoded)]),
    budget,
    {
      max_work_bytes:
        budget + firstBundle.length + secondBundle.length + encoded.length,
    },
  );
  expect(bundleInspections(report)).toEqual(["complete", "complete"]);
});

it("CCOB v1 accepts padding after a payload that needed a refill", async () => {
  const stored = storedV1(smallBundle).bytes;
  const small = byteFrames(smallBundle, 2);
  const encoded = Buffer.concat(small);
  const padding = encoded.length - stored.length - small[0]!.length;
  expect(padding).toBeGreaterThan(0);
  const report = await inventoryWithin(
    Buffer.concat([
      stored,
      Buffer.alloc(padding),
      ccobV1("zstd", smallBundle, encoded),
      Buffer.alloc(16),
    ]),
    encoded.length,
  );
  expect(bundleInspections(report)).toEqual(["complete", "complete"]);
  expect(
    report.value.objects.filter(({ kind }) => kind === "hip-bundle")[1]
      ?.encoded_size,
  ).toBe(encoded.length);
});

it.each([0, 1, 2, 3, 4])(
  "CCOB v1 blames the frame limit when a skippable frame ends %i bytes before the window",
  async (extra) => {
    const skipped = Buffer.alloc(8 + smallBundle.length + 16);
    skipped.writeUInt32LE(0x184d2a50, 0);
    skipped.writeUInt32LE(skipped.length - 8, 4);
    const result = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "zstd.max_frames": 1 } },
      () =>
        inspect(
          ccobV1(
            "zstd",
            smallBundle,
            Buffer.concat([skipped, zstdCompressSync(smallBundle)]),
          ),
          {
            analysis: "inventory",
            max_object_bytes: skipped.length + extra,
          },
        ),
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        limit: { setting: "zstd.max_frames", effective_value: 1 },
      },
    });
  },
);
it("charges every directory entry that aliases one ELF payload", async () => {
  const payload = emptySections(224, 32);
  const count = 40;
  const id = Buffer.from("hipv4-amdgcn-amd-amdhsa--");
  const entrySize = 24 + id.length;
  const headerSize = 32 + count * entrySize;
  const bundle = Buffer.alloc(headerSize + payload.length);
  Buffer.from("__CLANG_OFFLOAD_BUNDLE__").copy(bundle, 0);
  bundle.writeBigUInt64LE(BigInt(count), 24);
  for (let at = 32; at < headerSize; at += entrySize) {
    bundle.writeBigUInt64LE(BigInt(headerSize), at);
    bundle.writeBigUInt64LE(BigInt(payload.length), at + 8);
    bundle.writeBigUInt64LE(BigInt(id.length), at + 16);
    id.copy(bundle, at + 24);
  }
  payload.copy(bundle, headerSize);

  const refused = await inspectSuccessfully(bundle, {
    analysis: "inventory",
    max_work_bytes: 16_384,
  });
  expect(refused.value.objects).toContainEqual(
    expect.objectContaining(capacityOf("max_work_bytes")),
  );
  const raised = await inspectSuccessfully(bundle, {
    analysis: "inventory",
    max_work_bytes: 512 * 1024,
  });
  expect(raised.value.objects.map((o) => o.inspection)).not.toContain(
    "capacity",
  );
});

it("charges every ELF section that aliases one payload", async () => {
  const payload = ptxOfLength(3860);
  const count = 40;
  const names = Buffer.from("\0.shstrtab\0.hip_fatbin\0");
  const payloadAt = 64;
  const namesAt = Math.ceil((payloadAt + payload.length) / 8) * 8;
  const headersAt = Math.ceil((namesAt + names.length) / 8) * 8;
  const elf = Buffer.alloc(headersAt + (2 + count) * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(elf, 0);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(62, 18);
  elf.writeUInt32LE(1, 20);
  elf.writeBigUInt64LE(BigInt(headersAt), 40);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(64, 58);
  elf.writeUInt16LE(2 + count, 60);
  elf.writeUInt16LE(1, 62);
  payload.copy(elf, payloadAt);
  names.copy(elf, namesAt);
  const section = (
    index: number,
    fields: { name: number; type: number; at: number; size: number },
  ) => {
    const { name, type, at, size } = fields;
    const header = headersAt + index * 64;
    elf.writeUInt32LE(name, header);
    elf.writeUInt32LE(type, header + 4);
    elf.writeBigUInt64LE(BigInt(at), header + 24);
    elf.writeBigUInt64LE(BigInt(size), header + 32);
  };
  section(1, { name: 1, type: 3, at: namesAt, size: names.length });
  for (let index = 0; index < count; index += 1)
    section(2 + index, {
      name: 11,
      type: 1,
      at: payloadAt,
      size: payload.length,
    });

  const { value } = await inspectSuccessfully(elf, {
    analysis: "inventory",
    max_work_bytes: 16_384,
  });
  const sections = value.objects.filter(
    ({ kind }) => kind === "native-section",
  );
  expect(sections.filter((o) => o.inspection === "complete")).toHaveLength(4);
  const limited = sections.filter((o) => o.inspection === "capacity");
  expect(limited).toHaveLength(36);
  for (const object of limited)
    expect(object).toMatchObject(capacityOf("max_work_bytes"));
});

it("applies the object budget to a section's payload", async () => {
  const { value } = await inspectSuccessfully(
    inFatbinSection(ptxOfLength(6060)),
    { analysis: "inventory", max_object_bytes: 4096 },
  );
  expect(
    value.objects.find(({ kind }) => kind === "native-section"),
  ).toMatchObject(capacityOf("max_object_bytes"));
});

const workBundle = hipFixture(Buffer.alloc(2000, 0x41), host);
const workContainer = ccobFixture(2, "zlib", workBundle);
const nestedElf = inFatbinSection(ptxOfLength(2000));
const amdElf = emptySections(224, 48);

it.each([
  {
    nesting: "one PTX section",
    bytes: inFatbinSection(ptxOfLength(6060)),
    work: 6100,
    kind: "native-section",
  },
  {
    nesting: "a compressed container in a section",
    bytes: inFatbinSection(workContainer),
    work: 32 + 32 + workContainer.length + workBundle.length,
    kind: "hip-bundle",
  },
  {
    nesting: "an ELF in a section",
    bytes: inFatbinSection(nestedElf),
    work: nestedElf.length + 256,
    kind: "native-section",
  },
  {
    nesting: "a bundled AMD ELF in a section",
    bytes: inFatbinSection(hipFixture(amdElf, "hipv4-amdgcn-amd-amdhsa--")),
    work: amdElf.length + 512,
    kind: "native-section",
  },
])("charges the bytes of $nesting once", async ({ bytes, work, kind }) => {
  const { value } = await inspectSuccessfully(bytes, {
    analysis: "inventory",
    max_work_bytes: work,
  });
  for (const { inspection } of value.objects)
    expect(["capacity", "partial"]).not.toContain(inspection);
  const selected = value.objects.filter((o) => o.kind === kind);
  expect(selected.length).toBeGreaterThan(0);
  for (const { inspection } of selected) expect(inspection).toBe("complete");
});

it("limits the work budget to 512 MiB", () => {
  const accepts = (max_work_bytes: number) =>
    inspectGpuCodeObjectsInputSchema.safeParse({
      path: "/tmp/sample.ptx",
      analysis: "inventory",
      max_work_bytes,
    }).success;
  expect(accepts(512 * 1024 * 1024)).toBe(true);
  expect(accepts(512 * 1024 * 1024 + 1)).toBe(false);
});

it.each([
  ["hello world ".repeat(100), { max_object_bytes: 512 }],
  ["hello world ".repeat(100), { max_object_bytes: 1 }],
  [
    "this_is_plain_non_gpu_text_with_a_long_identifier_token_123",
    { max_token_bytes: 16 },
  ],
])(
  "keeps text that is not GPU code unsupported under small budgets %#",
  async (text, options) => {
    expect(
      await refusal(Buffer.from(text), { analysis: "inventory", ...options }),
    ).toMatchObject({ code: "unsupported_target" });
  },
);

it.each([
  [".version 8.8\n.target sm_80\n", 7],
  [`.version ${"0".repeat(70_000)}8.0\n.target sm_80\n`, undefined],
])(
  "names the token budget for an oversized PTX header token %#",
  async (text, max_token_bytes) => {
    expect(
      await refusal(Buffer.from(text), {
        analysis: "inventory",
        ...(max_token_bytes === undefined ? {} : { max_token_bytes }),
      }),
    ).toMatchObject(
      budgetRefusal("max_token_bytes", max_token_bytes ?? 65_536),
    );
  },
);

it("stops a scan of CUDA padding when the caller cancels", async () => {
  const container = cudaFixture("none");
  const padded = Buffer.concat([container, Buffer.alloc(2 * 1024 * 1024)]);
  const controller = new AbortController();
  const reason = new Error("cancelled during cuda padding scan");
  let paddingReads = 0;
  const inventory = new GpuInventory(
    { path: "/padded-cuda", analysis: "inventory" },
    controller.signal,
  );
  await expect(
    inventory.inspect({
      size: padded.length,
      containerId: null,
      read: async (offset, size) => padded.subarray(offset, offset + size),
      readBounded: async (offset, size) => {
        if (offset >= container.length && ++paddingReads === 17)
          controller.abort(reason);
        return padded.subarray(offset, offset + size);
      },
    }),
  ).rejects.toMatchObject({ reason: "cancelled", cancellation: { reason } });
});

it("separates short GPU container payloads from conflicting declarations", async () => {
  const cuda = cudaFixture();
  for (const [container, format, width] of [
    [cuda, "cuda-fatbin", 16],
    [ccobFixture(2), "hip-bundle", 24],
    [ccobFixture(3), "hip-bundle", 32],
  ] as const) {
    const cut = container.subarray(0, -2);
    expect(await inspect(cut, { analysis: "inventory" })).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "truncated",
          format,
          field: "payload",
          offset: width,
          extent: {
            availableBytes: cut.length - width,
            requiredBytes: container.length - width,
          },
        },
      },
    });
  }
  const invalid = ccobFixture(2);
  invalid.writeUInt32LE(23, 8);
  for (const input of [invalid, hipFixture().subarray(0, 38)])
    expect(await inspect(input, { analysis: "inventory" })).toMatchObject({
      ok: false,
      error: { failure: { kind: "malformed" } },
    });
});

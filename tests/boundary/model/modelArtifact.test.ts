import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { sha256 as hash } from "../../support/sha256.js";
import { open, writeFile, symlink, truncate, unlink } from "node:fs/promises";
import { join } from "node:path";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { ModelArtifactProvider } from "../../../src/model/ModelArtifactProvider.js";
import { ModelHeaderReader } from "../../../src/model/ModelHeaderReader.js";
import {
  MODEL_HEADER_BYTES,
  MODEL_JSON_NESTING,
  MODEL_METADATA_NESTING,
  MODEL_REPORT_BYTES,
  modelCapacityConstraint,
  modelCapacityFailure,
} from "../../../src/model/ModelFormat.js";
import { readSafetensorsHeader } from "../../../src/model/SafetensorsHeader.js";
import { ParseFailureError } from "../../../src/domain/parseFailure.js";
import { GgufHeader } from "../../../src/model/GgufHeader.js";
import { createModelArtifactService } from "../../../src/composition/model.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  modelArtifactPartialSchema,
  modelArtifactSchema,
} from "../../../src/domain/model/modelArtifact.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  ggufFixture,
  ggufKLayouts,
  ggufShiftedTypeLayouts,
  safetensorsFixture,
} from "../../fixtures/model/model.js";

const MALFORMED_TARGET = {
  _tag: "AnalysisTargetFailureError",
  operation: "inspect_model_artifact",
} as const;

const writeModelFixture = async (bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-model-reader-");
  const path = join(root, "content.without-format-extension");
  await writeFile(path, bytes);
  return { path, root };
};

const providerAt = async (bytes: Buffer) => {
  const fixture = await writeModelFixture(bytes);
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  return { provider, ...fixture };
};

const inspectFixtureHeader = async (bytes: Buffer) => {
  const { provider, path } = await providerAt(bytes);
  return provider.inspect({ path, hash: "header" });
};

const readFixtureHeader = async (bytes: Buffer) => {
  const { provider, path } = await providerAt(bytes);
  const result = await provider.inspect({ path, hash: "header" });
  if (!result.ok) throw result.error;
  return result.value;
};

const readFixtureFully = async (bytes: Buffer) => {
  const { provider, path } = await providerAt(bytes);
  const result = await provider.inspect({ path, hash: "full" });
  if (!result.ok) throw result.error;
  return result.value;
};

const nonzeroPadding = (count: number, first: number) =>
  `${String(count)} nonzero byte(s) in GGUF alignment padding, the first at offset ${String(first)}, were not decoded. GGUF pads with zero bytes.`;

const paddingLimitations = (report: { readonly limitations: string[] }) =>
  report.limitations.filter((line) => line.includes("alignment padding"));

it("refuses a missing model file as the shared selected-file input refusal", async () => {
  const root = await createTestTempDirectory("rea-model-missing-");
  const provider = new ModelArtifactProvider();
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: join(root, "absent.gguf"),
    hash: "header",
  });
  if (result.ok) throw new Error("Missing model file was admitted");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    retry_class: "change_first",
    details: { issues: [{ path: ["path"], reason: "invalid_value" }] },
    remediation: {
      action: "Select an existing, readable regular file as path, then retry.",
    },
  });
});

it.each([
  ["01000000", 1, 16_777_216],
  ["00000001", 16_777_216, 1],
  ["04000000", 4, 67_108_864],
  ["00000004", 67_108_864, 4],
  ["e7030000", 999, 3_875_733_504],
  ["000003e7", 3_875_733_504, 999],
  ["00000000", 0, 0],
  ["ffffffff", 4_294_967_295, 4_294_967_295],
] as const)(
  "preserves unsupported GGUF version bytes %s without assuming byte order",
  async (versionBytes, little, big) => {
    const result = await inspectFixtureHeader(
      Buffer.from(`47475546${versionBytes}`, "hex"),
    );
    if (result.ok) throw new Error("Unknown version admitted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        detail: `GGUF version bytes ${versionBytes} are unsupported (little-endian ${String(little)}, big-endian ${String(big)}; byte order unknown); supported versions are 2 and 3`,
      },
    });
  },
);

it("continues reading little-endian GGUF v2 declarations", async () => {
  const report = await readFixtureHeader(ggufFixture({ version: 2 }).bytes);
  expect(report).toMatchObject({ version: 2, byte_order: "little" });
  expect(report.tensors.map(({ name }) => name)).toEqual(["weight", "quant"]);
});

it("continues refusing the unsupported big-endian GGUF v2 layout", async () => {
  const result = await inspectFixtureHeader(
    ggufFixture({ version: 2, bigEndian: true }).bytes,
  );
  if (result.ok) throw new Error("Big-endian GGUF v2 admitted");
  expect(result.error).toMatchObject({
    ...MALFORMED_TARGET,
  });
});

it.each([false, true])(
  "reads exact GGUF declarations, endian=%s, without hashing tensor payload",
  async (bigEndian) => {
    const fixture = ggufFixture({ bigEndian });
    const { provider, path } = await providerAt(fixture.bytes);
    const result = await provider.inspect({ path, hash: "header" });
    if (!result.ok) throw result.error;
    expect(result.value.artifact).toEqual({
      path,
      file_size: fixture.bytes.length,
      header_sha256: hash(fixture.header),
      header_length: fixture.header.length,
      sha256: null,
      bytes_read: fixture.header.length,
      read_scope: "header",
    });
    expect(result.value.byte_order).toBe(bigEndian ? "big" : "little");
    expect(
      result.value.metadata.find((row) => row.key === "custom.exact")?.value,
    ).toBe("18446744073709551615");
    expect(
      result.value.metadata.find((row) => row.key === "tokenizer.ggml.tokens"),
    ).toMatchObject({
      element_type: "STRING",
      element_count: 10,
      preview_complete: false,
      value: Array.from({ length: 8 }, (_, n) => `token-${String(n)}`),
    });
    expect(
      result.value.tensors.map(({ name, shape, byte_length, file_offset }) => ({
        name,
        shape,
        byte_length,
        file_offset,
      })),
    ).toEqual([
      {
        name: "weight",
        shape: ["2", "2"],
        byte_length: 16,
        file_offset: fixture.dataOffset,
      },
      {
        name: "quant",
        shape: ["32"],
        byte_length: 18,
        file_offset: fixture.dataOffset + 32,
      },
    ]);
    expect(result.value.totals).toMatchObject({
      parameter_count: "36",
      tensor_bytes: 34,
    });
    const full = await provider.inspect({ path, hash: "full" });
    if (!full.ok) throw full.error;
    expect(full.value.artifact.sha256).toBe(hash(fixture.bytes));
    expect(full.value.artifact.header_sha256).toBe(
      result.value.artifact.header_sha256,
    );
  },
);

it.each([false, true])(
  "preserves GGUF empty extents, quantized empty rows and scalars, endian=%s",
  async (bigEndian) => {
    const declarations = [
      { name: "empty_first", type: 0, shape: [0n, 7n], offset: 0n, bytes: 0 },
      { name: "empty_later", type: 0, shape: [3n, 0n], offset: 0n, bytes: 0 },
      {
        name: "empty_quant_first",
        type: 2,
        shape: [0n, 32n],
        offset: 0n,
        bytes: 0,
      },
      {
        name: "empty_quant_later",
        type: 2,
        shape: [32n, 0n],
        offset: 0n,
        bytes: 0,
      },
      { name: "scalar", type: 0, shape: [], offset: 0n, bytes: 4 },
    ];
    const fixture = ggufFixture({ bigEndian, tensors: declarations });
    const report = await readFixtureHeader(fixture.bytes);
    expect(
      report.tensors.map(({ name, shape, byte_length, parameter_count }) => ({
        name,
        shape,
        byte_length,
        parameter_count,
      })),
    ).toEqual(
      declarations.map(({ name, shape, bytes }) => ({
        name,
        shape: shape.map(String),
        byte_length: bytes,
        parameter_count: name === "scalar" ? "1" : "0",
      })),
    );
    expect(report.totals).toMatchObject({
      parameter_count: "1",
      tensor_bytes: 4,
    });
    expect(report.artifact.bytes_read).toBe(fixture.header.length);
  },
);

it.each([
  { name: "excess rank", type: 0, shape: [1n, 1n, 1n, 1n, 1n], bytes: 4 },
  { name: "quantized scalar", type: 2, shape: [], bytes: 0 },
  { name: "Q8_1 incomplete block", type: 9, shape: [31n], bytes: 40 },
])(
  "rejects GGUF $name without relaxing representation constraints",
  async (tensor) => {
    const fixture = ggufFixture({ tensors: [{ ...tensor, offset: 0n }] });
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Expected format refusal");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
    });
  },
);

it.each([8, 24, 40])(
  "accepts format-valid GGUF alignment %s and preserves exact offsets",
  async (alignment) => {
    const fixture = ggufFixture({ alignment });
    const report = await readFixtureHeader(fixture.bytes);
    expect(report.alignment).toBe(alignment);
    expect(report.tensor_data_offset).toBe(fixture.dataOffset);
    expect(
      report.tensors.every((row) => (row.file_offset ?? 1) % alignment === 0),
    ).toBe(true);
    expect(report.tensors[1]?.file_offset).toBe(
      fixture.dataOffset + Math.ceil(16 / alignment) * alignment,
    );
  },
);

it("aligns the GGUF data section after an empty tensor directory", async () => {
  const base = ggufFixture({ tensors: [], metadata: [] });
  const dataOffset = Math.ceil(base.header.length / 32) * 32;
  const report = await readFixtureHeader(base.bytes);
  expect(report.tensors).toEqual([]);
  expect(report.tensor_data_offset).toBe(dataOffset);
  expect(report.artifact.header_length).toBe(base.header.length);
  expect(await readFixtureHeader(base.header)).toMatchObject({
    tensors: [],
    tensor_data_offset: base.header.length,
    artifact: { header_length: base.header.length },
  });
});

it.each([0, 1, 2, 4, 12])(
  "rejects GGUF alignment %s outside positive multiples of eight",
  async (alignment) => {
    const base = ggufFixture();
    const fixture = ggufFixture({
      metadata: [
        { key: "general.alignment", type: 4, value: base.u32(alignment) },
      ],
    });
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Invalid alignment accepted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
    });
  },
);

it.each([
  "General.name",
  "general.naïve",
  "general..name",
  "general/name",
  "general.-name",
  "general.name-",
  "general.double--name",
  "general.name_",
  "general.__name",
])(
  "rejects invalid GGUF metadata key %s before publishing facts",
  async (key) => {
    const fixture = ggufFixture({
      metadata: [{ key, type: 7, value: Buffer.from([1]) }],
    });
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Invalid metadata key accepted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
    });
  },
);

it.each(["general.base_model.0.name", "gpt-oss.name", "wavtokenizer-dec.name"])(
  "accepts standardized GGUF metadata key %s",
  async (key) => {
    const { text } = ggufFixture();
    const fixture = ggufFixture({
      metadata: [{ key, type: 8, value: text("parent") }],
    });
    const report = await readFixtureHeader(fixture.bytes);
    expect(report.metadata[0]).toMatchObject({ key, value: "parent" });
  },
);

it.each([67_324_752, 67_324_760, 99_999_993, 100_000_000])(
  "admits safetensors declared header length %s before its independent representation limit",
  async (length) => {
    const bytes = Buffer.alloc(9);
    bytes.writeBigUInt64LE(BigInt(length));
    bytes[8] = 0x7b;
    const { path, provider } = await providerAt(bytes);
    const file = await open(path, "r+");
    try {
      await file.truncate(8 + length);
    } finally {
      await file.close();
    }
    const result = await provider.inspect({ path, hash: "header" });
    if (result.ok) throw new Error("Representation limit was bypassed");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: { maximum_representation_bytes: MODEL_REPORT_BYTES },
    });
  },
);

it("retains the absolute header budget for GGUF without allocating that extent", async () => {
  const { path } = await providerAt(Buffer.alloc(0));
  const file = await open(path, "r+");
  onTestFinished(() => file.close());
  await file.truncate(MODEL_HEADER_BYTES + 9);
  const reader = new ModelHeaderReader(file, MODEL_HEADER_BYTES + 9);
  expect(() => reader.guarantee(MODEL_HEADER_BYTES)).not.toThrow();
  try {
    reader.guarantee(MODEL_HEADER_BYTES + 1);
    expect.unreachable("Expected a model header capacity failure");
  } catch (cause) {
    expect(cause).toBeInstanceOf(ParseFailureError);
    if (!(cause instanceof ParseFailureError))
      throw new Error("Expected a model header capacity failure");
    expect(cause.failure).toMatchObject({
      kind: "limit",
      format: "model",
      limit: { name: "header-bytes", maximum: MODEL_HEADER_BYTES },
    });
  }
});

it("separates impossible string lengths from nesting capacity", async () => {
  const base = ggufFixture({ tensors: [] });
  const oversized = ggufFixture({
    metadata: [
      {
        key: "custom.length",
        type: 8,
        value: base.u64(BigInt(Number.MAX_SAFE_INTEGER) + 1n),
      },
    ],
    tensors: [],
  });
  let nested = Buffer.from([1]);
  for (let frame = 0; frame < 33; frame += 1)
    nested = Buffer.concat([
      base.u32(frame === 0 ? 7 : 9),
      base.u64(1n),
      nested,
    ]);
  const deep = ggufFixture({
    metadata: [{ key: "custom.nested", type: 9, value: nested }],
    tensors: [],
  });
  const invalid = await providerAt(oversized.bytes);
  expect(
    await invalid.provider.inspect({ path: invalid.path, hash: "header" }),
  ).toMatchObject({ ok: false, error: MALFORMED_TARGET });
  for (const [label, bytes, allowance] of [
    ["nesting", deep.bytes, { maximum_array_frames: MODEL_METADATA_NESTING }],
  ] as const) {
    const result = await inspectFixtureHeader(bytes);
    if (result.ok) throw new Error(`${label} capacity was accepted`);
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      retryable: false,
    });
    expect(
      "reportedLimits" in result.error ? result.error.reportedLimits : null,
    ).toEqual(allowance);
  }
});

it.each([
  [MODEL_METADATA_NESTING, "empty", true],
  [MODEL_METADATA_NESTING, "scalar", true],
  [MODEL_METADATA_NESTING + 1, "empty", false],
  [MODEL_METADATA_NESTING + 1, "scalar", false],
  [MODEL_METADATA_NESTING + 2, "empty", false],
] as const)(
  "bounds GGUF metadata at %i array frames with a %s innermost array",
  async (frames, innermost, admitted) => {
    const base = ggufFixture({ tensors: [] });
    let nested =
      innermost === "scalar"
        ? Buffer.concat([base.u32(7), base.u64(1n), Buffer.from([1])])
        : Buffer.concat([base.u32(7), base.u64(0n)]);
    for (let frame = 1; frame < frames; frame += 1)
      nested = Buffer.concat([base.u32(9), base.u64(1n), nested]);
    const result = await inspectFixtureHeader(
      ggufFixture({
        metadata: [{ key: "custom.nested", type: 9, value: nested }],
        tensors: [],
      }).bytes,
    );
    if (admitted) {
      if (!result.ok) throw result.error;
      expect(
        result.value.metadata.find((row) => row.key === "custom.nested"),
      ).toMatchObject({ type: "ARRAY", element_count: 1 });
      return;
    }
    if (result.ok) throw new Error(`${String(frames)} frames were admitted`);
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      retryable: false,
      reportedLimits: { maximum_array_frames: MODEL_METADATA_NESTING },
    });
  },
);

it("preserves safetensors scalar, empty and packed tensor declarations and raw string metadata", async () => {
  const fixture = safetensorsFixture();
  const { provider, path } = await providerAt(fixture.bytes);
  const result = await provider.inspect({ path, hash: "header" });
  if (!result.ok) throw result.error;
  expect(result.value.artifact.header_sha256).toBe(hash(fixture.header));
  expect(
    result.value.tensors.map((row) => [row.name, row.shape, row.byte_length]),
  ).toEqual([
    ["empty", ["0", "7"], 0],
    ["weight", ["2", "2"], 16],
  ]);
  expect(result.value.metadata.map((row) => [row.key, row.value])).toEqual([
    ["format", "pt"],
    ["license", "Apache-2.0"],
  ]);
  const packed = safetensorsFixture(
    JSON.stringify({
      scalar: { dtype: "F4", shape: [2], data_offsets: [0, 1] },
      empty: { dtype: "F32", shape: [0], data_offsets: [0, 0] },
    }).replace(
      '"shape":[0]',
      '"shape":[18446744073709551615,0,9007199254740992]',
    ),
    Buffer.alloc(1),
  );
  await writeFile(path, packed.bytes);
  const checked = await provider.inspect({ path, hash: "full" });
  if (!checked.ok) throw checked.error;
  expect(checked.value).toMatchObject({
    tensors: expect.arrayContaining([
      expect.objectContaining({
        name: "empty",
        shape: ["18446744073709551615", "0", "9007199254740992"],
        parameter_count: "0",
        storage_validation: "consistent",
      }),
    ]),
    totals: { parameter_count: "2", tensor_bytes: 1 },
  });
});

it("returns unknown lengths for unknown GGUF types without inventing storage size", async () => {
  const fixture = ggufFixture({
    tensors: [{ name: "future", type: 999, shape: [1n], offset: 0n, bytes: 1 }],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.tensors[0]).toMatchObject({
    type_id: 999,
    type: "UNKNOWN_999",
    byte_length: null,
    byte_length_state: "unknown",
  });
  expect(report.coverage.tensor_ranges).toBe("partial");
  expect(report.totals.tensor_bytes).toBeNull();
});

it("reads GGUF tensor names longer than the specified 64 bytes", async () => {
  const longName =
    "model.diffusion_model.output_blocks.11.1.transformer_blocks.0.attn2.to_out.0.weight";
  const namesOf = async (name: string) => {
    const report = await readFixtureHeader(
      ggufFixture({
        tensors: [{ name, type: 0, shape: [2n], offset: 0n, bytes: 8 }],
      }).bytes,
    );
    return {
      name: report.tensors[0]?.name,
      ranges: report.coverage.tensor_ranges,
      noted: report.limitations.filter((line) =>
        line.includes("longer than the 64 bytes"),
      ).length,
    };
  };
  expect(await namesOf(longName)).toEqual({
    name: longName,
    ranges: "complete",
    noted: 1,
  });
  expect(await namesOf("n".repeat(65))).toMatchObject({ noted: 1 });
  expect(await namesOf("n".repeat(64))).toMatchObject({ noted: 0 });
  expect(await namesOf("é".repeat(33))).toMatchObject({ noted: 1 });
});

it("keeps a GGUF with no unindexed tail at complete tensor ranges", async () => {
  const report = await readFixtureHeader(ggufFixture().bytes);
  expect(report.coverage.tensor_ranges).toBe("complete");
  expect(
    report.limitations.some((line) =>
      line.includes("unindexed byte(s) after the last declared GGUF extent"),
    ),
  ).toBe(false);
});

it("keeps the writer's alignment padding after the last GGUF tensor at complete tensor ranges", async () => {
  const fixture = ggufFixture();
  expect(fixture.dataOffset % 32).toBe(0);
  const report = await readFixtureHeader(
    Buffer.concat([fixture.bytes, Buffer.alloc(14)]),
  );
  expect(report.coverage.tensor_ranges).toBe("complete");
  expect(
    report.limitations.some((line) => line.includes("unindexed byte(s)")),
  ).toBe(false);
});

it("discloses a GGUF tail one byte past the alignment padding", async () => {
  const fixture = ggufFixture();
  const report = await readFixtureHeader(
    Buffer.concat([fixture.bytes, Buffer.alloc(15)]),
  );
  expect(report.limitations).toContainEqual(
    `15 unindexed byte(s) after the last declared GGUF extent, starting at offset ${String(fixture.dataOffset + 50)}, were not decoded.`,
  );
  expect(report.coverage.tensor_ranges).toBe("partial");
});

it("discloses unindexed bytes after the last declared GGUF extent as partial tensor ranges", async () => {
  const fixture = ggufFixture();
  const extentEnd = fixture.dataOffset + 50;
  const report = await readFixtureHeader(
    Buffer.concat([fixture.bytes, Buffer.alloc(4096, 0x5a)]),
  );
  expect(report.limitations).toContainEqual(
    `4096 unindexed byte(s) after the last declared GGUF extent, starting at offset ${String(extentEnd)}, were not decoded.`,
  );
  expect(report.coverage.tensor_ranges).toBe("partial");
  expect(report.coverage.storage_sizes).toBe("complete");
  expect(report.tensors.map(({ name }) => name)).toEqual(["weight", "quant"]);
  expect(report.totals.tensor_bytes).toBe(34);
});

it("discloses unindexed bytes between declared GGUF extents as partial tensor ranges", async () => {
  const fixture = ggufFixture({
    tensors: [
      { name: "weight", type: 0, shape: [2n, 2n], offset: 0n, bytes: 16 },
      { name: "quant", type: 2, shape: [32n], offset: 4096n, bytes: 18 },
    ],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.limitations).toContainEqual(
    `4080 unindexed byte(s) between declared GGUF extents, starting at offset ${String(fixture.dataOffset + 16)}, were not decoded.`,
  );
  expect(report.coverage.tensor_ranges).toBe("partial");
  expect(report.coverage.storage_sizes).toBe("complete");
});

it("discloses unindexed bytes before the first declared GGUF extent as partial tensor ranges", async () => {
  const fixture = ggufFixture({
    tensors: [
      { name: "weight", type: 0, shape: [2n, 2n], offset: 4096n, bytes: 16 },
    ],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.limitations).toContainEqual(
    `4096 unindexed byte(s) before the first declared GGUF extent, starting at offset ${String(fixture.dataOffset)}, were not decoded.`,
  );
  expect(report.coverage.tensor_ranges).toBe("partial");
  expect(report.coverage.storage_sizes).toBe("complete");
});

it("keeps exact alignment padding between GGUF tensors at complete tensor ranges", async () => {
  const report = await readFixtureHeader(ggufFixture({ alignment: 64 }).bytes);
  expect(report.coverage.tensor_ranges).toBe("complete");
  expect(
    report.limitations.some((line) => line.includes("unindexed byte(s)")),
  ).toBe(false);
});

it("keeps zero GGUF alignment padding at complete tensor ranges after a full read", async () => {
  const fixture = ggufFixture();
  expect(fixture.dataOffset).toBeGreaterThan(fixture.header.length);
  const report = await readFixtureFully(
    Buffer.concat([fixture.bytes, Buffer.alloc(14)]),
  );
  expect(report.coverage.tensor_ranges).toBe("complete");
  expect(paddingLimitations(report)).toEqual([]);
});

it.each([
  { where: "before the tensor data", first: "directory", at: 0 },
  { where: "right after a tensor", first: "data", at: 16 },
  { where: "right before the next tensor", first: "data", at: 31 },
  { where: "right after the last tensor", first: "data", at: 50 },
  { where: "at the end of the file", first: "data", at: 63 },
])(
  "discloses a nonzero GGUF padding byte $where after a full read",
  async ({ first, at }) => {
    const fixture = ggufFixture();
    const bytes = Buffer.concat([fixture.bytes, Buffer.alloc(14)]);
    const offset =
      (first === "directory" ? fixture.header.length : fixture.dataOffset) + at;
    expect(bytes[offset]).toBe(0);
    bytes[offset] = 1;
    const report = await readFixtureFully(bytes);
    expect(paddingLimitations(report)).toEqual([nonzeroPadding(1, offset)]);
    expect(report.coverage.tensor_ranges).toBe("partial");
    expect(report.coverage.storage_sizes).toBe("complete");
  },
);

it("counts nonzero GGUF padding across regions and names the first", async () => {
  const fixture = ggufFixture();
  const bytes = Buffer.concat([fixture.bytes, Buffer.alloc(14)]);
  bytes.write("hidden", fixture.dataOffset + 20);
  bytes.write("tail", fixture.dataOffset + 55);
  const report = await readFixtureFully(bytes);
  expect(paddingLimitations(report)).toEqual([
    nonzeroPadding(10, fixture.dataOffset + 20),
  ]);
});

it("counts nonzero GGUF padding split between two full-read chunks", async () => {
  const chunk = 1024 * 1024;
  const alignment = 4096;
  const length = chunk - alignment + 16;
  const fixture = ggufFixture({
    alignment,
    tensors: [
      {
        name: "large",
        type: 0,
        shape: [BigInt(length / 4)],
        offset: 0n,
        bytes: length,
      },
      {
        name: "next",
        type: 0,
        shape: [4n],
        offset: BigInt(chunk),
        bytes: 16,
      },
    ],
  });
  const boundary = fixture.header.length + chunk;
  expect(boundary).toBeGreaterThan(fixture.dataOffset + length);
  expect(boundary).toBeLessThan(fixture.dataOffset + chunk);
  fixture.bytes.fill(1, boundary - 1, boundary + 2);
  const report = await readFixtureFully(fixture.bytes);
  expect(paddingLimitations(report)).toEqual([nonzeroPadding(3, boundary - 1)]);
});

it("leaves GGUF alignment padding unread when only the header is hashed", async () => {
  const fixture = ggufFixture();
  fixture.bytes[fixture.dataOffset + 16] = 1;
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.artifact.bytes_read).toBe(fixture.header.length);
  expect(paddingLimitations(report)).toEqual([]);
});

it("checks GGUF padding before an unknown-length tensor but not after it", async () => {
  const fixture = ggufFixture({
    tensors: [
      { name: "weight", type: 0, shape: [2n, 2n], offset: 0n, bytes: 16 },
      { name: "future", type: 999, shape: [1n], offset: 32n, bytes: 4 },
      { name: "last", type: 0, shape: [4n], offset: 64n, bytes: 16 },
    ],
  });
  const bytes = Buffer.concat([fixture.bytes, Buffer.alloc(16)]);
  bytes[fixture.dataOffset + 17] = 1;
  bytes[fixture.dataOffset + 81] = 1;
  const report = await readFixtureFully(bytes);
  expect(paddingLimitations(report)).toEqual([
    nonzeroPadding(1, fixture.dataOffset + 17),
  ]);
  expect(report.coverage.tensor_ranges).toBe("partial");
});

it("discloses a proven GGUF gap before an unknown-length tensor without naming later bytes", async () => {
  const fixture = ggufFixture({
    tensors: [
      { name: "weight", type: 0, shape: [2n, 2n], offset: 0n, bytes: 16 },
      { name: "future", type: 999, shape: [1n], offset: 4096n, bytes: 4096 },
    ],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.limitations).toContainEqual(
    `4080 unindexed byte(s) between declared GGUF extents, starting at offset ${String(fixture.dataOffset + 16)}, were not decoded.`,
  );
  expect(
    report.limitations.some((line) =>
      line.includes("after the last declared GGUF extent"),
    ),
  ).toBe(false);
  expect(report.coverage.tensor_ranges).toBe("partial");
});

it.each([
  { version: 2, bigEndian: false, blockBytes: 36 },
  { version: 2, bigEndian: false, blockBytes: 40 },
  { version: 3, bigEndian: false, blockBytes: 36 },
  { version: 3, bigEndian: false, blockBytes: 40 },
  { version: 3, bigEndian: true, blockBytes: 36 },
  { version: 3, bigEndian: true, blockBytes: 40 },
])(
  "preserves unresolved Q8_1 storage for GGUF v$version, endian=$bigEndian, block bytes=$blockBytes",
  async ({ version, bigEndian, blockBytes }) => {
    const base = ggufFixture({ bigEndian });
    const fixture = ggufFixture({
      version,
      bigEndian,
      metadata: [
        { key: "general.quantization_version", type: 4, value: base.u32(2) },
      ],
      tensors: [
        { name: "control", type: 0, shape: [4n], offset: 0n, bytes: 16 },
        {
          name: "weight",
          type: 9,
          shape: [320n],
          offset: 32n,
          bytes: 10 * blockBytes,
        },
      ],
    });
    const report = await readFixtureHeader(
      Buffer.concat([fixture.bytes, Buffer.alloc(16)]),
    );
    expect(report.tensors).toMatchObject([
      { name: "control", byte_length: 16, storage_validation: "consistent" },
      {
        name: "weight",
        type: "Q8_1",
        type_id: 9,
        shape: ["320"],
        data_offset: 32,
        file_offset: fixture.dataOffset + 32,
        parameter_count: "320",
        byte_length: null,
        byte_length_state: "unknown",
        storage_validation: "unknown",
      },
    ]);
    expect(report.totals).toMatchObject({
      parameter_count: "324",
      tensor_bytes: null,
      by_type: [
        { type: "F32", bytes: 16, parameter_count: "4" },
        { type: "Q8_1", bytes: null, parameter_count: "320" },
      ],
    });
    expect(report.coverage).toMatchObject({
      header: "complete",
      tensor_ranges: "partial",
      storage_sizes: "partial",
    });
    expect(report.limitations).toContainEqual(
      expect.stringContaining("Q8_1 has released 40-byte and 36-byte layouts"),
    );
    expect(report.limitations.join(" ")).not.toContain(
      "Unknown tensor type Q8_1",
    );
    expect(report.artifact.bytes_read).toBe(fixture.header.length);
  },
);

it("derives empty Q8_1 storage without choosing a historical block layout", async () => {
  const fixture = ggufFixture({
    metadata: [],
    tensors: [
      { name: "empty", type: 9, shape: [32n, 0n], offset: 0n, bytes: 0 },
    ],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.tensors[0]).toMatchObject({
    type: "Q8_1",
    parameter_count: "0",
    byte_length: 0,
    byte_length_state: "derived",
    storage_validation: "consistent",
  });
  expect(report.totals.tensor_bytes).toBe(0);
  expect(report.coverage).toMatchObject({
    tensor_ranges: "complete",
    storage_sizes: "complete",
  });
});

it.each(ggufKLayouts)(
  "preserves $name identity while leaving released K64/K256 storage unresolved",
  async ({ id, name, bytes64, bytes256 }) => {
    expect(Math.ceil((4 * bytes64) / 32)).toBe(Math.ceil(bytes256 / 32));
    for (const [elements, bytes] of [
      [64, bytes64],
      [256, 4 * bytes64],
      [256, bytes256],
    ] as const) {
      const base = ggufFixture();
      const fixture = ggufFixture({
        metadata: [
          { key: "general.quantization_version", type: 4, value: base.u32(2) },
          { key: "general.file_type", type: 4, value: base.u32(15) },
        ],
        tensors: [
          {
            name: "weight",
            type: id,
            shape: [BigInt(elements)],
            offset: 0n,
            bytes,
          },
        ],
      });
      const report = await readFixtureHeader(
        Buffer.concat([
          fixture.bytes,
          Buffer.alloc(Math.ceil(bytes / 32) * 32 - bytes),
        ]),
      );
      expect(report.tensors[0]).toMatchObject({
        type: name,
        type_id: id,
        shape: [String(elements)],
        parameter_count: String(elements),
        byte_length: null,
        storage_validation: "unknown",
      });
      expect(report.coverage).toMatchObject({
        tensor_ranges: "partial",
        storage_sizes: "partial",
      });
      expect(report.totals.tensor_bytes).toBeNull();
      expect(report.limitations).toContainEqual(
        expect.stringContaining("common 64-element row constraint"),
      );
    }
    const { provider, path } = await providerAt(
      ggufFixture({
        tensors: [
          {
            name: "invalid",
            type: id,
            shape: [32n],
            offset: 0n,
            bytes: bytes64,
          },
        ],
      }).bytes,
    );
    const rejected = await provider.inspect({ path, hash: "header" });
    if (rejected.ok) throw new Error("Incomplete common K row admitted");
    expect(rejected.error).toMatchObject({
      ...MALFORMED_TARGET,
      failure: { detail: expect.stringContaining("multiple of 64 elements") },
    });
  },
);

it.each(ggufShiftedTypeLayouts)(
  "retains ambiguous numeric type $id for released integer and $modernName bodies",
  async ({ id, integerBytes, modernName, modernBytes256 }) => {
    for (const [elements, bytes] of [
      [3, 3 * integerBytes],
      [256, 256 * integerBytes],
      [256, modernBytes256],
      [0, 0],
    ] as const) {
      const fixture = ggufFixture({
        tensors: [
          {
            name: "weight",
            type: id,
            shape: [BigInt(elements)],
            offset: 0n,
            bytes,
          },
        ],
      });
      const report = await readFixtureHeader(fixture.bytes);
      expect(report.tensors[0]).toMatchObject({
        type: `AMBIGUOUS_${String(id)}`,
        type_id: id,
        shape: [String(elements)],
        parameter_count: String(elements),
        byte_length: elements === 0 ? 0 : null,
        storage_validation: elements === 0 ? "consistent" : "unknown",
      });
      expect(report.limitations).toContainEqual(
        expect.stringContaining(`type ID ${String(id)} has released`),
      );
      expect(report.limitations.join(" ")).toContain(modernName);
      expect(report.totals.tensor_bytes).toBe(elements === 0 ? 0 : null);
    }
  },
);

it("retains established storage for stable GGUF types and zero-byte K declarations", async () => {
  const fixture = ggufFixture({
    tensors: [
      { name: "integer", type: 26, shape: [3n], offset: 0n, bytes: 12 },
      { name: "empty-k", type: 10, shape: [64n, 0n], offset: 32n, bytes: 0 },
      { name: "quant", type: 2, shape: [32n], offset: 32n, bytes: 18 },
      { name: "fp8", type: 43, shape: [3n], offset: 64n, bytes: 3 },
      { name: "arm-4x4", type: 31, shape: [32n, 4n], offset: 96n, bytes: 72 },
      { name: "arm-4x8", type: 32, shape: [32n], offset: 192n, bytes: 18 },
      { name: "arm-8x8", type: 33, shape: [32n], offset: 224n, bytes: 18 },
    ],
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.tensors).toMatchObject([
    { type: "I32", byte_length: 12, storage_validation: "consistent" },
    { type: "Q2_K", byte_length: 0, storage_validation: "consistent" },
    { type: "Q4_0", byte_length: 18, storage_validation: "consistent" },
    { type: "F8_E4M3", byte_length: 3, storage_validation: "consistent" },
    { type: "Q4_0_4_4", byte_length: 72, storage_validation: "consistent" },
    { type: "Q4_0_4_8", byte_length: 18, storage_validation: "consistent" },
    { type: "Q4_0_8_8", byte_length: 18, storage_validation: "consistent" },
  ]);
  expect(report.totals.tensor_bytes).toBe(141);
  expect(report.coverage).toMatchObject({
    tensor_ranges: "complete",
    storage_sizes: "complete",
  });
});

it("keeps unknown safetensors storage validation separate from observed valid byte ranges", async () => {
  const fixture = safetensorsFixture(
    '{"future":{"dtype":"FUTURE4","shape":[2],"data_offsets":[0,4]}}',
    Buffer.alloc(4),
  );
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.tensors[0]).toMatchObject({
    byte_length: 4,
    byte_length_state: "declared",
    storage_validation: "unknown",
  });
  expect(report.coverage).toMatchObject({
    tensor_ranges: "complete",
    storage_sizes: "partial",
  });
});

it.each([false, true])(
  "decodes every fixed-width GGUF scalar type, big-endian=%s",
  async (bigEndian) => {
    const scalar = (width: number, write: (b: Buffer) => void) => {
      const b = Buffer.alloc(width);
      write(b);
      return b;
    };
    const order = bigEndian ? "BE" : "LE";
    const rows = [
      [0, "UINT8", scalar(1, (b) => b.writeUInt8(0xfe)), 0xfe],
      [1, "INT8", scalar(1, (b) => b.writeInt8(-2)), -2],
      [2, "UINT16", scalar(2, (b) => b[`writeUInt16${order}`](0xfffe)), 0xfffe],
      [3, "INT16", scalar(2, (b) => b[`writeInt16${order}`](-300)), -300],
      [
        4,
        "UINT32",
        scalar(4, (b) => b[`writeUInt32${order}`](0xfffffffe)),
        0xfffffffe,
      ],
      [5, "INT32", scalar(4, (b) => b[`writeInt32${order}`](-70000)), -70000],
      [6, "FLOAT32", scalar(4, (b) => b[`writeFloat${order}`](-1.5)), -1.5],
      [7, "BOOL", scalar(1, (b) => b.writeUInt8(1)), true],
      [
        10,
        "UINT64",
        scalar(8, (b) => b[`writeBigUInt64${order}`](2n ** 63n)),
        "9223372036854775808",
      ],
      [
        11,
        "INT64",
        scalar(8, (b) => b[`writeBigInt64${order}`](-(2n ** 62n))),
        "-4611686018427387904",
      ],
      [
        12,
        "FLOAT64",
        scalar(8, (b) => b[`writeDouble${order}`](-0.125)),
        -0.125,
      ],
    ] as const;
    const fixture = ggufFixture({
      bigEndian,
      metadata: rows.map(([type, name, value]) => ({
        key: `custom.${name.toLowerCase()}`,
        type,
        value,
      })),
    });
    const report = await readFixtureHeader(fixture.bytes);
    expect(report.metadata.map((row) => [row.type, row.value])).toEqual(
      rows.map(([, name, , expected]) => [name, expected]),
    );
  },
);

it("preserves nonfinite floating metadata and negative zero without JSON coercion", async () => {
  const values = [NaN, Infinity, -Infinity, -0];
  const fixture = ggufFixture({
    metadata: values.map((value, index) => {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(value);
      return { key: `custom.float_${String(index)}`, type: 12, value: b };
    }),
  });
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.metadata.map((row) => [row.type, row.value])).toEqual(
    ["NaN", "+Infinity", "-Infinity", "-0"].map((value) => ["FLOAT64", value]),
  );
});

it("validates booleans beyond an array preview without allocating the full value list", async () => {
  const base = ggufFixture();
  const values = Buffer.alloc(10000);
  values[9999] = 2;
  const fixture = ggufFixture({
    metadata: [
      {
        key: "custom.flags",
        type: 9,
        value: Buffer.concat([base.u32(7), base.u64(10000n), values]),
      },
    ],
  });
  const result = await inspectFixtureHeader(fixture.bytes);
  if (result.ok) throw new Error("Invalid omitted boolean was accepted");
  expect(result.error).toMatchObject({
    ...MALFORMED_TARGET,
  });
});

it.each([false, true])(
  "validates omitted UTF-8 strings across chunk boundaries, big endian=%s",
  async (bigEndian) => {
    const base = ggufFixture({ bigEndian });
    const preview = Array.from({ length: 8 }, (_, n) => `\uFEFFtoken-${n} 🦙`);
    const strings = [
      ...preview,
      "",
      "a".repeat(65533) + "€",
      "a".repeat(65535) + "🦙",
      "\0tail",
    ];
    const fixture = ggufFixture({
      bigEndian,
      metadata: [
        {
          key: "custom.strings",
          type: 9,
          value: Buffer.concat([
            base.u32(8),
            base.u64(BigInt(strings.length)),
            ...strings.map(base.text),
          ]),
        },
      ],
    });
    const report = await readFixtureHeader(fixture.bytes);
    expect(report.metadata[0]).toMatchObject({
      value: preview,
      element_count: strings.length,
      preview_complete: false,
    });
    expect(report.coverage.array_values).toBe("partial");
    expect(report.artifact).toMatchObject({
      bytes_read: fixture.header.length,
      header_sha256: hash(fixture.header),
    });
    expect(report.tensors).toHaveLength(2);
  },
);

it.each([
  ["short", Buffer.from([0xc0, 0x80])],
  [
    "chunk-sized",
    Buffer.concat([Buffer.alloc(65535, 0x61), Buffer.from([0xe2])]),
  ],
  [
    "cross-chunk",
    Buffer.concat([
      Buffer.alloc(65535, 0x61),
      Buffer.from([0xf0, 0x9f, 0x61, 0x80]),
    ]),
  ],
] as const)(
  "rejects malformed omitted %s UTF-8 strings",
  async (_, invalid) => {
    const base = ggufFixture();
    const fixture = ggufFixture({
      metadata: [
        {
          key: "custom.strings",
          type: 9,
          value: Buffer.concat([
            base.u32(8),
            base.u64(9n),
            ...Array.from({ length: 8 }, () => base.text("valid")),
            base.u64(BigInt(invalid.length)),
            invalid,
          ]),
        },
      ],
    });
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Invalid omitted UTF-8 string was accepted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
      failure: {
        detail: expect.stringContaining("GGUF string is not valid UTF-8"),
      },
    });
  },
);

it.each([
  [
    "header-bytes",
    { maximum_header_bytes: MODEL_HEADER_BYTES },
    `header allowance is ${MODEL_HEADER_BYTES.toLocaleString("en-US")} bytes`,
    "parser",
    "bytes",
  ],
  [
    "report-bytes",
    { maximum_report_bytes: MODEL_REPORT_BYTES },
    `report allowance is ${String(MODEL_REPORT_BYTES)} bytes`,
    "bytes",
    "bytes",
  ],
  [
    "representation-bytes",
    { maximum_representation_bytes: MODEL_REPORT_BYTES },
    `representation allowance is ${String(MODEL_REPORT_BYTES)} bytes`,
    "bytes",
    "bytes",
  ],
  [
    "exact-offset",
    { maximum_exact_offset: Number.MAX_SAFE_INTEGER },
    `offset precision stops at ${String(Number.MAX_SAFE_INTEGER)}`,
    "parser",
    undefined,
  ],
  [
    "metadata-nesting",
    { maximum_array_frames: MODEL_METADATA_NESTING },
    `GGUF metadata nesting is limited to ${String(MODEL_METADATA_NESTING)} array frames`,
    "parser",
    "array frames",
  ],
  [
    "json-nesting",
    { maximum_json_depth: MODEL_JSON_NESTING },
    `Safetensors JSON nesting is limited to ${String(MODEL_JSON_NESTING)} levels`,
    "parser",
    "levels",
  ],
] as const)(
  "projects legacy fields and a typed fixed allowance for %s",
  (limit, reportedLimits, remediation, kind, unit) => {
    const cause = modelCapacityFailure(limit, "Model allowance exhausted");
    const error = modelCapacityConstraint("inspect_model_artifact", cause);
    if (error === undefined)
      throw new Error(`No capacity constraint projected for ${limit}`);
    expect(error).toMatchObject({
      reason: "Model allowance exhausted",
      retryable: false,
      fixedAllowance: {
        name: expect.stringContaining(remediation),
        kind,
        limit: Object.values(reportedLimits)[0],
      },
      cause,
    });
    expect(error.fixedAllowance?.unit).toBe(unit);
    expect(error.remediationAction).toBeUndefined();
    expect(error.reportedLimits).toEqual(reportedLimits);
    const narrowing =
      kind === "bytes"
        ? "Use any partial Evidence returned with this refusal only for the facts decoded before the limit, and select a smaller complete model artifact when a complete report is needed."
        : undefined;
    expect(error.fixedAllowance?.narrowing).toBe(narrowing);
    const projected = projectAnalysisError(error);
    expect(projected.remediation.action).not.toContain(
      "does not leave a completed report or Evidence record",
    );
    if (narrowing !== undefined)
      expect(projected.remediation.action).toContain(narrowing);
    expect(projected.details?.refusal).toEqual({
      kind: "fixed_ceiling",
      operation: "inspect_model_artifact",
      allowance: expect.stringContaining(remediation),
      allowance_kind: kind,
      limit: Object.values(reportedLimits)[0],
      ...(unit === undefined ? {} : { unit }),
      ...(narrowing === undefined ? {} : { narrowing }),
    });
  },
);

it("refuses an oversized declared header before reading or expanding it", async () => {
  const bytes = Buffer.alloc(9);
  bytes.writeBigUInt64LE(BigInt(MODEL_HEADER_BYTES + 1));
  bytes[8] = 0x7b;
  const { path, provider } = await providerAt(bytes);
  const file = await open(path, "r+");
  try {
    await file.truncate(MODEL_HEADER_BYTES + 9);
  } finally {
    await file.close();
  }
  const result = await provider.inspect({ path, hash: "header" });
  if (result.ok) throw new Error("Oversized header was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    retryable: false,
    reportedLimits: { maximum_header_bytes: MODEL_HEADER_BYTES },
    cause: { failure: { kind: "limit", format: "model" } },
  });
  expect(
    "reportedLimits" in result.error ? result.error.reportedLimits : {},
  ).not.toHaveProperty("maximum_report_bytes");
});

const malformed = [
  [
    "invalid UTF8",
    () => {
      const f = ggufFixture({
        metadata: [
          {
            key: "x",
            type: 8,
            value: Buffer.concat([
              Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
              Buffer.from([0xff]),
            ]),
          },
        ],
      });
      return f.bytes;
    },
  ],
  [
    "duplicate GGUF metadata",
    () =>
      ggufFixture({
        metadata: [
          { key: "x", type: 7, value: Buffer.from([0]) },
          { key: "x", type: 7, value: Buffer.from([1]) },
        ],
      }).bytes,
  ],
  [
    "invalid boolean",
    () =>
      ggufFixture({
        metadata: [{ key: "x", type: 7, value: Buffer.from([2]) }],
      }).bytes,
  ],
  [
    "misaligned GGUF tensor",
    () =>
      ggufFixture({
        tensors: [{ name: "x", type: 0, shape: [1n], offset: 1n, bytes: 4 }],
      }).bytes,
  ],
  [
    "invalid quantization row",
    () =>
      ggufFixture({
        tensors: [
          { name: "x", type: 2, shape: [16n, 2n], offset: 0n, bytes: 18 },
        ],
      }).bytes,
  ],
  [
    "overlapping GGUF tensors",
    () =>
      ggufFixture({
        tensors: [
          { name: "a", type: 0, shape: [1n], offset: 0n, bytes: 4 },
          { name: "b", type: 0, shape: [1n], offset: 0n, bytes: 4 },
        ],
      }).bytes,
  ],
  [
    "duplicate JSON keys",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","dtype":"F16","shape":[2],"data_offsets":[0,4]}}',
        Buffer.alloc(4),
      ).bytes,
  ],
  [
    "safetensors dimension exceeding uint64",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[0,18446744073709551616],"data_offsets":[0,0]}}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "overlong safetensors integer",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[0,100000000000000000000],"data_offsets":[0,0]}}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "safetensors shape product overflowing before a zero extent",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[18446744073709551615,18446744073709551615,0],"data_offsets":[0,0]}}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "safetensors shape mismatch",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[3],"data_offsets":[0,16]}}',
      ).bytes,
  ],
  [
    "safetensors gap",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[3],"data_offsets":[4,16]}}',
      ).bytes,
  ],
  [
    "safetensors overlap",
    () =>
      safetensorsFixture(
        '{"a":{"dtype":"F32","shape":[4],"data_offsets":[0,16]},"b":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}',
      ).bytes,
  ],
  ["safetensors trailing data", () => safetensorsFixture("{}").bytes],
  [
    "safetensors non-string metadata",
    () => safetensorsFixture('{"__metadata__":{"x":1}}', Buffer.alloc(0)).bytes,
  ],
  [
    "safetensors decimal metadata container",
    () => safetensorsFixture('{"__metadata__":1.25}', Buffer.alloc(0)).bytes,
  ],
  [
    "safetensors negative metadata container",
    () => safetensorsFixture('{"__metadata__":-1}', Buffer.alloc(0)).bytes,
  ],
  [
    "safetensors overflowing metadata container",
    () =>
      safetensorsFixture(
        '{"__metadata__":18446744073709551616}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "safetensors noninteger shape sentinel",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[1.25],"data_offsets":[0,0]}}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "safetensors negative data-offset sentinel",
    () =>
      safetensorsFixture(
        '{"x":{"dtype":"F32","shape":[1],"data_offsets":[-1,4]}}',
        Buffer.alloc(0),
      ).bytes,
  ],
  [
    "safetensors tensor missing a required declaration",
    () =>
      safetensorsFixture('{"x":{"dtype":"F32","shape":[1]}}', Buffer.alloc(0))
        .bytes,
  ],
  [
    "safetensors unpaired surrogate",
    () =>
      safetensorsFixture('{"__metadata__":{"x":"\\ud800"}}', Buffer.alloc(0))
        .bytes,
  ],
] as const;
it.each(malformed)("rejects %s as a malformed target", async (_name, make) => {
  const result = await inspectFixtureHeader(make());
  if (result.ok) throw new Error("Malformed model was accepted");
  expect(result.error).toMatchObject({
    ...MALFORMED_TARGET,
  });
});

it.each([
  ["the header opener only", 9],
  ["a partial JSON header", 20],
  ["one byte short of the full header", 71],
] as const)(
  "reports a safetensors file cut at %s as a truncated header",
  async (_name, cut) => {
    const fixture = safetensorsFixture(
      JSON.stringify({
        weight: { dtype: "F32", shape: [1], data_offsets: [0, 4] },
      }).padEnd(64, " "),
      Buffer.alloc(4),
    );
    const result = await inspectFixtureHeader(fixture.bytes.subarray(0, cut));
    if (result.ok) throw new Error("Truncated safetensors was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_model_artifact",
      failure: {
        kind: "truncated",
        format: "model",
        offset: 0,
        field: "header",
        extent: { availableBytes: cut, requiredBytes: 72 },
      },
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "truncated",
        format: "model",
        offset: 0,
        field: "header",
        available_bytes: cut,
        required_bytes: 72,
      },
    });
  },
);

it.each([1n, 64n, 1000n])(
  "keeps a bare %s-byte header length declaration outside safetensors truncation",
  async (declared) => {
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64LE(declared);
    const result = await inspectFixtureHeader(prefix);
    if (result.ok) throw new Error("Bare header length was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "unrecognized",
        format: "model",
        detail: "File does not contain a GGUF or safetensors header",
      },
    });
  },
);

it("reports safetensors tensor data that ends before its declared extent as truncated", async () => {
  const header = JSON.stringify({
    weight: { dtype: "F32", shape: [2], data_offsets: [0, 8] },
  }).padEnd(64, " ");
  const fixture = safetensorsFixture(header, Buffer.alloc(8));
  const result = await inspectFixtureHeader(fixture.bytes.subarray(0, 74));
  if (result.ok) throw new Error("Truncated safetensors data was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_model_artifact",
    failure: {
      kind: "truncated",
      format: "model",
      offset: 72,
      field: "tensors.weight.data_offsets",
      extent: { availableBytes: 2, requiredBytes: 8 },
    },
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
    retry_class: "never",
    details: {
      operation: "inspect_model_artifact",
      failure_kind: "truncated",
      format: "model",
      offset: 72,
      field: "tensors.weight.data_offsets",
      available_bytes: 2,
      required_bytes: 8,
    },
  });
});

it.each([
  ["truncated", 4, 8, 6],
  ["overlap", 0, 4, 8],
  ["gap", 5, 9, 9],
  ["trailing bytes", 4, 8, 9],
] as const)(
  "keeps safetensors declarations separate from verified ranges on %s",
  async (reason, start, end, size) => {
    const fixture = safetensorsFixture(
      JSON.stringify({
        __metadata__: { format: "pt" },
        "b/weight~": { dtype: "F32", shape: [1], data_offsets: [start, end] },
        a: { dtype: "F16", shape: [2], data_offsets: [0, 4] },
      }),
      Buffer.alloc(size),
    );
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Invalid storage was accepted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
      failure: { kind: reason === "truncated" ? "truncated" : "malformed" },
    });
    if (reason !== "truncated")
      expect(result.error).toMatchObject({
        failure: {
          detail: expect.stringContaining(
            reason === "trailing bytes" ? "unindexed trailing data" : reason,
          ),
        },
      });
    const evidence = parseEvidence(result.error.partialObservation);
    expect(evidence.subject.identity.kind).toBe("unknown");
    expect(evidence.normalized_result).toMatchObject({
      format: "safetensors",
      artifact: {
        file_identity: "unverified",
        header_sha256: null,
        sha256: null,
      },
      declared_tensor_count: 2,
      declared_metadata_count: 1,
      metadata: [{ key: "format", value: "pt" }],
      coverage: { header: "partial", metadata: "complete", tensors: "partial" },
      tensors: [],
      tensor_declarations: [
        { name: "a", storage_validation: "not-established", shape: ["2"] },
        {
          name: "b/weight~",
          json_pointer: "/b~1weight~0",
          data_offset: start,
          byte_length: 4,
          file_offset:
            reason === "truncated" ? null : fixture.dataOffset + start,
          storage_validation: "not-established",
        },
      ],
    });
  },
);

it.each([
  [1, true],
  [180_000, false],
] as const)(
  "preserves safetensors truncation and bounds partial Evidence for %i metadata entries",
  async (count, retained) => {
    const entries = Array.from(
      { length: count },
      (_, index) => `"m${String(index)}":""`,
    );
    const fixture = safetensorsFixture(
      `{"__metadata__":{${entries.join(",")}},"weight":{"dtype":"F32","shape":[2],"data_offsets":[0,8]}}`,
      Buffer.alloc(2),
    );
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Truncated tensor admitted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
      failure: {
        kind: "truncated",
        field: "tensors.weight.data_offsets",
        offset: fixture.dataOffset,
        extent: { availableBytes: 2, requiredBytes: 8 },
      },
    });
    expect(result.error.partialObservation !== undefined).toBe(retained);
    if (retained)
      expect(
        parseEvidence(result.error.partialObservation).normalized_result,
      ).toMatchObject({
        metadata: [{ key: "m0", value: "" }],
        tensor_declarations: [{ name: "weight", file_offset: null }],
      });
  },
);

it.each([1, 2])(
  "preserves the first short range with a second defect (shape %i)",
  async (dimension) => {
    const fixture = safetensorsFixture(
      JSON.stringify({
        a: { dtype: "F32", shape: [dimension], data_offsets: [0, 8] },
        b: { dtype: "F32", shape: [1] },
      }),
      Buffer.alloc(2),
    );
    const result = await inspectFixtureHeader(fixture.bytes);
    if (result.ok) throw new Error("Truncated tensor admitted");
    expect(result.error).toMatchObject({
      failure: {
        kind: "truncated",
        field: "tensors.a.data_offsets",
        extent: { availableBytes: 2, requiredBytes: 8 },
      },
    });
    const partial = modelArtifactPartialSchema.parse(
      parseEvidence(result.error.partialObservation).normalized_result,
    );
    expect(partial.declared_tensor_count).toBe(2);
    expect(partial.tensor_declarations.map((row) => row.name)).toEqual(
      dimension === 1 ? [] : ["a"],
    );
  },
);

it.each([1, 2, 3, 4, 5, 7, 8, 12, 16, 23])(
  "reports a GGUF file cut to %i bytes as a truncated header",
  async (length) => {
    const bytes = ggufFixture().bytes.subarray(0, length);
    const result = await inspectFixtureHeader(bytes);
    if (result.ok) throw new Error("Truncated GGUF was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "truncated",
        format: "model",
        detail: `GGUF header needs 24 bytes; the file holds ${String(length)}`,
        offset: 0,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 24 },
      },
    });
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "truncated",
        format: "model",
        offset: 0,
        field: "header",
        available_bytes: length,
        required_bytes: 24,
      },
    });
  },
);

it("keeps a longer file that only starts like the GGUF magic unrecognized", async () => {
  const result = await inspectFixtureHeader(
    Buffer.concat([Buffer.from("GGUx", "latin1"), Buffer.alloc(8)]),
  );
  if (result.ok) throw new Error("Non-GGUF prefix admitted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    failure: {
      kind: "unrecognized",
      format: "model",
      detail: "File does not contain a GGUF or safetensors header",
    },
  });
});

it.each([
  ["an empty file", ""],
  ["seven bytes of text", "6e6f7465732e74"],
] as const)(
  "reports %s without safetensors header evidence as unrecognized",
  async (_name, hex) => {
    const result = await inspectFixtureHeader(Buffer.from(hex, "hex"));
    if (result.ok) throw new Error("Short non-model file was admitted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "unrecognized",
        format: "model",
        detail: "File does not contain a GGUF or safetensors header",
      },
    });
  },
);

const lfsId = `sha256:${"a".repeat(64)}`;
const lfsPointer = (version: string) =>
  `version ${version}\noid ${lfsId}\nsize 9007199254740993\n`;

it.each([
  "https://git-lfs.github.com/spec/v1",
  "https://hawser.github.com/spec/v1",
  "http://git-media.io/v/2",
])(
  "identifies an unmaterialized Git LFS pointer for %s without relying on a file extension",
  async (version) => {
    const result = await inspectFixtureHeader(Buffer.from(lfsPointer(version)));
    expect(result).toMatchObject({
      ok: false,
      error: {
        ...MALFORMED_TARGET,
        failure: {
          kind: "unsupported",
          format: "model",
          detail: `Git LFS pointer for ${lfsId} (9007199254740993 bytes). Materialize the model file and retry.`,
        },
      },
    });
  },
);

const currentPointer = lfsPointer("https://git-lfs.github.com/spec/v1");

it.each([
  ["unknown version", lfsPointer("https://example.test/spec/v1")],
  ["incomplete object id", currentPointer.replace(lfsId, "sha256:abc")],
  ["extra payload", currentPointer + "other data"],
  [
    "oversize",
    currentPointer.replace("oid ", `ext-0-${"x".repeat(1024)} ${lfsId}\noid `),
  ],
] as const)(
  "leaves a Git LFS lookalike with %s unrecognized",
  async (_name, text) => {
    const result = await inspectFixtureHeader(Buffer.from(text));
    expect(result).toMatchObject({
      ok: false,
      error: {
        ...MALFORMED_TARGET,
        failure: { kind: "unrecognized", format: "model" },
      },
    });
  },
);

it("keeps a short GGUF version field unsupported before header truncation", async () => {
  const result = await inspectFixtureHeader(
    Buffer.from("47475546ffffffff", "hex"),
  );
  if (result.ok) throw new Error("Unknown version admitted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    failure: { kind: "unsupported", format: "model" },
  });
});

it.each([
  [1n, 24],
  [65_537n, 1_572_888],
] as const)(
  "reports a GGUF directory declaring %s tensor(s) beyond the file as truncated before report capacity",
  async (tensorCount, requiredBytes) => {
    const header = Buffer.alloc(24);
    header.write("GGUF");
    header.writeUInt32LE(3, 4);
    header.writeBigUInt64LE(tensorCount, 8);
    const result = await inspectFixtureHeader(header);
    if (result.ok) throw new Error("Truncated GGUF directory was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_model_artifact",
      failure: {
        kind: "truncated",
        format: "model",
        offset: 24,
        field: "directory",
        extent: { availableBytes: 0, requiredBytes },
      },
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "truncated",
        format: "model",
        offset: 24,
        field: "directory",
        available_bytes: 0,
        required_bytes: requiredBytes,
      },
    });
  },
);

it("reports a GGUF metadata string whose declared bytes exceed the file as truncated", async () => {
  const base = ggufFixture({ tensors: [] });
  const bytes = ggufFixture({
    tensors: [],
    metadata: [{ key: "custom.value", type: 8, value: base.u64(6_000_000n) }],
  }).bytes;
  const result = await inspectFixtureHeader(bytes);
  if (result.ok) throw new Error("Truncated GGUF string was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_model_artifact",
    failure: {
      kind: "truncated",
      format: "model",
      offset: 56,
      field: "directory",
      extent: { availableBytes: 8, requiredBytes: 6_000_000 },
    },
  });
});

it("reports a GGUF file cut inside a tensor descriptor as truncated", async () => {
  const fixture = ggufFixture({
    metadata: [],
    tensors: [{ name: "weight", type: 0, shape: [4n], offset: 0n, bytes: 16 }],
  });
  const result = await inspectFixtureHeader(fixture.header.subarray(0, 60));
  if (result.ok) throw new Error("Truncated GGUF descriptor was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_model_artifact",
    failure: {
      kind: "truncated",
      format: "model",
      offset: 42,
      field: "directory",
      extent: { availableBytes: 18, requiredBytes: 20 },
    },
  });
});

it.each([
  {
    name: "a tensor-bearing file",
    bytes: () => {
      const fixture = ggufFixture({
        metadata: [],
        tensors: [{ name: "w", type: 0, shape: [4n], offset: 0n, bytes: 16 }],
      });
      return {
        bytes: fixture.header,
        offset: fixture.header.length,
        available: 0,
        required: fixture.dataOffset - fixture.header.length,
      };
    },
  },
  {
    name: "a zero-tensor partial padding",
    bytes: () => {
      const fixture = ggufFixture({ metadata: [], tensors: [] });
      return {
        bytes: Buffer.concat([fixture.header, Buffer.alloc(1)]),
        offset: fixture.header.length,
        available: 1,
        required: 32 - fixture.header.length,
      };
    },
  },
])(
  "reports a GGUF file cut inside the alignment padding before tensor data as truncated for $name",
  async ({ bytes: make }) => {
    const { bytes, offset, available, required } = make();
    const result = await inspectFixtureHeader(bytes);
    if (result.ok) throw new Error("Truncated GGUF padding was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_model_artifact",
      failure: {
        kind: "truncated",
        format: "model",
        offset,
        field: "tensor_data_offset",
        extent: { availableBytes: available, requiredBytes: required },
      },
    });
  },
);

it.each([
  { cut: 12, name: "weight", available: 12, required: 16 },
  { cut: 40, name: "quant", available: 40, required: 50 },
])(
  "reports GGUF tensor $name data that ends before its declared extent as truncated",
  async ({ cut, name, available, required }) => {
    const fixture = ggufFixture();
    const bytes = fixture.bytes.subarray(0, fixture.dataOffset + cut);
    const result = await inspectFixtureHeader(bytes);
    if (result.ok) throw new Error("Truncated GGUF tensor data was accepted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      operation: "inspect_model_artifact",
      failure: {
        kind: "truncated",
        format: "model",
        offset: fixture.dataOffset,
        field: `tensors.${name}.data_offset`,
        extent: { availableBytes: available, requiredBytes: required },
      },
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "unsupported_target",
      retry_class: "never",
      details: {
        operation: "inspect_model_artifact",
        failure_kind: "truncated",
        format: "model",
        offset: fixture.dataOffset,
        field: `tensors.${name}.data_offset`,
        available_bytes: available,
        required_bytes: required,
      },
    });
    const evidence = parseEvidence(result.error.partialObservation);
    expect(evidence.normalized_result).toMatchObject({
      declared_tensor_count: 2,
      tensor_declarations: [
        {
          name: "weight",
          file_offset: name === "weight" ? null : fixture.dataOffset,
        },
        { name: "quant", file_offset: null },
      ],
    });
  },
);

it("reports a GGUF tensor whose derived byte length alone exceeds the file as truncated", async () => {
  const fixture = ggufFixture({
    metadata: [],
    tensors: [{ name: "big", type: 0, shape: [100n], offset: 0n, bytes: 4 }],
  });
  const result = await inspectFixtureHeader(fixture.bytes);
  if (result.ok) throw new Error("Oversized GGUF tensor was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_model_artifact",
    failure: {
      kind: "truncated",
      format: "model",
      offset: fixture.dataOffset,
      field: "tensors.big.data_offset",
      extent: { availableBytes: 4, requiredBytes: 400 },
    },
  });
});

it("uses the declaration index in long-name GGUF extent errors and retains the name", async () => {
  const name = "layer.".repeat(512);
  const fixture = ggufFixture({
    metadata: [],
    tensors: [{ name, type: 0, shape: [4n], offset: 0n, bytes: 12 }],
  });
  const result = await inspectFixtureHeader(fixture.bytes);
  if (result.ok) throw new Error("Truncated GGUF tensor data was accepted");
  const error = projectAnalysisError(result.error);
  expect(error).toMatchObject({
    code: "unsupported_target",
    details: {
      failure_kind: "truncated",
      field: "tensors[0].data_offset",
      available_bytes: 12,
      required_bytes: 16,
    },
  });
  expect(error.message).toContain("tensors[0].data_offset");
  expect(error.message.length).toBeLessThan(name.length);
  expect(
    parseEvidence(result.error.partialObservation).normalized_result,
  ).toMatchObject({ tensor_declarations: [{ index: 0, name }] });
});

it("retains GGUF representation capacity when declared string bytes can fit", async () => {
  const base = ggufFixture({ tensors: [] });
  const bytes = ggufFixture({
    tensors: [],
    metadata: [{ key: "custom.value", type: 8, value: base.u64(6_000_000n) }],
  }).bytes;
  const { provider, path } = await providerAt(bytes);
  await truncate(path, bytes.length + 6_000_000);
  const result = await provider.inspect({ path, hash: "header" });
  if (result.ok) throw new Error("Oversized representation was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    reportedLimits: { maximum_representation_bytes: MODEL_REPORT_BYTES },
  });
});

it.each([
  "metadata row",
  "tensor descriptor",
  "array element",
  "outer array sibling",
] as const)(
  "checks required GGUF %s framing before charging a large string",
  async (following) => {
    const seed = ggufFixture({ tensors: [] });
    const largeStringBytes = 6_000_000;
    const stringLength = seed.u64(BigInt(largeStringBytes));
    const twoStrings = Buffer.concat([seed.u32(8), seed.u64(2n)]);
    const array =
      following === "array element" || following === "outer array sibling";
    const outer = following === "outer array sibling";
    const prefix = ggufFixture({
      tensors: [],
      metadata: [
        {
          key: "custom.value",
          type: array ? 9 : 8,
          value: Buffer.concat([
            ...(outer ? [seed.u32(9), seed.u64(2n)] : []),
            ...(array ? [twoStrings] : []),
            stringLength,
          ]),
        },
      ],
    }).header;
    if (following === "metadata row") prefix.writeBigUInt64LE(2n, 16);
    if (following === "tensor descriptor") prefix.writeBigUInt64LE(1n, 8);
    const stringEnd = prefix.length + largeStringBytes;
    const emptyString = seed.text("");
    const tail = {
      "metadata row": Buffer.concat([
        seed.text("custom.tail"),
        seed.u32(0),
        Buffer.from([1]),
      ]),
      "tensor descriptor": Buffer.concat([
        seed.text("weight"),
        seed.u32(1),
        seed.u64(1n),
        seed.u32(0),
        seed.u64(0n),
      ]),
      "array element": emptyString,
      "outer array sibling": Buffer.concat([
        emptyString,
        seed.u32(8),
        seed.u64(0n),
      ]),
    }[following];
    const { provider, path } = await providerAt(prefix);
    const handle = await open(path, "r+");
    try {
      if (outer)
        await handle.write(emptyString, 0, emptyString.length, stringEnd);
      else await handle.truncate(stringEnd);
      const malformed = await provider.inspect({ path, hash: "header" });
      if (malformed.ok) throw new Error("Missing GGUF framing was accepted");
      expect.soft(malformed.error).toMatchObject({
        ...MALFORMED_TARGET,
        failure: {
          kind: "truncated",
          format: "model",
          field: "directory",
          extent: {
            availableBytes: expect.any(Number),
            requiredBytes: expect.any(Number),
          },
        },
      });

      await handle.write(tail, 0, tail.length, stringEnd);
      if (following === "tensor descriptor")
        await handle.truncate(
          Math.ceil((stringEnd + tail.length) / 32) * 32 + 4,
        );
      const limited = await provider.inspect({ path, hash: "header" });
      if (limited.ok) throw new Error("Oversized representation was accepted");
      expect(limited.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: { maximum_representation_bytes: MODEL_REPORT_BYTES },
      });
    } finally {
      await handle.close();
    }
  },
);

it("retains GGUF representation capacity when the declared directory can fit", async () => {
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(65537n, 8);
  const { provider, path } = await providerAt(header);
  await truncate(path, 24 + 65537 * 24);
  const result = await provider.inspect({ path, hash: "header" });
  if (result.ok) throw new Error("Oversized representation was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    reportedLimits: { maximum_representation_bytes: MODEL_REPORT_BYTES },
  });
  expect(result.error.partialObservation).toBeDefined();
  const remediation = projectAnalysisError(result.error).remediation.action;
  expect(remediation).toContain("partial Evidence");
  expect(remediation).not.toContain(
    "does not leave a completed report or Evidence record",
  );
});

it("retains GGUF declarations and metadata when storage overlap is refused", async () => {
  const seed = ggufFixture();
  const fixture = ggufFixture({
    metadata: [{ key: "general.name", type: 8, value: seed.text("Overlap") }],
    tensors: [
      { name: "a", type: 0, shape: [1n], offset: 0n, bytes: 4 },
      { name: "b", type: 0, shape: [1n], offset: 0n, bytes: 4 },
    ],
  });
  const result = await inspectFixtureHeader(fixture.bytes);
  if (result.ok) throw new Error("Overlapping tensors admitted");
  expect(result.error).toMatchObject({
    ...MALFORMED_TARGET,
  });
  const evidence = parseEvidence(result.error.partialObservation);
  expect(evidence.subject.identity.kind).toBe("unknown");
  expect(evidence.normalized_result).toMatchObject({
    artifact: {
      header_sha256: null,
      sha256: null,
      file_identity: "unverified",
    },
    coverage: { header: "partial", metadata: "complete", tensors: "partial" },
    metadata: [{ key: "general.name", value: "Overlap" }],
    tensors: [],
    tensor_declarations: [
      {
        name: "a",
        file_offset: fixture.dataOffset,
        storage_validation: "not-established",
      },
      {
        name: "b",
        file_offset: fixture.dataOffset,
        storage_validation: "not-established",
      },
    ],
  });
});

it("accepts null safetensors metadata and ignores tensor extension fields", async () => {
  const fixture = safetensorsFixture(
    '{"__metadata__":null,"weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4],"note":{"source":"local","flags":[null,false,-1,1.25]}}}',
    Buffer.alloc(4),
  );
  const report = await readFixtureHeader(fixture.bytes);
  expect(report.metadata).toEqual([]);
  expect(
    report.tensors.map(({ name, type, shape }) => ({
      name,
      type,
      shape,
    })),
  ).toEqual([{ name: "weight", type: "F32", shape: ["1"] }]);
});

it("accepts nested JSON values in ignored Safetensors extension fields", async () => {
  const nested = `${"[".repeat(12)}0${"]".repeat(12)}`;
  const fixture = safetensorsFixture(
    `{"weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4],"note":${nested}}}`,
    Buffer.alloc(4),
  );
  const result = await inspectFixtureHeader(fixture.bytes);
  expect(result.ok).toBe(true);
});

it("classifies over-depth Safetensors extension JSON as a resource limit", async () => {
  const nested = `${"[".repeat(MODEL_JSON_NESTING + 1)}0${"]".repeat(MODEL_JSON_NESTING + 1)}`;
  const fixture = safetensorsFixture(
    `{"weight":{"dtype":"F32","shape":[1],"data_offsets":[0,4],"note":${nested}}}`,
    Buffer.alloc(4),
  );
  const result = await inspectFixtureHeader(fixture.bytes);
  if (result.ok) throw new Error("Over-depth JSON was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "memory",
    reportedLimits: { maximum_json_depth: MODEL_JSON_NESTING },
  });
});

it.each([640, 896, 1152, 1408, 66_176])(
  "admits safetensors header length %s whose prefix bytes resemble a pickle protocol marker",
  async (length) => {
    const header = JSON.stringify({
      weight: { dtype: "F32", shape: [1], data_offsets: [0, 4] },
    });
    const fixture = safetensorsFixture(
      header.padEnd(length, " "),
      Buffer.alloc(4),
    );
    const result = await inspectFixtureHeader(fixture.bytes);
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({ format: "safetensors" });
    expect(result.value.tensors.map(({ name }) => name)).toEqual(["weight"]);
  },
);

it.each([
  ["a real pickle", Buffer.from("80027d710058010000006171014b01732e", "hex")],
  ["an empty dict", Buffer.from("80027d71002e", "hex")],
  [
    "a protocol 4 frame",
    Buffer.from("8004950a000000000000007d948c0161944b01732e", "hex"),
  ],
  [
    "a brace after an inadmissible length",
    Buffer.from("80025802000000787b71002e", "hex"),
  ],
] as const)(
  "reads pickle protocol bytes followed by %s as a pickle stream",
  async (_case, bytes) => {
    const report = await readFixtureHeader(bytes);
    expect(report).toMatchObject({ format: "pickle", tensors: [] });
  },
);

it.each([
  ["a ZIP local header", Buffer.from("504b0304140000000000", "hex")],
  ["a short ZIP signature", Buffer.from("504b0304", "hex")],
  [
    "a ZIP signature followed by a brace and an inadmissible length",
    Buffer.from("504b0304140000007b", "hex"),
  ],
  [
    "the legacy torch.save magic alone",
    Buffer.from("80028a0a6cfc9c46f9206aa850192e", "hex"),
  ],
  [
    "an in-file length without a JSON brace",
    Buffer.concat([
      Buffer.from("8002000000000000", "hex"),
      Buffer.alloc(644, 0x2e),
    ]),
  ],
] as const)(
  "refuses %s as a damaged pickle or ZIP rather than safetensors",
  async (_case, bytes) => {
    const result = await inspectFixtureHeader(bytes);
    if (result.ok) throw new Error("Damaged input admitted");
    expect(result.error).toMatchObject({ _tag: "AnalysisTargetFailureError" });
    expect(projectAnalysisError(result.error).details).not.toMatchObject({
      format: "safetensors",
    });
  },
);

it("reports a truncated safetensors header whose length resembles a pickle marker as truncated", async () => {
  const fixture = safetensorsFixture(
    JSON.stringify({
      weight: { dtype: "F32", shape: [1], data_offsets: [0, 4] },
    }).padEnd(896, " "),
    Buffer.alloc(4),
  );
  const result = await inspectFixtureHeader(fixture.bytes.subarray(0, 500));
  if (result.ok) throw new Error("Truncated model was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    operation: "inspect_model_artifact",
    failure: {
      kind: "truncated",
      format: "model",
      offset: 0,
      field: "header",
      extent: { availableBytes: 500, requiredBytes: 904 },
    },
  });
});

it("admits a valid model after refusing pickle and rejects unapproved path types", async () => {
  const { provider, path, root } = await providerAt(
    Buffer.from([0x80, 4, 0, 0]),
  );
  expect(await provider.inspect({ path, hash: "header" })).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTargetFailureError" },
  });
  await writeFile(path, ggufFixture().bytes);
  expect((await provider.inspect({ path, hash: "header" })).ok).toBe(true);
  const alias = join(root, "link");
  await symlink(path, alias);
  const linked = await provider.inspect({ path: alias, hash: "header" });
  if (linked.ok) throw new Error("Selected symlink admitted");
  // Windows has no O_NOFOLLOW, so the post-open name recheck refuses the link.
  expect(linked.error).toMatchObject({
    _tag: "AnalysisInputError",
    cause:
      process.platform === "win32"
        ? { name: "NonRegularFileReadError", code: "ENOTFILE" }
        : { name: "RejectedRegularFileSymlink", code: "ELOOP" },
  });
  const service = createModelArtifactService();
  onTestFinished(() => service.close());
  const invalid = await service.inspect({
    path: "relative",
    detail: "complete",
  });
  if (invalid.ok) throw new Error("Relative path admitted");
  expect(invalid.error._tag).toBe("AnalysisInputError");
});

it.each([
  ["GGUF", ggufFixture],
  ["safetensors", safetensorsFixture],
] as const)(
  "reads and hashes the exact %s header across short positional reads",
  async (format, build) => {
    const fixture = build();
    const { path } = await writeModelFixture(fixture.bytes);
    const file = await open(path, "r");
    const read = file.read.bind(file);
    let bytesRead = 0;
    const shortRead = async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      expect(position + length).toBeLessThanOrEqual(fixture.header.length);
      const result = await read(buffer, offset, Math.min(length, 3), position);
      bytesRead += result.bytesRead;
      return result;
    };
    const spy = vi
      .spyOn(file, "read")
      .mockImplementation(shortRead as typeof file.read);
    onTestFinished(async () => {
      spy.mockRestore();
      await file.close();
    });
    const reader = new ModelHeaderReader(file, fixture.bytes.length);
    if (format === "GGUF") await new GgufHeader(reader).read();
    else await readSafetensorsHeader(reader);
    expect(await reader.finish(false)).toEqual({
      bytes_read: fixture.header.length,
      header_sha256: hash(fixture.header),
      sha256: null,
    });
    expect(bytesRead).toBe(fixture.header.length);
  },
);

it.each(["header", "full"] as const)(
  "classifies real EOF after admission during %s reading as incomplete coverage",
  async (mode) => {
    const fixture = ggufFixture();
    const { path } = await writeModelFixture(fixture.bytes);
    const file = await open(path, "r");
    onTestFinished(() => file.close());
    const admitted = await file.stat();
    const reader = new ModelHeaderReader(file, admitted.size);
    if (mode === "full") await reader.take(fixture.header.length);
    await truncate(path, mode === "header" ? 0 : fixture.header.length);
    const reading = mode === "header" ? reader.take(4) : reader.finish(true);
    await expect(reading).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  },
);

it("inspects a 1 GiB sparse safetensors declaration using only its small header", async () => {
  const dataBytes = 1024 ** 3;
  const fixture = safetensorsFixture(
    JSON.stringify({
      weight: { dtype: "U8", shape: [dataBytes], data_offsets: [0, dataBytes] },
    }),
    Buffer.alloc(0),
  );
  const { path, provider } = await providerAt(fixture.header);
  const file = await open(path, "r+");
  try {
    await file.truncate(fixture.header.length + dataBytes);
  } finally {
    await file.close();
  }
  const result = await provider.inspect({ path, hash: "header" });
  if (!result.ok) throw result.error;
  expect(result.value.artifact.bytes_read).toBe(fixture.header.length);
  expect(result.value.tensors[0]).toMatchObject({
    byte_length: dataBytes,
    parameter_count: String(dataBytes),
  });
});

it("supports true scalar shapes and prototype-named metadata without changing their spelling", async () => {
  const fixture = safetensorsFixture(
    '{"__metadata__":{"__proto__":"raw","constructor":"kept"},"scalar":{"dtype":"F32","shape":[],"data_offsets":[0,4]}}',
    Buffer.alloc(4),
  );
  const result = await inspectFixtureHeader(fixture.bytes);
  if (!result.ok) throw result.error;
  expect(result.value.tensors[0]).toMatchObject({
    shape: [],
    parameter_count: "1",
    byte_length: 4,
  });
  expect(result.value.metadata.map(({ key, value }) => [key, value])).toEqual([
    ["__proto__", "raw"],
    ["constructor", "kept"],
  ]);
});

it("retains explicit scoped identity through shared service and preserves caller abort reasons", async () => {
  const fixture = ggufFixture();
  const { path } = await providerAt(fixture.bytes);
  const service = createModelArtifactService();
  onTestFinished(() => service.close());
  const result = await service.inspect({ path, detail: "complete" });
  if (!result.ok) throw result.error;
  expect(result.value.subject.identity.kind).toBe("unknown");
  expect(
    modelArtifactSchema.parse(result.value.normalized_result).artifact.sha256,
  ).toBeNull();
  const full = await service.inspect({
    path,
    hash: "full",
    detail: "complete",
  });
  if (!full.ok) throw full.error;
  expect(fileIdentity(full.value.subject).sha256).toBe(hash(fixture.bytes));
  const controller = new AbortController();
  const reason = new Error("selected caller stop");
  controller.abort(reason);
  const stopped = await service.inspect(
    { path, detail: "complete" },
    { signal: controller.signal },
  );
  if (stopped.ok) throw new Error("Cancellation ignored");
  expect(stopped.error.cause).toBe(reason);
});

it.each([false, true])(
  "rejects raw uint64 extents before host conversion (big endian: %s)",
  async (bigEndian) => {
    const maximum = 0xffffffffffffffffn;
    const base = ggufFixture({ bigEndian, tensors: [], metadata: [] });
    const countCases = [8, 16].map((offset) => {
      const bytes = Buffer.from(base.bytes);
      (bigEndian
        ? bytes.writeBigUInt64BE.bind(bytes)
        : bytes.writeBigUInt64LE.bind(bytes))(maximum, offset);
      return bytes;
    });
    const tensor = ggufFixture({
      bigEndian,
      metadata: [],
      tensors: [{ name: "x", type: 0, shape: [1n], offset: 0n, bytes: 4 }],
    });
    base.u64(maximum).copy(tensor.bytes, tensor.header.length - 8);
    const cases = [
      tensor.bytes,
      ...countCases,
      ggufFixture({
        bigEndian,
        tensors: [],
        metadata: [{ key: "value", type: 8, value: base.u64(maximum) }],
      }).bytes,
      ggufFixture({
        bigEndian,
        tensors: [],
        metadata: [
          {
            key: "array",
            type: 9,
            value: Buffer.concat([base.u32(0), base.u64(maximum)]),
          },
        ],
      }).bytes,
    ];
    for (const bytes of cases) {
      const { provider, path } = await providerAt(bytes);
      expect(await provider.inspect({ path, hash: "header" })).toMatchObject({
        ok: false,
        error: MALFORMED_TARGET,
      });
    }
  },
);

it("rejects impossible safetensors header and data extents before numeric conversion", async () => {
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(0xffffffffffffffffn);
  const header = Buffer.from(
    '{"x":{"dtype":"F32","shape":[1],"data_offsets":[0,18446744073709551615]}}',
  );
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  for (const bytes of [
    Buffer.concat([prefix, Buffer.from("{")]),
    Buffer.concat([length, header, Buffer.alloc(4)]),
  ]) {
    const { provider, path } = await providerAt(bytes);
    expect(await provider.inspect({ path, hash: "header" })).toMatchObject({
      ok: false,
      error: MALFORMED_TARGET,
    });
  }
});

it("reports a tensor directory whose old 20-byte estimate fits but fixed fields do not as truncated", async () => {
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(65537n, 8);
  const { provider, path } = await providerAt(header);
  await truncate(path, 24 + 65537 * 20);
  const result = await provider.inspect({ path, hash: "header" });
  if (result.ok) throw new Error("Truncated tensor directory was admitted");
  expect(result.error).toMatchObject({
    ...MALFORMED_TARGET,
    failure: {
      kind: "truncated",
      format: "model",
      offset: 24,
      field: "directory",
      extent: { availableBytes: 1_310_740, requiredBytes: 1_572_888 },
    },
  });
});

it.each([false, true])(
  "reserves later GGUF tensor framing before publishing a dimensioned row (big endian: %s)",
  async (bigEndian) => {
    const fixture = ggufFixture({
      bigEndian,
      metadata: [],
      tensors: [
        { name: "first", type: 0, shape: [1n], offset: 0n, bytes: 4 },
        { name: "next", type: 0, shape: [], offset: 32n, bytes: 4 },
      ],
    });
    const result = await inspectFixtureHeader(
      fixture.header.subarray(0, fixture.header.length - 5),
    );
    if (result.ok) throw new Error("Truncated GGUF directory admitted");
    expect(result.error).toMatchObject({
      ...MALFORMED_TARGET,
      failure: {
        kind: "truncated",
        format: "model",
        offset: 41,
        field: "directory",
        extent: { availableBytes: 43, requiredBytes: 44 },
      },
    });
    expect(
      parseEvidence(result.error.partialObservation).normalized_result,
    ).toMatchObject({ declared_tensor_count: 2, tensor_declarations: [] });
  },
);

it("retains decoded counts when a physically fitting GGUF header exceeds the header budget", async () => {
  const count = 4_166_667;
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(BigInt(count), 8);
  const { provider, path } = await providerAt(header);
  await truncate(path, header.length + count * 24);
  const result = await provider.inspect({ path, hash: "header" });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      partialObservation: {
        normalized_result: {
          declared_tensor_count: count,
          declared_metadata_count: 0,
        },
      },
    },
  });
});

it("retains shard index facts when the selected path disappears after parsing", async () => {
  const { provider, path } = await providerAt(
    Buffer.from(
      '{"metadata":{"total_parameters":9007199254740995,"total_size":9007199254740993},"weight_map":{"a":"one.safetensors","b":"one.safetensors"}}',
    ),
  );
  const finish = ModelHeaderReader.prototype.finish;
  const spy = vi
    .spyOn(ModelHeaderReader.prototype, "finish")
    .mockImplementationOnce(async function (this: ModelHeaderReader, full) {
      const hashes = await finish.call(this, full);
      await unlink(path);
      return hashes;
    });
  onTestFinished(() => spy.mockRestore());
  const result = await provider.inspect({ path, hash: "full" });
  if (result.ok) throw new Error("Disappeared index admitted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisArtifactChangedError",
    integrityCheck: "container-identity",
  });
  const evidence = parseEvidence(result.error.partialObservation);
  expect(evidence.subject.identity.kind).toBe("unknown");
  expect(evidence.normalized_result).toMatchObject({
    kind: "model-artifact-partial",
    format: "safetensors-index",
    artifact: {
      file_identity: "unverified",
      header_sha256: null,
      sha256: null,
    },
    coverage: { header: "complete" },
    shard_index: {
      tensor_count: 2,
      shard_count: 1,
      declared_total_size: "9007199254740993",
      declared_total_parameters: "9007199254740995",
    },
  });
});

it("retains checked shard mappings when a later mapping exceeds report capacity", async () => {
  const entries = Array.from(
    { length: 80_000 },
    (_, index) => `"t${String(index)}":"one.safetensors"`,
  );
  const result = await inspectFixtureHeader(
    Buffer.from(`{"weight_map":{${entries.join(",")}}}`),
  );
  if (result.ok) throw new Error("Oversized shard index was accepted");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    reportedLimits: { maximum_representation_bytes: MODEL_REPORT_BYTES },
  });
  const partial = modelArtifactPartialSchema.parse(
    parseEvidence(result.error.partialObservation).normalized_result,
  );
  expect(partial).toMatchObject({
    format: "safetensors-index",
    coverage: { header: "partial", metadata: "partial" },
  });
  expect(partial.shard_index).toBeUndefined();
  expect(partial.limitations).toContainEqual(
    expect.stringContaining("Only the selected index was read."),
  );
  expect(partial.metadata.length).toBeGreaterThan(0);
  expect(partial.metadata.length).toBeLessThan(entries.length);
  expect(partial.metadata.at(-1)).toMatchObject({
    key: `weight_map.t${String(partial.metadata.length - 1)}`,
    value: "one.safetensors",
  });
});

it("retains checked shard mappings when a later reference is refused", async () => {
  const result = await inspectFixtureHeader(
    Buffer.from('{"weight_map":{"a":"one.safetensors","b":"two.bin"}}'),
  );
  if (result.ok) throw new Error("Unsupported shard reference was accepted");
  expect(
    parseEvidence(result.error.partialObservation).normalized_result,
  ).toMatchObject({
    coverage: { metadata: "partial" },
    metadata: [{ key: "weight_map.a", value: "one.safetensors" }],
  });
});

it("preserves exact shard index declarations and treats paths as inert strings", async () => {
  const report = await readFixtureHeader(
    Buffer.from(
      '  {"metadata":{"total_parameters":9007199254740995,"total_size":9007199254740993},"weight_map":{"a~/b":"../one.safetensors","__proto__":"one.safetensors"}}',
    ),
  );
  expect(report.shard_index).toEqual({
    tensor_count: 2,
    shard_count: 2,
    declared_total_size: "9007199254740993",
    declared_total_parameters: "9007199254740995",
  });
  expect(report.metadata[0]).toMatchObject({
    key: "weight_map.a~/b",
    json_pointer: "/weight_map/a~0~1b",
    value: "../one.safetensors",
  });
  const simple = await readFixtureHeader(
    Buffer.from('{"weight_map":{"x":"one.safetensors"}}'),
  );
  expect(simple.shard_index?.declared_total_size).toBeNull();
  expect(simple.shard_index?.declared_total_parameters).toBeNull();
  expect(simple.limitations).toHaveLength(1);
});

it.each([
  ["2000", "2000"],
  ['"2000"', "2000"],
  ['"18446744073709551615"', "18446744073709551615"],
  ['"18446744073709551616"', null],
  ["2000.5", null],
  ["-1", null],
  ['"2e3"', null],
  ["null", null],
])(
  "reads shard index total_parameters %s as %s without refusing the index",
  async (value, expected) => {
    const report = await readFixtureHeader(
      Buffer.from(
        `{\n  "metadata": {\n    "total_parameters": ${value},\n    "total_size": 8000\n  },\n  "weight_map": {\n    "x": "model-00001-of-00001.safetensors"\n  }\n}\n`,
      ),
    );
    expect(report.shard_index).toEqual({
      tensor_count: 1,
      shard_count: 1,
      declared_total_size: "8000",
      declared_total_parameters: expected,
    });
    expect(report.totals.parameter_count).toBeNull();
    expect(
      report.limitations.some((row) => row.includes("total_parameters is not")),
    ).toBe(expected === null);
  },
);

it.each([
  ["{}", "unrecognized"],
  ['{"weight_map":{}}', "malformed"],
  ['{"weight_map":[]}', "malformed"],
  ['{"weight_map":{"x":1}}', "malformed"],
  ['{"weight_map":{"":"a.safetensors"}}', "malformed"],
  [
    '{"weight_map":{"x":"a.safetensors","\\u0078":"b.safetensors"}}',
    "malformed",
  ],
  ['{"weight_map":{"x":"a.bin"}}', "unsupported"],
  [
    '{"metadata":{"total_size":-1},"weight_map":{"x":"a.safetensors"}}',
    "malformed",
  ],
  ['{"weight_map":', "malformed"],
])("refuses invalid shard index %s", async (text, kind) => {
  const result = await inspectFixtureHeader(Buffer.from(text));
  expect(result).toMatchObject({ ok: false, error: { failure: { kind } } });
});

it("distinguishes a safetensors header length starting with a brace from a shard index", async () => {
  const length = Buffer.alloc(8);
  length.writeUInt32LE(123);
  const report = await readFixtureHeader(
    Buffer.concat([length, Buffer.from("{}".padEnd(123))]),
  );
  expect(report.format).toBe("safetensors");
});

it("refuses an oversized shard index before decoding its contents", async () => {
  const { path, provider } = await providerAt(Buffer.from('{"weight_map":'));
  await truncate(path, MODEL_HEADER_BYTES + 1);
  const result = await provider.inspect({ path, hash: "header" });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: { maximum_header_bytes: MODEL_HEADER_BYTES },
    },
  });
});

it("rejects invalid UTF-8 in a shard index", async () => {
  const result = await inspectFixtureHeader(
    Buffer.concat([
      Buffer.from('{"weight_map":{"'),
      Buffer.from([0xff]),
      Buffer.from('":"a.safetensors"}}'),
    ]),
  );
  expect(result).toMatchObject({
    ok: false,
    error: { failure: { kind: "malformed" } },
  });
});

it.each([
  ["text", "plain text"],
  ["an object", '{"weight_map":{"x":"a.safetensors"}}'],
])(
  "does not claim a shard index when the peek is only whitespace before %s",
  async (_label, rest) => {
    const result = await inspectFixtureHeader(
      Buffer.from(`${" \t\r\n".repeat(3)}${rest}`),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { failure: { kind: "unrecognized" } },
    });
  },
);

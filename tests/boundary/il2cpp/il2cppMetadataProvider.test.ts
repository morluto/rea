import { setImmediate } from "node:timers/promises";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { Il2cppMetadataProvider } from "../../../src/il2cpp/Il2cppMetadataProvider.js";
import { inspectIl2cppMetadataV108 } from "../../../src/il2cpp/Il2cppMetadataV108.js";
import { Il2cppGhidraSeedWriter } from "../../../src/il2cpp/Il2cppGhidraSeedWriter.js";
import { Il2cppMetadataService } from "../../../src/application/il2cpp/Il2cppMetadataService.js";
import {
  il2cppMetadataSchema,
  inspectIl2cppMetadataInputSchema,
} from "../../../src/domain/il2cpp/il2cppMetadata.js";
import * as zstandard from "../../../src/domain/compression/zstandardExactFrame.js";
import {
  createElfFixture,
  createIl2cppBinaryFixture,
  FIXTURE_GENERIC_INSTANCES,
  FIXTURE_METHOD_ADDRESSES,
} from "../../fixtures/il2cpp/binary.js";
import {
  assembleIl2cppMetadataFile,
  createIl2cppMetadataFixture,
  createLinkedIl2cppMetadataFixture,
} from "../../fixtures/il2cpp/metadata.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** One-shot inspections keep the real reader's cleanup at one test boundary. */
const inspectMetadata = async (path: string, limit?: number) => {
  const provider = new Il2cppMetadataProvider(limit);
  try {
    return await provider.inspect({ path });
  } finally {
    await provider.close();
  }
};

it("identifies which selected IL2CPP file is missing", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-missing-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "missing-binary");
  const provider = new Il2cppMetadataProvider();
  try {
    const missingMetadata = await provider.inspect({ path });
    if (missingMetadata.ok)
      throw new Error("Expected missing metadata failure");
    expect(missingMetadata.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [{ path: ["path"], reason: "invalid_value" }],
    });

    await writeFile(path, createIl2cppMetadataFixture({ version: 31 }).bytes);
    const missingBinary = await provider.inspect({
      path,
      binary_path: binaryPath,
    });
    if (missingBinary.ok) throw new Error("Expected missing binary failure");
    expect(missingBinary.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [{ path: ["binary_path"], reason: "invalid_value" }],
    });
  } finally {
    await provider.close();
  }
});

it.each(["path", "binary_path"] as const)(
  "keeps a directory selected as %s a caller-input refusal",
  async (field) => {
    const root = await createTestTempDirectory("rea-il2cpp-directory-");
    const path = join(root, "global-metadata.dat");
    const directory = join(root, "directory");
    await writeFile(path, createIl2cppMetadataFixture({ version: 31 }).bytes);
    await mkdir(directory);
    const provider = new Il2cppMetadataProvider();
    try {
      const result = await provider.inspect(
        field === "path"
          ? { path: directory }
          : { path, binary_path: directory },
      );
      if (result.ok) throw new Error("Expected a directory selection refusal");
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        issues: [{ path: [field] }],
      });
      const projected = projectAnalysisError(result.error);
      expect(projected.code).toBe("invalid_request");
      expect(projected.details).not.toHaveProperty("limit");
      const recovered = await provider.inspect({ path });
      if (!recovered.ok) throw recovered.error;
      expect(recovered.value.artifact.path).toBe(path);
    } finally {
      await provider.close();
    }
  },
);

/** Synthetic v108 header: checks bounded observations, not record-layout compatibility. */
const version108Header = (stringBytes: Buffer) => {
  const header = Buffer.alloc(500);
  header.writeUInt32LE(0xfab11baf, 0);
  header.writeInt32LE(108, 4);
  let cursor = header.length;
  for (let index = 0; index < 41; index++) {
    const size = index === 2 ? stringBytes.length : 0;
    header.writeInt32LE(cursor, 8 + index * 12);
    header.writeInt32LE(size, 12 + index * 12);
    header.writeInt32LE(size, 16 + index * 12);
    cursor += size;
  }
  return Buffer.concat([header, stringBytes]);
};

it("retains a bounded v108 header and string observation without claiming decoded rows", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-v108-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, version108Header(Buffer.from("Alpha\0Beta\0")));
  const result = await inspectMetadata(path);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.partialObservation).toMatchObject({
    normalized_result: {
      inventory_status: "not-returned-as-complete",
      version_108_partial_inventory: {
        metadata_version: 108,
        header_bytes: 500,
        coverage: "header-and-bounded-string-sample-only",
        sections: expect.arrayContaining([
          { name: "stringLiterals", offset: 500, size: 0, count: 0 },
          { name: "stringLiteralData", offset: 500, size: 0, count: 0 },
          { name: "strings", offset: 500, size: 11, count: 11 },
        ]),
        strings: {
          terminated_count: 2,
          unterminated_tail_bytes: 0,
          sample: [
            { offset: 0, value: "Alpha", truncated: false },
            { offset: 6, value: "Beta", truncated: false },
          ],
        },
      },
    },
  });
  expect(JSON.stringify(result.error.partialObservation)).not.toContain(
    '"images":[]',
  );
});

it("accepts padding after the assumed v108 header", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-v108-padding-");
  const path = join(root, "global-metadata.dat");
  const bytes = version108Header(Buffer.from("Name\0"));
  const padded = Buffer.concat([
    bytes.subarray(0, 500),
    Buffer.alloc(16),
    bytes.subarray(500),
  ]);
  for (let index = 0; index < 41; index++) {
    padded.writeInt32LE(bytes.readInt32LE(8 + index * 12) + 16, 8 + index * 12);
  }
  await writeFile(path, padded);
  const result = await inspectMetadata(path);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    failure: { kind: "unsupported", format: "il2cpp-metadata" },
  });
  expect(result.error.partialObservation).toMatchObject({
    normalized_result: {
      version_108_partial_inventory: {
        strings: { sample: [{ value: "Name" }] },
      },
    },
  });
});

it.each([
  [
    "extends past the file",
    (bytes: Buffer) => {
      bytes.writeInt32LE(bytes.length + 1, 12 + 2 * 12);
    },
    /assumed section strings .* is invalid/,
  ],
  [
    "starts inside the header",
    (bytes: Buffer) => {
      bytes.writeInt32LE(499, 8 + 2 * 12);
    },
    /assumed section strings .* is invalid/,
  ],
  [
    "overlaps another section",
    (bytes: Buffer) => {
      bytes.writeInt32LE(501, 8 + 3 * 12);
      bytes.writeInt32LE(1, 12 + 3 * 12);
    },
    /assumed sections strings and events overlap at 501/,
  ],
])(
  "retains source evidence when a v108 section %s",
  async (_name, mutate, reason) => {
    const root = await createTestTempDirectory("rea-il2cpp-v108-invalid-");
    const path = join(root, "global-metadata.dat");
    const bytes = version108Header(Buffer.from("Name\0"));
    mutate(bytes);
    await expect(inspectIl2cppMetadataV108(bytes)).rejects.toMatchObject({
      reason: "unsupported-version",
      message: expect.stringMatching(reason),
    });
    await writeFile(path, bytes);
    const result = await inspectMetadata(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
    expect(result.error.partialObservation).toMatchObject({
      normalized_result: { artifact: { path, bytes: bytes.length } },
    });
    expect(JSON.stringify(result.error.partialObservation)).not.toContain(
      "version_108_partial_inventory",
    );
  },
);

it("bounds v108 string samples and preserves undecodable bytes and leading BOMs", async () => {
  const repeated = await inspectIl2cppMetadataV108(
    version108Header(Buffer.from("x\0".repeat(20))),
  );
  expect(repeated?.strings.terminated_count).toBe(20);
  expect(repeated?.strings.sample).toHaveLength(16);
  const invalid = await inspectIl2cppMetadataV108(
    version108Header(Buffer.from([0xff, 0])),
  );
  expect(invalid?.strings.sample).toEqual([
    { offset: 0, value: null, value_base64: "/w==", truncated: false },
  ]);
  const bom = await inspectIl2cppMetadataV108(
    version108Header(Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0])),
  );
  expect(bom?.strings.sample).toEqual([
    { offset: 0, value: "\uFEFFA", value_base64: null, truncated: false },
  ]);
});

it("yields during a large v108 string scan and honors cancellation before evidence", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-v108-cancel-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, version108Header(Buffer.alloc(128 * 1024, 65)));
  const controller = new AbortController();
  let batches = 0;
  const provider = new Il2cppMetadataProvider(undefined, async () => {
    batches++;
    controller.abort("cancel v108 scan");
    await setImmediate();
  });
  try {
    const result = await provider.inspect(
      { path },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(batches).toBe(1);
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(JSON.stringify(result.error.partialObservation)).not.toContain(
      "version_108_partial_inventory",
    );
  } finally {
    await provider.close();
  }
});

/** Version 29 file whose methods all share one long name. */
const sharedNameMetadata = (
  nameBytes: number | Buffer,
  methods: number,
  fill = 0x41,
) => {
  const encoded = Buffer.isBuffer(nameBytes)
    ? nameBytes
    : Buffer.alloc(nameBytes, fill);
  const name = Buffer.concat([encoded, Buffer.from([0])]);
  const records = Buffer.alloc(methods * 32);
  for (let index = 0; index < methods; index += 1)
    records.writeInt32LE(-1, index * 32 + 4);
  return assembleIl2cppMetadataFile(
    29,
    new Map([
      ["strings", { bytes: name, count: 1 }],
      ["methods", { bytes: records, count: methods }],
    ]),
  ).bytes;
};

/** Fixed-width metadata whose literals share one span; no target code is involved. */
const sharedLiteralMetadata = (literalBytes: Buffer, count: number) => {
  const records = Buffer.alloc(count * 8);
  for (let i = 0; i < count; i++)
    records.writeUInt32LE(literalBytes.length, i * 8);
  return assembleIl2cppMetadataFile(
    29,
    new Map([
      ["stringLiterals", { bytes: records, count }],
      ["stringLiteralData", { bytes: literalBytes, count: 1 }],
    ]),
  ).bytes;
};

it("bounds repeated literal output during decoding and reuses one span instead of allocating every repetition", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-literals-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, sharedLiteralMetadata(Buffer.alloc(4096, 65), 20));
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  const result = await inspectMetadata(path, 12_000);
  if (result.ok) throw new Error("Expanded literals accepted");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error.partialObservation).toMatchObject({
    normalized_result: {
      validated_section_row_counts: { string_literals: 20 },
    },
  });
  expect(
    decode.mock.calls.filter(([bytes]) => bytes?.byteLength === 4096),
  ).toHaveLength(1);
});

it("refuses raw literal expansion before decoding and admits invalid UTF-8 only when base64 fits", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-literal-forms-");
  const path = join(root, "global-metadata.dat");
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  for (const [bytes, limit, expectedDecodes] of [
    [Buffer.alloc(4096, 65), 1024, 0],
    [Buffer.alloc(2048, 255), 2400, 1],
  ] as const) {
    decode.mockClear();
    await writeFile(path, sharedLiteralMetadata(bytes, 1));
    const result = await inspectMetadata(path, limit);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(
      decode.mock.calls.filter(([value]) => value?.byteLength === bytes.length),
    ).toHaveLength(expectedDecodes);
  }
});

it("counts an unclaimed parameter table before allocating any member rows", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-member-counts-");
  const path = join(root, "global-metadata.dat");
  const fixture = createIl2cppMetadataFixture({
    wide: { fillerTypes: 0, genericContainers: 0, parameters: 2000 },
  });
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeInt32LE(0x7fffffff, fixture.section("parameters").offset);
  await writeFile(path, bytes);
  const result = await inspectMetadata(path, 4096);
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
});

it.each([
  {
    name: "shared-name row lower bound",
    bytes: () => sharedNameMetadata(65_536, 1_100),
    limit: undefined,
  },
  {
    name: "JSON escaping",
    bytes: () => sharedNameMetadata(4096, 1, 0x01),
    limit: 8192,
  },
  {
    name: "UTF-8 expansion",
    bytes: () => sharedNameMetadata(Buffer.from("雪".repeat(4096)), 1),
    limit: 8192,
  },
])(
  "refuses $name before allocating serialized text",
  async ({ bytes, limit }) => {
    const root = await createTestTempDirectory("rea-il2cpp-text-budget-");
    const path = join(root, "global-metadata.dat");
    await writeFile(path, bytes());
    const stringify = vi.spyOn(JSON, "stringify");
    const result = await inspectMetadata(path, limit);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(
      stringify.mock.calls.some(
        ([value]) =>
          (typeof value === "string" && value.length >= 4096) ||
          (typeof value === "object" && value !== null && "methods" in value),
      ),
    ).toBe(false);
  },
);

it("admits a report whose escaped names fit the budget exactly", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-provider-fit-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, sharedNameMetadata(4096, 1, 0x01));
  const unbounded = new Il2cppMetadataProvider();
  let bytes: number;
  try {
    const result = await unbounded.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.methods[0]?.name).toBe("".repeat(4096));
    bytes = Buffer.byteLength(JSON.stringify(result.value));
  } finally {
    await unbounded.close();
  }
  const exact = new Il2cppMetadataProvider(bytes);
  try {
    expect((await exact.inspect({ path })).ok).toBe(true);
  } finally {
    await exact.close();
  }
});

it("keeps observed source facts with a complete-report refusal", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-report-evidence-");
  const path = join(root, "global-metadata.dat");
  const bytes = createIl2cppMetadataFixture().bytes;
  await writeFile(path, bytes);
  const result = await inspectMetadata(path, 256);
  if (result.ok) throw new Error("Expected report allowance refusal");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(result.error.partialObservation).toMatchObject({
    operation: "observe_il2cpp_metadata_source",
    normalized_result: {
      artifact: {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      },
      inventory_status: "not-returned-as-complete",
    },
  });
  const projected = projectAnalysisError(result.error);
  expect(projected.retryable).toBe(false);
  expect(projected.code).toBe("resource_constraint");
  expect(projected.details).toMatchObject({
    limit: {
      control_kind: "parameter",
      parameter: "max_output_bytes",
      effective_value: 256,
      unit: "bytes",
      minimum: 1,
      maximum: 64 * 1024 * 1024,
      default_value: 64 * 1024 * 1024,
      applies_at: "next_call",
    },
    refusal: {
      kind: "adjustable_budget",
      operation: "inspect_il2cpp_metadata",
      control: "max_output_bytes",
    },
  });
  expect(projected.remediation.action).toContain("max_output_bytes");
  expect(projected.remediation.action).not.toMatch(/worker memory/u);
});

it("refuses from row counts before decoding any row", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-provider-counts-");
  const path = join(root, "global-metadata.dat");
  // A broken method name would fail as invalid-string if rows were decoded.
  const fixture = createIl2cppMetadataFixture();
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeInt32LE(0x7fff, fixture.record("methods", 0));
  await writeFile(path, bytes);
  const result = await inspectMetadata(path, 256);
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
});

it.each([
  { requested: "cancel during metadata decoding" },
  new AnalysisResourceConstraintError(
    "caller-selected-reason",
    "memory",
    "Caller cancellation reason",
    {},
  ),
])(
  "accepts cancellation during decoded batches with exact reason %j",
  async (reason) => {
    const root = await createTestTempDirectory("rea-il2cpp-provider-cancel-");
    const path = join(root, "global-metadata.dat");
    const bytes = sharedNameMetadata(1, 100_000);
    await writeFile(path, bytes);
    const controller = new AbortController();
    let batches = 0;
    const provider = new Il2cppMetadataProvider(undefined, async () => {
      await setImmediate();
      if (++batches === 3) controller.abort(reason);
    });
    try {
      const result = await provider.inspect(
        { path },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
      expect(batches).toBe(3);
      expect(result.error.partialObservation).toMatchObject({
        operation: "observe_il2cpp_metadata_source",
        normalized_result: {
          artifact: {
            path,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            bytes: bytes.length,
          },
          inventory_status: "not-returned-as-complete",
          validated_section_row_counts: {
            images: 0,
            types: 0,
            methods: 100_000,
          },
        },
      });
      const replacement = createIl2cppMetadataFixture();
      await writeFile(path, replacement.bytes);
      const next = await provider.inspect({ path });
      if (!next.ok) throw next.error;
      expect(next.value.artifact.sha256).toBe(
        createHash("sha256").update(replacement.bytes).digest("hex"),
      );
      expect(next.value.methods).toHaveLength(5);
    } finally {
      await provider.close();
    }
  },
);

it("bounds concurrent snapshots and retains active decoding until close completes", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-provider-close-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, createIl2cppMetadataFixture().bytes);
  const decoding = phaseGate();
  const provider = new Il2cppMetadataProvider(undefined, () => {
    return decoding.hold();
  });
  const active = provider.inspect({ path });
  let closed = false;
  let closing: Promise<void> | undefined;
  await withVerifierCleanup(async () => {
    await decoding.reached(active, "metadata decoding");
    closing = provider.close().then(() => {
      closed = true;
    });
    const refused = await provider.inspect({ path });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toBeInstanceOf(AnalysisCapabilityUnavailableError);
      expect(projectAnalysisError(refused.error)).toMatchObject({
        code: "capability_unavailable",
        retryable: false,
        details: { reason: "IL2CPP metadata reader is closed" },
      });
      expect(
        projectAnalysisError(refused.error).remediation.action,
      ).not.toMatch(/retry/i);
    }
    await setImmediate();
    expect(closed).toBe(false);
    decoding.release();
    await closing;
    expect((await active).ok).toBe(true);
    expect(closed).toBe(true);
    const afterClose = await provider.inspect({ path });
    expect(afterClose.ok).toBe(false);
    if (!afterClose.ok) {
      expect(afterClose.error).toBeInstanceOf(
        AnalysisCapabilityUnavailableError,
      );
      expect(projectAnalysisError(afterClose.error).retryable).toBe(false);
    }
  }, [
    decoding.release,
    async () => {
      await closing;
    },
    async () => {
      await active;
    },
    async () => {
      await provider.close();
    },
  ]);
});

it("keeps occupied capacity retryable while the reader remains open", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-provider-occupied-");
  const path = join(root, "global-metadata.dat");
  await writeFile(path, createIl2cppMetadataFixture().bytes);
  const decoding = phaseGate();
  const provider = new Il2cppMetadataProvider(undefined, () => {
    return decoding.hold();
  });
  const active = provider.inspect({ path });
  await withVerifierCleanup(async () => {
    await decoding.reached(active, "metadata decoding");
    const refused = await provider.inspect({ path });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toBeInstanceOf(AnalysisResourceConstraintError);
      expect(projectAnalysisError(refused.error)).toMatchObject({
        retryable: true,
        details: {
          resource: "capacity",
          reported_limits: { maximum_concurrent_inspections: 1 },
        },
        remediation: {
          action: expect.stringContaining("active IL2CPP metadata inspection"),
        },
      });
    }
  }, [
    decoding.release,
    async () => {
      await active;
    },
    async () => {
      await provider.close();
    },
  ]);
});

it.each([false, true])(
  "keeps an independent failure with shared cancellation reason: %s",
  async (sharedReason) => {
    const root = await createTestTempDirectory("rea-il2cpp-failure-cancel-");
    const path = join(root, "global-metadata.dat");
    await writeFile(path, createIl2cppMetadataFixture().bytes);
    const controller = new AbortController();
    const failure = Object.assign(
      new Error("independent scheduler I/O failure"),
      { code: "EIO" },
    );
    const provider = new Il2cppMetadataProvider(undefined, () => {
      controller.abort(sharedReason ? failure : "separate caller cancellation");
      return Promise.reject(failure);
    });
    try {
      const result = await provider.inspect(
        { path },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected the independent failure");
      expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(failure);
    } finally {
      await provider.close();
    }
  },
);

it("retains the exact empty source observation without claiming a decoded inventory", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-empty-");
  const path = join(root, "empty.dat");
  await writeFile(path, Buffer.alloc(0));
  const result = await inspectMetadata(path);
  if (result.ok) throw new Error("Expected unsupported empty metadata");
  expect(result.error.message).toContain("unrecognized-magic");
  expect(result.error.partialObservation).toMatchObject({
    operation: "observe_il2cpp_metadata_source",
    normalized_result: {
      artifact: {
        path,
        bytes: 0,
        sha256: createHash("sha256").digest("hex"),
      },
      inventory_status: "not-returned-as-complete",
    },
  });
});

it("retains the exact source when recognized magic has no complete version", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-short-prefix-");
  const path = join(root, "global-metadata.dat");
  const bytes = Buffer.alloc(7);
  bytes.writeUInt32LE(0xfab11baf, 0);
  await writeFile(path, bytes);
  const result = await inspectMetadata(path);

  if (result.ok) throw new Error("Expected truncated metadata prefix");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTargetFailureError",
    path,
    failure: {
      kind: "truncated",
      format: "il2cpp-metadata",
      detail: expect.stringMatching(
        /truncated-header:.*metadata version is unknown/u,
      ),
    },
  });
  expect(result.error.partialObservation).toMatchObject({
    operation: "observe_il2cpp_metadata_source",
    normalized_result: {
      artifact: {
        path,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      inventory_status: "not-returned-as-complete",
    },
  });
});

it("keeps the metadata source observation when the selected binary does not link", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-binary-failure-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dll");
  const fixture = createLinkedIl2cppMetadataFixture();
  await writeFile(path, fixture.bytes);
  await writeFile(binaryPath, Buffer.from("not a native image"));
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect({ path, binary_path: binaryPath });
    if (result.ok) throw new Error("Expected the binary to be refused");
    expect(result.error.partialObservation).toMatchObject({
      operation: "observe_il2cpp_metadata_source",
      normalized_result: {
        artifact: {
          path,
          sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
          bytes: fixture.bytes.length,
        },
        inventory_status: "not-returned-as-complete",
      },
    });
  } finally {
    await provider.close();
  }
});

it("accepts cancellation between binary linking batches and keeps the metadata source", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-link-cancel-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "libil2cpp.so");
  const fixture = createLinkedIl2cppMetadataFixture();
  await writeFile(path, fixture.bytes);
  await writeFile(binaryPath, createElfFixture(createIl2cppBinaryFixture()));
  // Yields taken by the metadata decode alone; later ones belong to linking.
  let decodeYields = 0;
  const counting = new Il2cppMetadataProvider(undefined, async () => {
    decodeYields++;
  });
  try {
    expect((await counting.inspect({ path })).ok).toBe(true);
  } finally {
    await counting.close();
  }
  const controller = new AbortController();
  const reason = new Error("stop linking");
  let yields = 0;
  const provider = new Il2cppMetadataProvider(undefined, async () => {
    if (++yields === decodeYields + 2) controller.abort(reason);
  });
  try {
    const result = await provider.inspect(
      { path, binary_path: binaryPath },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(yields).toBe(decodeYields + 2);
    expect(result.error.partialObservation).toMatchObject({
      operation: "observe_il2cpp_metadata_source",
      normalized_result: { artifact: { path } },
    });
  } finally {
    await provider.close();
  }
});

/** Add a compressed ELF64 .shstrtab outside the fixture's PT_LOAD. */
const withCompressedElfNames = (image: Buffer): Buffer => {
  const names = Buffer.from("\0.shstrtab\0");
  const compressionHeader = Buffer.alloc(24);
  compressionHeader.writeUInt32LE(2, 0); // ELFCOMPRESS_ZSTD
  compressionHeader.writeBigUInt64LE(BigInt(names.length), 8);
  compressionHeader.writeBigUInt64LE(1n, 16);
  const payload = Buffer.concat([compressionHeader, zstdCompressSync(names)]);
  const padding = Buffer.alloc((8 - (image.length % 8)) % 8);
  const tableOffset = image.length + padding.length;
  const table = Buffer.alloc(128);
  const namesHeader = table.subarray(64);
  namesHeader.writeUInt32LE(1, 0); // ".shstrtab" offset in names
  namesHeader.writeUInt32LE(3, 4); // SHT_STRTAB
  namesHeader.writeBigUInt64LE(0x800n, 8); // SHF_COMPRESSED
  namesHeader.writeBigUInt64LE(BigInt(tableOffset + table.length), 24);
  namesHeader.writeBigUInt64LE(BigInt(payload.length), 32);
  namesHeader.writeBigUInt64LE(1n, 48);
  const bytes = Buffer.concat([image, padding, table, payload]);
  bytes.writeBigUInt64LE(BigInt(tableOffset), 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(2, 60);
  bytes.writeUInt16LE(1, 62);
  return bytes;
};

it("retains selected source evidence when cancelled decoding compressed ELF names", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-elf-names-cancel-");
  const path = join(root, "global-metadata.dat");
  const binary_path = join(root, "libil2cpp.so");
  const metadata = createLinkedIl2cppMetadataFixture().bytes;
  const binary = withCompressedElfNames(
    createElfFixture(createIl2cppBinaryFixture()),
  );
  await Promise.all([
    writeFile(path, metadata),
    writeFile(binary_path, binary),
  ]);

  const controller = new AbortController();
  const reason = new Error("cancel while decoding ELF names");
  const decode = zstandard.decodeZstandardFramesCooperative;
  const checkpoint = vi
    .spyOn(zstandard, "decodeZstandardFramesCooperative")
    .mockImplementation((bytes, options, pause) =>
      decode(bytes, options, async () => {
        controller.abort(reason);
        await pause();
      }),
    );
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect(
      { path, binary_path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation during ELF decoding");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toMatchObject({
      operation: "observe_il2cpp_metadata_source",
      normalized_result: {
        artifact: { path },
        selected_binary: {
          path: binary_path,
          identity_status: "observed",
          bytes: binary.length,
          sha256: createHash("sha256").update(binary).digest("hex"),
        },
        inventory_status: "not-returned-as-complete",
      },
    });
    checkpoint.mockRestore();
    const retry = await provider.inspect({ path, binary_path });
    if (!retry.ok) throw retry.error;
    expect(retry.value.binary?.format).toBe("elf");
    expect(retry.value.method_addresses[0]?.address).toBe(
      `0x${FIXTURE_METHOD_ADDRESSES[0].toString(16)}`,
    );
  } finally {
    await provider.close();
  }
});

it.each([false, true])(
  "refuses unsupported generic metadata before reading an invalid ELF directory (signal=%s)",
  async (withSignal) => {
    const root = await createTestTempDirectory("rea-il2cpp-generic-layout-");
    const path = join(root, "global-metadata.dat");
    const binary_path = join(root, "libil2cpp.so");
    const metadata = createLinkedIl2cppMetadataFixture({ version: 39 }).bytes;
    const binary = withCompressedElfNames(
      createElfFixture(createIl2cppBinaryFixture()),
    );
    binary.writeBigUInt64LE(BigInt(binary.length + 8), 40);
    await Promise.all([
      writeFile(path, metadata),
      writeFile(binary_path, binary),
    ]);
    const options = withSignal
      ? { signal: new AbortController().signal }
      : undefined;
    const provider = new Il2cppMetadataProvider();
    try {
      const result = await provider.inspect(
        { path, binary_path, generic_instances: true },
        options,
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          failure: {
            detail: expect.stringContaining(
              "generic method instances are not decoded for metadata version 39",
            ),
          },
        },
      });
      const ordinary = await provider.inspect({ path, binary_path }, options);
      expect(ordinary).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisTargetFailureError",
          path: binary_path,
          failure: {
            kind: "malformed",
            format: "il2cpp-binary",
            detail: expect.stringMatching(/^malformed-container:/u),
          },
        },
      });
    } finally {
      await provider.close();
    }
  },
);

it("refuses duplicate MethodDef tokens before publishing linked Evidence or Ghidra seeds", async () => {
  const root = await createTestTempDirectory(
    "rea-il2cpp-duplicate-method-token-",
  );
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  const duplicateSeeds = join(root, "duplicate.tsv");
  const foldedSeeds = join(root, "folded.tsv");
  const fixture = createLinkedIl2cppMetadataFixture({ version: 31 });
  const duplicate = Buffer.from(fixture.bytes);
  const firstTokenAt = fixture.record("methods", 0) + 24;
  const secondTokenAt = fixture.record("methods", 1) + 24;
  duplicate.writeUInt32LE(duplicate.readUInt32LE(firstTokenAt), secondTokenAt);
  await writeFile(path, duplicate);
  await writeFile(binaryPath, createIl2cppBinaryFixture());

  const service = new Il2cppMetadataService(
    new Il2cppMetadataProvider(),
    new Il2cppGhidraSeedWriter(),
  );
  try {
    const refused = await service.inspectWithGhidraSeeds(
      { path, binary_path: binaryPath, detail: "complete" },
      { path: duplicateSeeds },
    );
    if (refused.ok)
      throw new Error("Duplicate MethodDef identity was accepted");
    // The reused row is in the metadata's own records, so the metadata alone
    // is malformed; the binary is not named.
    expect(projectAnalysisError(refused.error)).toMatchObject({
      code: "unsupported_target",
      details: {
        path,
        format: "il2cpp-metadata",
        failure_kind: "malformed",
        reason: expect.stringMatching(/^invalid-method-definition-token:/u),
      },
    });
    expect(projectAnalysisError(refused.error)).not.toHaveProperty("recovery");
    await expect(readFile(duplicateSeeds)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const foldedBinary = createIl2cppBinaryFixture();
    foldedBinary.writeBigUInt64LE(foldedBinary.readBigUInt64LE(0x308), 0x300);
    await writeFile(path, fixture.bytes);
    await writeFile(binaryPath, foldedBinary);
    const accepted = await service.inspectWithGhidraSeeds(
      { path, binary_path: binaryPath, detail: "complete" },
      { path: foldedSeeds },
    );
    if (!accepted.ok) throw accepted.error;
    const result = il2cppMetadataSchema.parse(accepted.value.normalized_result);
    expect(result.method_addresses[0]?.address).toBe(
      result.method_addresses[1]?.address,
    );
    expect(await readFile(foldedSeeds, "utf8")).toContain("# folded");
  } finally {
    await service.close();
  }
});

it("retains both observed file identities and the selected architecture when native linking fails", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-failed-pair-");
  const path = join(root, "global-metadata.dat"),
    binary_path = join(root, "GameAssembly.dylib");
  const bytes = createIl2cppBinaryFixture({ codeRegistration: false });
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
  await writeFile(binary_path, bytes);
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect({ path, binary_path });
    if (result.ok) throw new Error("Unresolved registration accepted");
    // Both files parse; neither is called malformed. The conflict lists each
    // selecting field and keeps each file's identity.
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "input_conflict",
      retryable: false,
      remediation: {
        action: expect.stringContaining("from the same build"),
      },
      details: {
        failure_kind: "conflict",
        path,
        reason: expect.stringContaining("code-registration-not-found:"),
        inputs: [
          { field: "path", path },
          { field: "binary_path", path: binary_path },
        ],
      },
    });
    expect(projectAnalysisError(result.error)).not.toHaveProperty("recovery");
    expect(result.error.partialObservation).toMatchObject({
      normalized_result: {
        artifact: {
          path,
          sha256: createHash("sha256")
            .update(createLinkedIl2cppMetadataFixture().bytes)
            .digest("hex"),
        },
        selected_binary: {
          path: binary_path,
          identity_status: "observed",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
      },
    });
  } finally {
    await provider.close();
  }
});

it.each([
  {
    architecture: "x86-64",
    name: "libil2cpp.so",
    binary: () =>
      createElfFixture(
        createIl2cppBinaryFixture({
          codeRegistration: false,
          codeReference: true,
        }),
        { machine: 62 },
      ),
    named: "RIP-relative LEA/MOV",
    absent: "ADRP+ADD",
  },
  {
    architecture: "arm64",
    name: "GameAssembly.dylib",
    binary: () =>
      createIl2cppBinaryFixture({
        codeRegistration: false,
        adrpAdd: [[0xc00, 0x500]],
      }),
    named: "ADRP+ADD",
    absent: "RIP-relative LEA/MOV",
  },
])(
  "names the $architecture instruction form behind an inferred module array",
  async ({ name, binary, named, absent }) => {
    const root = await createTestTempDirectory("rea-il2cpp-inferred-form-");
    const path = join(root, "global-metadata.dat"),
      binary_path = join(root, name);
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(binary_path, binary());
    const provider = new Il2cppMetadataProvider();
    try {
      const result = await provider.inspect({ path, binary_path });
      if (!result.ok) throw result.error;
      const inferred = result.value.limitations.filter((line) =>
        line.includes("static CodeRegistration pair was not resolved"),
      );
      expect(inferred).toHaveLength(1);
      expect(inferred[0]).toContain(named);
      expect(inferred[0]).not.toContain(absent);
    } finally {
      await provider.close();
    }
  },
);

it("states that an inferred type table's count is a run length", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-inferred-types-");
  const path = join(root, "global-metadata.dat"),
    binary_path = join(root, "GameAssembly.dylib");
  // A field typed as type 3 makes the metadata reference the whole
  // four-entry table, as real builds reference most of theirs.
  const fixture = createLinkedIl2cppMetadataFixture();
  const metadata = Buffer.from(fixture.bytes);
  metadata.writeUInt8(3, fixture.section("fields").offset + 4);
  await writeFile(path, metadata);
  await writeFile(
    binary_path,
    createIl2cppBinaryFixture({
      metadataRegistration: false,
      adrpAdd: [[0xc20, 0x900]],
    }),
  );
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect({ path, binary_path });
    if (!result.ok) throw result.error;
    expect(result.value.binary).toMatchObject({
      types_field: null,
      types_count: 4,
      code_gen_modules_field: expect.any(String),
    });
    const inferred = result.value.limitations.filter((line) =>
      line.includes(
        "No static MetadataRegistration had the type-definition counts",
      ),
    );
    expect(inferred).toHaveLength(1);
    expect(inferred[0]).toContain("ADRP+ADD");
    expect(
      result.value.limitations.some((line) =>
        line.includes("static CodeRegistration pair was not resolved"),
      ),
    ).toBe(false);
  } finally {
    await provider.close();
  }
});

it("reports generic method instances only when generic_instances is set", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-provider-generic-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  await writeFile(
    path,
    createIl2cppMetadataFixture({ version: 31, genericOwners: true }).bytes,
  );
  await writeFile(
    binaryPath,
    createIl2cppBinaryFixture({ genericMethods: {} }),
  );
  const provider = new Il2cppMetadataProvider();
  try {
    const plain = await provider.inspect({ path, binary_path: binaryPath });
    if (!plain.ok) throw plain.error;
    // Not requested is unknown, not an empty table.
    expect(plain.value.generic_method_instances).toBeNull();
    expect(plain.value.binary?.generic_methods).toBeNull();
    const result = await provider.inspect({
      path,
      binary_path: binaryPath,
      generic_instances: true,
    });
    if (!result.ok) throw result.error;
    expect(result.value.binary?.generic_methods).toEqual({
      generic_method_pointers_field: "0x1000005a8",
      generic_method_pointers_count: 3,
      generic_method_table: "0x100000bc0",
      generic_method_table_count: 3,
      generic_method_table_stride: 16,
      method_specs_count: 3,
      generic_insts_count: 2,
      issues: [],
    });
    expect(result.value.generic_method_instances).toEqual(
      FIXTURE_GENERIC_INSTANCES,
    );
  } finally {
    await provider.close();
  }
});

it("names the metadata, not the binary, when linking reads a malformed metadata name", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-link-metadata-name-");
  const path = join(root, "global-metadata.dat"),
    binaryPath = join(root, "GameAssembly.dylib");
  const fixture = createLinkedIl2cppMetadataFixture({ version: 39 });
  // One generic parameter whose name index points past the string table;
  // only native linking reads it, through a field typed as that parameter.
  const parameterAt = fixture.bytes.length;
  const metadata = Buffer.concat([fixture.bytes, Buffer.alloc(13)]);
  metadata.writeInt32LE(fixture.section("strings").size, parameterAt + 1);
  metadata.writeInt32LE(parameterAt, 8 + 12 * 12);
  metadata.writeInt32LE(13, 8 + 12 * 12 + 4);
  metadata.writeInt32LE(1, 8 + 12 * 12 + 8);
  metadata.writeUInt8(3, fixture.section("fields").offset + 4);
  const binary = Buffer.from(createIl2cppBinaryFixture());
  binary.writeBigUInt64LE(0n, 0x980 + 48);
  binary.writeUInt32LE(0x13 << 16, 0x980 + 48 + 8);
  await writeFile(path, metadata);
  await writeFile(binaryPath, binary);
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect({ path, binary_path: binaryPath });
    if (result.ok) throw new Error("Expected the metadata name to be refused");
    expect(result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      path,
      failure: {
        kind: "malformed",
        format: "il2cpp-metadata",
        detail: expect.stringMatching(/^invalid-string:/u),
      },
    });

    const corrected = Buffer.from(metadata);
    corrected.writeInt32LE(
      fixture.stringOffset("Player") - fixture.section("strings").offset,
      parameterAt + 1,
    );
    await writeFile(path, corrected);
    expect((await provider.inspect({ path, binary_path: binaryPath })).ok).toBe(
      true,
    );
  } finally {
    await provider.close();
  }
});

it("refuses generic rows that exceed the report budget and keeps the requested pair", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-generic-budget-");
  const path = join(root, "global-metadata.dat");
  const binary_path = join(root, "GameAssembly.dylib");
  await writeFile(
    path,
    createIl2cppMetadataFixture({ version: 31, genericOwners: true }).bytes,
  );
  await writeFile(
    binary_path,
    createIl2cppBinaryFixture({ genericMethods: {} }),
  );
  // Budget the exact plain link: it fits, and the generic rows cannot.
  const plain = new Il2cppMetadataProvider();
  let limit: number;
  try {
    const linked = await plain.inspect({ path, binary_path });
    if (!linked.ok) throw linked.error;
    limit = Buffer.byteLength(JSON.stringify(linked.value)) + 64;
  } finally {
    await plain.close();
  }
  const provider = new Il2cppMetadataProvider(limit);
  try {
    expect((await provider.inspect({ path, binary_path })).ok).toBe(true);
    const result = await provider.inspect({
      path,
      binary_path,
      generic_instances: true,
    });
    if (result.ok) throw new Error("Expected report allowance refusal");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(result.error.partialObservation).toMatchObject({
      operation: "observe_il2cpp_metadata_source",
      parameters: { binary_path, generic_instances: true },
      normalized_result: { selected_binary: { path: binary_path } },
    });
  } finally {
    await provider.close();
  }
});

it("bounds the ELF pointer index by the caller's max_native_index_bytes", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-index-budget-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "libil2cpp.so");
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
  await writeFile(binaryPath, createElfFixture(createIl2cppBinaryFixture()));
  const provider = new Il2cppMetadataProvider();
  try {
    // One 2 KiB reservation admits a single relocated address; the fixture
    // relocates several, so the selected allowance stops linking.
    const refused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_index_bytes: 2048,
    });
    if (refused.ok) throw new Error("Expected the pointer index refusal");
    expect(refused.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(refused.error).toMatchObject({
      resource: "memory",
      retryable: false,
      fixedAllowance: undefined,
      reportedLimits: {
        boundary: "virtual-pointer-index-bytes",
        maximum: 2048,
      },
      limit: {
        control_kind: "parameter",
        parameter: "max_native_index_bytes",
        effective_value: 2048,
        unit: "bytes",
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        default_value: 1024 * 1024 * 1024,
        applies_at: "next_call",
      },
    });
    // The same complete pair links once the caller raises the allowance,
    // and the default admits it without any selection.
    expect(
      (
        await provider.inspect({
          path,
          binary_path: binaryPath,
          max_native_index_bytes: 1024 * 1024,
        })
      ).ok,
    ).toBe(true);
    expect((await provider.inspect({ path, binary_path: binaryPath })).ok).toBe(
      true,
    );
  } finally {
    await provider.close();
  }
});

it("refuses max_native_index_bytes without binary_path", () => {
  const parsed = inspectIl2cppMetadataInputSchema.safeParse({
    path: "/tmp/global-metadata.dat",
    max_native_index_bytes: 4096,
  });
  expect(parsed.success).toBe(false);
  expect(parsed.error?.issues).toEqual([
    expect.objectContaining({ path: ["max_native_index_bytes"] }),
  ]);
});

it("reports the exceeded native-link maximum in the public refusal", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-link-limit-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
  // 80 copies of the two-slot module array exceed the 64 candidate arrays
  // the fallback search compares; x86-64 makes that fallback run.
  const base = createIl2cppBinaryFixture({
    codeRegistration: false,
    codeReference: true,
  });
  const crafted = Buffer.concat([
    base,
    ...Array.from({ length: 80 }, () => base.subarray(0x500, 0x510)),
  ]);
  crafted.writeBigUInt64LE(BigInt(crafted.length), 64);
  crafted.writeBigUInt64LE(BigInt(crafted.length), 80);
  crafted.writeUInt32LE(0x01000007, 4);
  crafted.writeUInt32LE(3, 8);
  await writeFile(binaryPath, crafted);
  const provider = new Il2cppMetadataProvider();
  try {
    const result = await provider.inspect({ path, binary_path: binaryPath });
    if (result.ok) throw new Error("Expected the link budget refusal");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(result.error).toMatchObject({
      resource: "capacity",
      fixedAllowance: undefined,
      reportedLimits: {
        boundary: "module-array-candidates",
        maximum: 64,
      },
      limit: {
        control_kind: "parameter",
        parameter: "max_module_array_candidates",
        effective_value: 64,
        unit: "count",
        minimum: 1,
        maximum: 4_096,
        default_value: 64,
        applies_at: "next_call",
      },
    });
    const raised = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_module_array_candidates: 256,
    });
    expect(raised.ok).toBe(true);
  } finally {
    await provider.close();
  }
});

it("enforces per-call max_file_bytes, max_output_bytes, max_binary_bytes, max_structure_bytes, max_native_type_text_bytes and max_native_candidates", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-per-call-budgets-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  const metadataBytes = createLinkedIl2cppMetadataFixture().bytes;
  const binaryBytes = createIl2cppBinaryFixture();
  await writeFile(path, metadataBytes);
  await writeFile(binaryPath, binaryBytes);
  const provider = new Il2cppMetadataProvider();
  try {
    const fileRefused = await provider.inspect({ path, max_file_bytes: 16 });
    if (fileRefused.ok) throw new Error("Expected max_file_bytes refusal");
    expect(fileRefused.error).toMatchObject({
      resource: "file-size",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_file_bytes",
        effective_value: 16,
        required_value: metadataBytes.length,
        unit: "bytes",
        default_value: 256 * 1024 * 1024,
      },
    });

    const outputRefused = await provider.inspect({
      path,
      max_output_bytes: 256,
    });
    if (outputRefused.ok) throw new Error("Expected max_output_bytes refusal");
    expect(outputRefused.error).toMatchObject({
      resource: "memory",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_output_bytes",
        effective_value: 256,
        unit: "bytes",
        default_value: 64 * 1024 * 1024,
      },
    });

    const binaryRefused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_binary_bytes: 16,
    });
    if (binaryRefused.ok) throw new Error("Expected max_binary_bytes refusal");
    expect(binaryRefused.error).toMatchObject({
      resource: "file-size",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_binary_bytes",
        effective_value: 16,
        required_value: binaryBytes.length,
        unit: "bytes",
        default_value: 1024 * 1024 * 1024,
      },
    });

    const structureRefused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_structure_bytes: 64,
    });
    if (structureRefused.ok)
      throw new Error("Expected max_structure_bytes refusal");
    expect(structureRefused.error).toMatchObject({
      resource: "memory",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_structure_bytes",
        effective_value: 64,
        unit: "bytes",
        default_value: 16 * 1024 * 1024,
      },
    });

    const typeTextRefused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_type_text_bytes: 1,
    });
    if (typeTextRefused.ok)
      throw new Error("Expected max_native_type_text_bytes refusal");
    expect(typeTextRefused.error).toMatchObject({
      resource: "memory",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_native_type_text_bytes",
        effective_value: 1,
        unit: "bytes",
        default_value: 64 * 1024 * 1024,
      },
    });

    const candidatesRefused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_candidates: 1,
    });
    if (candidatesRefused.ok)
      throw new Error("Expected max_native_candidates refusal");
    expect(candidatesRefused.error).toMatchObject({
      resource: "capacity",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_native_candidates",
        effective_value: 1,
        unit: "count",
        default_value: 65_536,
      },
    });

    const recovered = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_file_bytes: metadataBytes.length,
      max_output_bytes: 1024 * 1024,
      max_binary_bytes: binaryBytes.length,
      max_structure_bytes: 4096,
      max_native_type_text_bytes: 4096,
      max_native_candidates: 128,
    });
    expect(recovered.ok).toBe(true);
  } finally {
    await provider.close();
  }
});

it("applies max_structure_bytes to ELF PT_DYNAMIC and max_native_candidates to ELF unresolved relocation overlays", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-elf-budgets-");
  const path = join(root, "global-metadata.dat");
  const dynamicElfPath = join(root, "dynamic.so");
  const unresolvedElfPath = join(root, "unresolved.so");
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);

  const buildMinimalAarch64Elf = (
    dynamicEntries: readonly (readonly [bigint, bigint])[],
    extraPayload: Buffer = Buffer.alloc(0),
    dynamicSizeOverride?: number,
  ): Buffer => {
    const phoff = 64;
    const phnum = 2;
    const dynOff = 0x100;
    const dynSize = dynamicSizeOverride ?? (dynamicEntries.length + 1) * 16;
    const payloadOff =
      dynOff + Math.max(dynSize, (dynamicEntries.length + 1) * 16);
    const total = payloadOff + extraPayload.length;
    const elf = Buffer.alloc(total);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
    elf.writeUInt16LE(3, 16); // ET_DYN
    elf.writeUInt16LE(183, 18); // EM_AARCH64
    elf.writeUInt32LE(1, 20);
    elf.writeBigUInt64LE(BigInt(phoff), 32);
    elf.writeUInt16LE(64, 52);
    elf.writeUInt16LE(56, 54);
    elf.writeUInt16LE(phnum, 56);
    // PT_LOAD covering whole file at VA 0x10000
    elf.writeUInt32LE(1, phoff);
    elf.writeUInt32LE(5, phoff + 4);
    elf.writeBigUInt64LE(0n, phoff + 8);
    elf.writeBigUInt64LE(0x10000n, phoff + 16);
    elf.writeBigUInt64LE(0x10000n, phoff + 24);
    elf.writeBigUInt64LE(BigInt(total), phoff + 32);
    elf.writeBigUInt64LE(BigInt(total), phoff + 40);
    elf.writeBigUInt64LE(0x1000n, phoff + 48);
    // PT_DYNAMIC
    const dynPh = phoff + 56;
    elf.writeUInt32LE(2, dynPh);
    elf.writeUInt32LE(6, dynPh + 4);
    elf.writeBigUInt64LE(BigInt(dynOff), dynPh + 8);
    elf.writeBigUInt64LE(0x10000n + BigInt(dynOff), dynPh + 16);
    elf.writeBigUInt64LE(0x10000n + BigInt(dynOff), dynPh + 24);
    elf.writeBigUInt64LE(BigInt(dynSize), dynPh + 32);
    elf.writeBigUInt64LE(BigInt(dynSize), dynPh + 40);
    elf.writeBigUInt64LE(8n, dynPh + 48);
    for (let i = 0; i < dynamicEntries.length; i++) {
      const [tag, val] = dynamicEntries[i]!;
      elf.writeBigInt64LE(tag, dynOff + i * 16);
      elf.writeBigUInt64LE(val, dynOff + i * 16 + 8);
    }
    extraPayload.copy(elf, payloadOff);
    return elf;
  };

  // PT_DYNAMIC size 512 bytes exceeds max_structure_bytes: 256 (phdr table is 112 bytes).
  await writeFile(
    dynamicElfPath,
    buildMinimalAarch64Elf([], Buffer.alloc(0), 512),
  );

  // 4 unresolved R_AARCH64_GLOB_DAT (type 1025) RELA entries exceed max_native_candidates: 2.
  const relaEntries = Buffer.alloc(4 * 24);
  for (let i = 0; i < 4; i++) {
    relaEntries.writeBigUInt64LE(0x10000n + BigInt(i * 8), i * 24);
    relaEntries.writeBigUInt64LE((1n << 32n) | 1025n, i * 24 + 8);
    relaEntries.writeBigInt64LE(0n, i * 24 + 16);
  }
  const relaDyn = [
    [7n, 0x10000n + 0x100n + 64n], // DT_RELA
    [8n, BigInt(relaEntries.length)], // DT_RELASZ
    [9n, 24n], // DT_RELAENT
  ] as const;
  await writeFile(
    unresolvedElfPath,
    buildMinimalAarch64Elf(relaDyn, relaEntries),
  );

  const provider = new Il2cppMetadataProvider();
  try {
    const dynRefused = await provider.inspect({
      path,
      binary_path: dynamicElfPath,
      max_structure_bytes: 256,
    });
    if (dynRefused.ok)
      throw new Error("Expected PT_DYNAMIC max_structure_bytes refusal");
    expect(dynRefused.error).toMatchObject({
      resource: "memory",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_structure_bytes",
        effective_value: 256,
        unit: "bytes",
      },
    });
    const dynAdmitted = await provider.inspect({
      path,
      binary_path: dynamicElfPath,
      max_structure_bytes: 1024,
    });
    expect(dynAdmitted.ok).toBe(false);
    if (!dynAdmitted.ok) {
      expect(dynAdmitted.error).not.toBeInstanceOf(
        AnalysisResourceConstraintError,
      );
    }

    const overlayRefused = await provider.inspect({
      path,
      binary_path: unresolvedElfPath,
      max_native_candidates: 2,
    });
    if (overlayRefused.ok)
      throw new Error(
        "Expected ELF unresolved overlay max_native_candidates refusal",
      );
    expect(overlayRefused.error).toMatchObject({
      resource: "capacity",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_native_candidates",
        effective_value: 2,
        unit: "count",
      },
    });
    const overlayAdmitted = await provider.inspect({
      path,
      binary_path: unresolvedElfPath,
      max_native_candidates: 256,
    });
    expect(overlayAdmitted.ok).toBe(false);
    if (!overlayAdmitted.ok) {
      expect(overlayAdmitted.error).not.toBeInstanceOf(
        AnalysisResourceConstraintError,
      );
    }
  } finally {
    await provider.close();
  }
});

it("reports max_native_candidates when unresolvedPointerMatcher exhausts its budget on Mach-O partial binds", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-partial-bind-budget-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  const metadata = createLinkedIl2cppMetadataFixture();
  await writeFile(path, metadata.bytes);

  // Append 50 extra copies of "Assembly-CSharp.dll\0" (52 total name addresses
  // including original Assembly-CSharp.dll + mscorlib.dll) spaced by 273 (0x111)
  // bytes so every byte lane varies, plus 5 aligned partial-bind slots at
  // distinct byte overlaps (-3, +1, +2, +3, +4) without touching +8 (methodCount = 3).
  // Setting raw slot bytes to 0xffffffffffffffff avoids accidental matches when raised.
  const base = createIl2cppBinaryFixture();
  const stride = 273;
  const extraNamesLen = Math.ceil((50 * stride) / 8) * 8;
  const extraNames = Buffer.alloc(extraNamesLen);
  for (let i = 0; i < 50; i++)
    extraNames.write("Assembly-CSharp.dll\0", i * stride, "utf8");
  const partialSlots = Buffer.alloc(5 * 32);
  const slotOffsets: number[] = [];
  const baseSlotsStart = base.length + extraNamesLen + 8;
  const relativeOverlaps = [-3, 1, 2, 3, 4];
  for (let i = 0; i < relativeOverlaps.length; i++) {
    partialSlots.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, i * 32);
    partialSlots.writeUInt32LE(3, i * 32 + 8);
    slotOffsets.push(baseSlotsStart + i * 32 + relativeOverlaps[i]!);
  }
  const uleb = (value: number): number[] => {
    const out: number[] = [];
    let remaining = value;
    do {
      const byte = remaining & 0x7f;
      remaining >>>= 7;
      out.push(byte | (remaining === 0 ? 0 : 0x80));
    } while (remaining !== 0);
    return out;
  };
  const streamParts: Buffer[] = [
    Buffer.from([0x3e, 0x40]),
    Buffer.from("_FixtureMethod\0", "utf8"),
    Buffer.from([0x52]), // BIND_TYPE_TEXT_ABSOLUTE32 (4-byte partial slot overlap)
  ];
  for (const offset of slotOffsets) {
    streamParts.push(Buffer.from([0x70, ...uleb(offset), 0x90]));
  }
  streamParts.push(Buffer.from([0x00]));
  const stream = Buffer.concat(streamParts);
  const crafted = Buffer.concat([
    base,
    extraNames,
    Buffer.alloc(8),
    partialSlots,
    stream,
  ]);
  const streamOffset = baseSlotsStart + partialSlots.length;
  // Widen segment vmsize/filesize and attach LC_DYLD_INFO_ONLY at offset 104.
  crafted.writeBigUInt64LE(BigInt(crafted.length), 64);
  crafted.writeBigUInt64LE(BigInt(crafted.length), 80);
  crafted.writeUInt32LE(2, 16);
  crafted.writeUInt32LE(120, 20);
  crafted.writeUInt32LE(0x80000022, 104);
  crafted.writeUInt32LE(48, 108);
  crafted.writeUInt32LE(streamOffset, 120);
  crafted.writeUInt32LE(stream.length, 124);
  crafted.writeUInt32LE(7, 88);
  crafted.writeUInt32LE(7, 92);
  await writeFile(binaryPath, crafted);

  const provider = new Il2cppMetadataProvider();
  try {
    // 51 name addresses pass nameAddresses (<= 55), giving matcher cap 8 * 55 = 440 entries.
    // 5 distinct masks * (51 keys + 51 counts) = 510 entries > 440 -> typed max_native_candidates refusal.
    const refused = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_candidates: 55,
    });
    if (refused.ok)
      throw new Error(
        "Expected unresolvedPointerMatcher max_native_candidates refusal",
      );
    expect(refused.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(refused.error).toMatchObject({
      resource: "capacity",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_native_candidates",
        effective_value: 55,
        unit: "count",
      },
    });
    const raised = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_candidates: 256,
    });
    expect(raised.ok).toBe(true);
  } finally {
    await provider.close();
  }
});

it("applies max_native_type_text_bytes to generic method instance naming", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-generic-text-budget-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dylib");
  await writeFile(
    path,
    createIl2cppMetadataFixture({ version: 31, genericOwners: true }).bytes,
  );
  await writeFile(
    binaryPath,
    createIl2cppBinaryFixture({ genericMethods: {} }),
  );
  const provider = new Il2cppMetadataProvider();
  try {
    // Plain linking fits within 48 UTF-8 bytes of rendered type text, while
    // generic method instance naming exceeds it and recovers once raised.
    const plain = await provider.inspect({
      path,
      binary_path: binaryPath,
      max_native_type_text_bytes: 48,
    });
    expect(plain.ok).toBe(true);

    const genericRefused = await provider.inspect({
      path,
      binary_path: binaryPath,
      generic_instances: true,
      max_native_type_text_bytes: 48,
    });
    if (genericRefused.ok)
      throw new Error(
        "Expected generic method naming max_native_type_text_bytes refusal",
      );
    expect(genericRefused.error).toBeInstanceOf(
      AnalysisResourceConstraintError,
    );
    expect(genericRefused.error).toMatchObject({
      resource: "memory",
      fixedAllowance: undefined,
      limit: {
        control_kind: "parameter",
        parameter: "max_native_type_text_bytes",
        effective_value: 48,
        unit: "bytes",
        maximum: 64 * 1024 * 1024,
        default_value: 64 * 1024 * 1024,
      },
    });

    const genericRecovered = await provider.inspect({
      path,
      binary_path: binaryPath,
      generic_instances: true,
      max_native_type_text_bytes: 4096,
    });
    expect(genericRecovered.ok).toBe(true);
  } finally {
    await provider.close();
  }
});

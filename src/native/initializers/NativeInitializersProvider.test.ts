import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";

import { aps2Table } from "../../../tests/fixtures/elfAndroidPacked.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { DEFAULT_NATIVE_STRUCTURE_BYTES } from "../../domain/binaryContainer.js";
import { inspectNativeInitializersInputSchema } from "../../domain/native/nativeInitializers.js";
import { NativeInitializersProvider } from "./NativeInitializersProvider.js";
import {
  elf64PieInitializers,
  elfMips64RelocatableInitializer,
} from "./NativeInitializers.fixture.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const writeDynamicTable = async (
  extra: number,
  backed = true,
): Promise<string> => {
  const path = join(
    await createTestTempDirectory("rea-native-init-dynamic-"),
    "library.so",
  );
  const size = DEFAULT_NATIVE_STRUCTURE_BYTES + extra;
  const bytes = elf64PieInitializers();
  bytes.writeBigUInt64LE(BigInt(size), 120 + 32);
  bytes.writeBigUInt64LE(BigInt(size), 120 + 40);
  await writeFile(path, bytes);
  if (backed && 0x300 + size > bytes.length) await truncate(path, 0x300 + size);
  return path;
};

it.each([true, false])(
  "reports MIPS64 initializer uncertainty only when relocations are present (relocated=%s)",
  async (relocated) => {
    const dir = await createTestTempDirectory("rea-native-init-mips64-");
    const path = join(dir, "initializer.o");
    const bytes = elfMips64RelocatableInitializer(relocated);
    await writeFile(path, bytes);
    const provider = closedAfterTest(new NativeInitializersProvider());
    const result = await provider.inspect(
      inspectNativeInitializersInputSchema.parse({ path }),
    );
    if (!result.ok) throw result.error;
    expect(result.value.artifact).toMatchObject({
      path,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
    });
    expect(result.value.coverage.status).toBe(
      relocated ? "unknown" : "complete",
    );
    expect(result.value.entries).toEqual([
      expect.objectContaining({
        kind: "init_array",
        slot_file_offset: 0x88,
        value_va: relocated ? null : "0xfeed",
        value_file_offset: null,
        resolution: relocated ? "unresolved" : "raw",
        symbol: null,
      }),
    ]);
  },
);

it.each([
  { name: "short partial row", extra: 33 - DEFAULT_NATIVE_STRUCTURE_BYTES },
  { name: "oversized unbacked declaration", extra: 16, backed: false },
  { name: "oversized backed partial row", extra: 1 },
])(
  "refuses PT_DYNAMIC as malformed before its size budget: $name",
  async ({ extra, backed }) => {
    const path = await writeDynamicTable(extra, backed);
    const provider = closedAfterTest(new NativeInitializersProvider());
    expect(
      await provider.inspect(
        inspectNativeInitializersInputSchema.parse({ path }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        failure: { kind: "malformed" },
      },
    });
  },
);

it("reads whole PT_DYNAMIC rows over the default budget once the caller raises it", async () => {
  const path = await writeDynamicTable(16);
  const provider = closedAfterTest(new NativeInitializersProvider());
  expect(
    await provider.inspect(
      inspectNativeInitializersInputSchema.parse({ path }),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        boundary: "max_structure_bytes",
        maximum: DEFAULT_NATIVE_STRUCTURE_BYTES,
      },
      limit: {
        parameter: "max_structure_bytes",
        effective_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
        applies_at: "next_call",
      },
    },
  });
  const read = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({
      path,
      max_structure_bytes: DEFAULT_NATIVE_STRUCTURE_BYTES * 2,
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.coverage.total_entries).toBe(7);
});

const elf64WithAndroidPackedRela = (packed: Buffer): Buffer => {
  const file = Buffer.alloc(Math.max(0x600, 0x300 + packed.length));
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  file.writeUInt16LE(3, 16);
  file.writeUInt16LE(62, 18);
  file.writeUInt32LE(1, 20);
  file.writeBigUInt64LE(64n, 32);
  file.writeUInt16LE(64, 52);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(2, 56);

  file.writeUInt32LE(1, 64);
  file.writeUInt32LE(7, 68);
  file.writeBigUInt64LE(0n, 72);
  file.writeBigUInt64LE(0n, 80);
  file.writeBigUInt64LE(0n, 88);
  file.writeBigUInt64LE(BigInt(file.length), 96);
  file.writeBigUInt64LE(BigInt(file.length), 104);
  file.writeBigUInt64LE(1n, 112);

  const dynOffset = 0x200;
  file.writeUInt32LE(2, 120);
  file.writeUInt32LE(6, 124);
  file.writeBigUInt64LE(BigInt(dynOffset), 128);
  file.writeBigUInt64LE(BigInt(dynOffset), 136);
  file.writeBigUInt64LE(BigInt(dynOffset), 144);
  file.writeBigUInt64LE(96n, 152);
  file.writeBigUInt64LE(96n, 160);
  file.writeBigUInt64LE(1n, 168);

  const dynEntries: readonly [bigint, bigint][] = [
    [25n, 0x180n], // DT_INIT_ARRAY
    [27n, 8n], // DT_INIT_ARRAYSZ
    [0x60000011n, 0x300n], // DT_ANDROID_RELA
    [0x60000012n, BigInt(packed.length)], // DT_ANDROID_RELASZ
    [0n, 0n], // DT_NULL
  ];
  for (const [index, [tag, value]] of dynEntries.entries()) {
    const at = dynOffset + index * 16;
    file.writeBigInt64LE(tag, at);
    file.writeBigUInt64LE(value, at + 8);
  }
  packed.copy(file, 0x300);
  return file;
};

it("bounds Android APS2 packed relocation tables with max_structure_bytes and reports details.limit", async () => {
  const dir = await createTestTempDirectory("rea-native-init-aps2-");
  const target = join(dir, "aps2.so");
  const packed = aps2Table([100, 0x180 - 8, 100, 15, 8, 8, 0x100]);
  await writeFile(target, elf64WithAndroidPackedRela(packed));
  const provider = closedAfterTest(new NativeInitializersProvider());
  const refused = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({
      path: target,
      max_structure_bytes: 1024,
    }),
  );
  if (refused.ok) throw new Error("Expected a max_structure_bytes refusal");
  if (!(refused.error instanceof AnalysisResourceConstraintError))
    throw refused.error;
  expect(refused.error).toMatchObject({
    reportedLimits: {
      boundary: "max_structure_bytes",
      maximum: 1024,
    },
    limit: {
      control_kind: "parameter",
      parameter: "max_structure_bytes",
      effective_value: 1024,
      default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
      maximum: 512 * 1024 * 1024,
      applies_at: "next_call",
    },
  });
  expect(refused.error.fixedAllowance).toBeUndefined();

  const admitted = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({
      path: target,
      max_structure_bytes: 4096,
    }),
  );
  if (!admitted.ok) throw admitted.error;
  expect(admitted.value.entries).toHaveLength(1);
  expect(admitted.value.entries[0]?.value_va).toBe("0x100");

  const badPath = join(dir, "non-aps2.so");
  await writeFile(
    badPath,
    elf64WithAndroidPackedRela(Buffer.alloc(2048, 0x58)),
  );
  const malformed = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({
      path: badPath,
      max_structure_bytes: 1024,
    }),
  );
  if (!malformed.ok) throw malformed.error;
  expect(malformed.value.status).toBe("incomplete");
  expect(
    malformed.value.limitations.some((line) =>
      line.includes("lacks an APS2 header"),
    ),
  ).toBe(true);

  const largePath = join(dir, "aps2-large.so");
  const largeCount = 700_000;
  const largePacked = aps2Table([
    largeCount,
    0x180 - 8,
    1,
    15,
    8,
    8,
    0x100,
    1,
    3,
    0x10,
    0,
    largeCount - 2,
    3,
    0,
    0,
  ]);
  await writeFile(largePath, elf64WithAndroidPackedRela(largePacked));
  const defaultRefused = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({ path: largePath }),
  );
  if (defaultRefused.ok)
    throw new Error("Expected default 16 MiB max_structure_bytes refusal");
  if (!(defaultRefused.error instanceof AnalysisResourceConstraintError))
    throw defaultRefused.error;
  expect(defaultRefused.error).toMatchObject({
    reportedLimits: {
      boundary: "max_structure_bytes",
      maximum: DEFAULT_NATIVE_STRUCTURE_BYTES,
      required: largeCount * 24,
    },
    limit: {
      control_kind: "parameter",
      parameter: "max_structure_bytes",
      effective_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
      default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
      maximum: 512 * 1024 * 1024,
      applies_at: "next_call",
    },
  });
  expect(defaultRefused.error.fixedAllowance).toBeUndefined();

  const raisedAdmitted = await provider.inspect(
    inspectNativeInitializersInputSchema.parse({
      path: largePath,
      max_structure_bytes: 32 * 1024 * 1024,
    }),
  );
  if (!raisedAdmitted.ok) throw raisedAdmitted.error;
  expect(raisedAdmitted.value.entries).toHaveLength(1);
  expect(raisedAdmitted.value.entries[0]?.value_va).toBe("0x100");
});

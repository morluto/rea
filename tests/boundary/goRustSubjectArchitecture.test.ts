import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GoBinaryService } from "../../src/application/go/GoBinaryService.js";
import { RustBinaryService } from "../../src/application/rust/RustBinaryService.js";
import { elf } from "../../src/domain/binaryTarget.fixture.js";
import { GoBinaryProvider } from "../../src/go/GoBinaryProvider.js";
import { RustBinaryProvider } from "../../src/rust/RustBinaryProvider.js";
import { AnalysisOutputError } from "../../src/domain/analysisErrorCore.js";
import type { MachoSliceArchitecture } from "../../src/domain/apple/machoTargetSelection.js";
import { createGoBinaryFixture } from "../fixtures/go/image.js";
import {
  createRustImage,
  createRustWasmModule,
} from "../fixtures/rust/image.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../fixtures/universalMacho.js";

it.each([
  [1, 1, 20, "ppc", "powerpc"],
  [1, 2, 20, "ppc", "powerpc"],
  [1, 1, 3, "386", "x86"],
  [2, 1, 62, "amd64", "x86_64"],
  [2, 2, 21, "ppc64", null],
] as const)(
  "preserves ELF class%d byte-order%d machine%d in Go and Rust subjects",
  async (bits, endian, machine, local, canonical) => {
    const root = await createTestTempDirectory("rea-metadata-subject-");
    const path = join(root, "header.elf");
    const bytes = elf(bits, endian, machine);
    await writeFile(path, bytes);
    for (const service of [
      new GoBinaryService(new GoBinaryProvider()),
      new RustBinaryService(new RustBinaryProvider()),
    ]) {
      const result = await service.inspect({ path });
      if (!result.ok) throw result.error;
      expect(result.value.subject).toMatchObject({
        identity: {
          architecture: canonical,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
      expect(result.value.normalized_result).toMatchObject({
        architecture: local,
        bits: bits === 1 ? 32 : 64,
        byte_order: endian === 1 ? "little" : "big",
      });
    }
  },
);

it("keeps arm64_32, PE and WebAssembly identities in Rust subjects", async () => {
  const root = await createTestTempDirectory("rea-rust-subject-");
  const watch = createRustImage({
    format: "macho",
    omitSection: true,
    includeRustc: false,
  });
  watch.writeUInt32LE(0x0200000c, 4);
  const provider = new RustBinaryProvider();
  const service = new RustBinaryService(provider);
  const inspect = async (name: string, bytes: Buffer) => {
    const path = join(root, name);
    await writeFile(path, bytes);
    const result = await service.inspect({ path });
    if (!result.ok) throw result.error;
    return result.value;
  };
  expect(await inspect("watchos", watch)).toMatchObject({
    subject: { identity: { format: "mach-o", architecture: "arm64_32" } },
    normalized_result: {
      architecture: "arm64_32",
      bits: 64,
      auditable_metadata: null,
      rustc_commit: null,
    },
  });
  expect(
    await inspect("module.dll", createRustImage({ format: "pe" })),
  ).toMatchObject({ subject: { identity: { format: "pe" } } });
  expect(await inspect("module.wasm", createRustWasmModule())).toMatchObject({
    subject: { identity: { format: "file", architecture: null } },
    normalized_result: {
      format: "wasm",
      architecture: "wasm",
      bits: null,
      byte_order: "little",
    },
  });
  await provider.close();
});

it("refuses a Go or Rust report whose slice does not answer the requested architecture", async () => {
  const root = await createTestTempDirectory("rea-metadata-slice-");
  const write = async (name: string, bytes: Buffer) => {
    const path = join(root, name);
    await writeFile(path, bytes);
    return path;
  };
  const universal = (thin: Buffer) =>
    universalMacho([
      { bytes: thin, cpuType: CPU_X86_64, cpuSubtype: 3 },
      { bytes: thin, cpuType: CPU_ARM64, cpuSubtype: 0 },
      { bytes: thin, cpuType: CPU_ARM64, cpuSubtype: 0x80000002 },
    ]).bytes;
  const go = new GoBinaryProvider();
  const rust = new RustBinaryProvider();
  const targets = [
    {
      path: await write(
        "universal-go",
        universal(createGoBinaryFixture({ format: "macho" }).bytes),
      ),
      service: (read: MachoSliceArchitecture) =>
        new GoBinaryService({
          identity: go.identity,
          close: () => go.close(),
          inspect: (input, options) =>
            go.inspect({ ...input, architecture: read }, options),
        }),
    },
    {
      path: await write(
        "universal-rust",
        universal(createRustImage({ format: "macho", includeRustc: true })),
      ),
      service: (read: MachoSliceArchitecture) =>
        new RustBinaryService({
          identity: rust.identity,
          close: () => rust.close(),
          inspect: (input, options) =>
            rust.inspect({ ...input, architecture: read }, options),
        }),
    },
  ];
  for (const { path, service } of targets) {
    for (const [requested, read, accepted] of [
      ["arm64e", "arm64e", true],
      ["arm64e", "arm64", false],
      ["x86_64", "arm64", false],
    ] as const) {
      const result = await service(read).inspect({
        path,
        architecture: requested,
      });
      expect(
        result.ok ? true : result.error,
        `${path} ${requested} read as ${read}`,
      ).toEqual(accepted ? true : expect.any(AnalysisOutputError));
    }
  }
  await go.close();
  await rust.close();
});

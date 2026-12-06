import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { requireLaneToolchain } from "./fixture-toolchain.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A stand-in command that prints `banner` for any arguments. */
const command = async (directory: string, name: string, banner: string) => {
  const path = join(directory, name);
  await writeFile(
    path,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(`${banner}\n`)});\n`,
  );
  await chmod(path, 0o700);
  return path;
};

/**
 * A stand-in Clang that compiles (`-c`) only for `--target=riscv32-unknown-elf`
 * when `riscv` is true, and otherwise refuses that target as a host-only Clang
 * does. Any other invocation, such as `--version`, succeeds.
 */
const riscvCompiler = async (directory: string, name: string, riscv = true) => {
  const path = join(directory, name);
  await writeFile(
    path,
    `#!${process.execPath}
const args = process.argv.slice(2);
const compiles = args.includes("--target=riscv32-unknown-elf") && args.includes("-c");
if (compiles && !${String(riscv)}) {
  process.stderr.write("error: unable to create target\\n");
  process.exit(1);
}
process.stdout.write(compiles ? "" : "clang version 19\\n");
`,
  );
  await chmod(path, 0o700);
  return path;
};

/** The refusal's lines that name `selected` (a `VARIABLE=command` pair). */
const refusalFor = async (lane: string, selected: string) => {
  const refusal = await requireLaneToolchain(lane).catch(
    (cause: unknown) => cause,
  );
  expect(refusal).toBeInstanceOf(Error);
  expect((refusal as Error).message).toMatch(/^Missing prerequisite\b/u);
  return (refusal as Error).message
    .split("\n")
    .filter((line) => line.includes(selected));
};

const mipsBinutils = async (directory: string, target: string) => {
  vi.stubEnv(
    "REA_MIPS_AS",
    await command(
      directory,
      "as",
      `GNU assembler (GNU Binutils) 2.44\nThis assembler was configured for a target of \`${target}'.`,
    ),
  );
  vi.stubEnv(
    "REA_MIPS_LD",
    await command(
      directory,
      "ld",
      `GNU ld (GNU Binutils) 2.44\n  Supported emulations:\n   ${target.startsWith("mips") ? "elf32btsmip" : "elf_x86_64"}`,
    ),
  );
  vi.stubEnv("REA_MIPS_READELF", await command(directory, "readelf", "x"));
};

it.skipIf(process.platform === "win32")(
  "names each missing fixture command, its variable and the observed reason",
  async () => {
    const directory = await createTestTempDirectory("rea-fixture-toolchain-");
    const clang = join(directory, "missing-clang");
    const readelf = await command(directory, "readelf", "LLVM readelf 19");
    vi.stubEnv("REA_PPC_CLANG", clang);
    vi.stubEnv("REA_PPC_READELF", readelf);

    const [compiler] = await refusalFor("ppc", `REA_PPC_CLANG=${clang}`);
    expect(compiler).toContain("powerpc-unknown-linux-gnu");
    expect(compiler).toContain("command not found");
    const [reader] = await refusalFor("ppc", `REA_PPC_READELF=${readelf}`);
    expect(reader).toContain("LLVM readelf 19");
  },
);

it.skipIf(process.platform === "win32")(
  "admits MIPS binutils configured for MIPS and refuses host-native ones",
  async () => {
    const directory = await createTestTempDirectory("rea-fixture-toolchain-");
    await mipsBinutils(directory, "mips-linux-gnu");
    await expect(requireLaneToolchain("mips-shared")).resolves.toBeUndefined();

    const native = await createTestTempDirectory("rea-fixture-toolchain-");
    await mipsBinutils(native, "x86_64-linux-gnu");
    expect(
      await refusalFor("mips-shared", `REA_MIPS_AS=${join(native, "as")}`),
    ).toHaveLength(1);
    expect(
      await refusalFor("mips-shared", `REA_MIPS_LD=${join(native, "ld")}`),
    ).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "admits LoongArch GNU target triplets with or without a vendor",
  async () => {
    const directory = await createTestTempDirectory("rea-fixture-toolchain-");
    vi.stubEnv(
      "REA_LOONGARCH_READELF",
      await command(directory, "readelf", "GNU readelf 2.43"),
    );
    for (const target of [
      "loongarch64-linux-gnu",
      "loongarch64-unknown-linux-gnu",
    ]) {
      vi.stubEnv("REA_LOONGARCH_GCC", await command(directory, target, target));
      await expect(requireLaneToolchain("loongarch")).resolves.toBeUndefined();
    }

    const host = await command(directory, "host-gcc", "x86_64-linux-gnu");
    vi.stubEnv("REA_LOONGARCH_GCC", host);
    const [compiler] = await refusalFor(
      "loongarch",
      `REA_LOONGARCH_GCC=${host}`,
    );
    expect(compiler).toContain("x86_64-linux-gnu");
  },
);

it.skipIf(process.platform === "win32")(
  "checks the ESP lanes' RISC-V Clang and ld.lld through the shared variables",
  async () => {
    const directory = await createTestTempDirectory("rea-fixture-toolchain-");
    vi.stubEnv("REA_RISCV_CLANG", await riscvCompiler(directory, "clang"));
    vi.stubEnv("REA_RISCV_LLD", await command(directory, "ld.lld", "LLD 19"));
    await expect(requireLaneToolchain("esp")).resolves.toBeUndefined();

    // A Clang that answers --version but cannot generate RISC-V code.
    const host = await riscvCompiler(directory, "host-clang", false);
    vi.stubEnv("REA_RISCV_CLANG", host);
    const [compiler] = await refusalFor("esp", `REA_RISCV_CLANG=${host}`);
    expect(compiler).toContain("riscv32-unknown-elf");
    expect(compiler).toContain("unable to create target");

    vi.stubEnv("REA_RISCV_CLANG", await riscvCompiler(directory, "clang"));
    const linker = join(directory, "missing-ld.lld");
    vi.stubEnv("REA_RISCV_LLD", linker);
    const [missing] = await refusalFor("esp", `REA_RISCV_LLD=${linker}`);
    expect(missing).toContain("command not found");
  },
);

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FIXTURE_TOOLS, fixtureCommand } from "./fixture-toolchain.mjs";

const execute = promisify(execFile);

const MIPS_ISA_FLAGS = {
  mips1: 0x00000000,
  mips2: 0x10000000,
  mips32: 0x50000000,
  mips32r2: 0x70000000,
};

export async function buildMipsFixture(
  directory,
  byteOrder,
  floatAbi = "hard",
  options = {},
  run = execute,
) {
  if (byteOrder !== "little" && byteOrder !== "big")
    throw new Error("MIPS fixture byte order must be little or big");
  if (floatAbi !== "hard" && floatAbi !== "soft")
    throw new Error("MIPS fixture float ABI must be hard or soft");
  const recordlessAbi = options.recordlessAbi;
  const legacy = recordlessAbi !== undefined;
  const isa = options.isa ?? (legacy ? "mips32" : "mips32r2");
  const isaFlags = MIPS_ISA_FLAGS[isa];
  if (isaFlags === undefined) throw new Error(`Unknown MIPS ISA ${isa}`);
  const soft = floatAbi === "soft";
  const target = byteOrder === "little" ? "mipsel-linux-gnu" : "mips-linux-gnu";
  const source = fileURLToPath(new URL("../c/mips.c", import.meta.url));
  const softSource = fileURLToPath(
    new URL("../c/mips-soft-float.c", import.meta.url),
  );
  const probe = fileURLToPath(new URL("./mips-probe.S", import.meta.url));
  const path = join(
    directory,
    `${target}${soft ? "-soft-float" : ""}${legacy ? `-recordless-${recordlessAbi}-${isa}` : ""}.elf`,
  );
  const args = [
    `--target=${target}`,
    `-march=${isa}`,
    "-mabi=32",
    ...(soft ? ["-msoft-float"] : []),
    ...(recordlessAbi === "o32"
      ? ["-mabicalls", "-fPIC"]
      : ["-mno-abicalls", "-fno-pic"]),
    "-fuse-ld=lld",
    "-nostdlib",
    "-static",
    "-O0",
    "-g",
    "-Wl,-e,rea_mips_entry",
    "-Wl,--build-id=none",
    source,
    ...(soft ? [softSource] : []),
    probe,
    "-o",
    path,
  ];
  const compiled = await compileMipsFixture(
    path,
    byteOrder,
    2,
    args,
    {
      expectedFlags: isaFlags + (recordlessAbi === "o32" ? 0x1007 : 0x1001),
    },
    run,
  );
  let attested = compiled;
  if (legacy) {
    const raw = await readFile(path);
    const write32 = (offset, value) =>
      byteOrder === "little"
        ? raw.writeUInt32LE(value, offset)
        : raw.writeUInt32BE(value, offset);
    const read16 = (offset) =>
      byteOrder === "little"
        ? raw.readUInt16LE(offset)
        : raw.readUInt16BE(offset);
    const read32 = (offset) =>
      byteOrder === "little"
        ? raw.readUInt32LE(offset)
        : raw.readUInt32BE(offset);
    const flags = read32(36);
    if (recordlessAbi === "unspecified") write32(36, flags & ~0x0000f000);
    const programOffset = read32(28);
    const programCount = read16(44);
    if (read16(42) !== 32)
      throw new Error("Legacy fixture has non-standard program headers");
    for (let index = 0; index < programCount; index += 1) {
      const offset = programOffset + index * 32;
      if (read32(offset) === 0x70000003) write32(offset, 0);
    }
    const sectionOffset = read32(32);
    const sectionCount = read16(48);
    if (read16(46) !== 40)
      throw new Error("Legacy fixture has non-standard section headers");
    for (let index = 0; index < sectionCount; index += 1) {
      const offset = sectionOffset + index * 40;
      if (read32(offset + 4) === 0x7000002a) write32(offset + 4, 1);
    }
    const stringTableIndex = read16(50);
    const stringTableOffset =
      stringTableIndex < sectionCount
        ? read32(sectionOffset + stringTableIndex * 40 + 16)
        : -1;
    const named =
      stringTableOffset === -1
        ? -1
        : raw.indexOf(
            Buffer.from(".MIPS.abiflags", "ascii"),
            stringTableOffset,
          );
    if (named === -1)
      throw new Error("Legacy fixture lacks the expected ABI section name");
    raw.write("x.rea.no.flags", named, "ascii");
    await writeFile(path, raw);
    const patched = await readFile(path);
    const patchedFlags =
      byteOrder === "little"
        ? patched.readUInt32LE(36)
        : patched.readUInt32BE(36);
    if (
      patchedFlags !==
      isaFlags + (recordlessAbi === "unspecified" ? 1 : 0x1007)
    )
      throw new Error(
        "Legacy fixture did not end with the recordless o32 declaration",
      );
    attested = {
      ...compiled,
      flags: patchedFlags,
      sha256: createHash("sha256").update(patched).digest("hex"),
    };
  }
  return {
    ...attested,
    legacy,
    isa,
    float_abi: floatAbi,
    source_sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
    ...(soft
      ? {
          soft_source_sha256: createHash("sha256")
            .update(await readFile(softSource))
            .digest("hex"),
        }
      : {}),
    probe_sha256: createHash("sha256")
      .update(await readFile(probe))
      .digest("hex"),
  };
}

export async function buildMipsRelocatableFixture(
  directory,
  byteOrder,
  kernelModule = false,
  run = execute,
) {
  if (byteOrder !== "little" && byteOrder !== "big")
    throw new Error("MIPS fixture byte order must be little or big");
  const target = byteOrder === "little" ? "mipsel-linux-gnu" : "mips-linux-gnu";
  const source = fileURLToPath(
    new URL("../c/mips-relocatable.c", import.meta.url),
  );
  const path = join(directory, `${target}${kernelModule ? "-module" : ""}.o`);
  const args = [
    `--target=${target}`,
    "-march=mips32r2",
    "-mabi=32",
    ...(kernelModule ? ["-msoft-float", "-mlong-calls"] : []),
    "-mno-abicalls",
    "-fno-pic",
    "-G0",
    "-fno-builtin",
    "-O1",
    "-c",
    source,
    "-o",
    path,
  ];
  return {
    ...(await compileMipsFixture(path, byteOrder, 1, args, {}, run)),
    float_abi: kernelModule ? "soft" : "hard",
    kernel_module_options: kernelModule,
    source_sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  };
}

export async function buildMipsSharedFixture(
  directory,
  byteOrder,
  softFloat = false,
  run = execute,
  positionIndependentExecutable = false,
) {
  if (byteOrder !== "little" && byteOrder !== "big")
    throw new Error("MIPS fixture byte order must be little or big");
  const target = byteOrder === "little" ? "mipsel-linux-gnu" : "mips-linux-gnu";
  const source = fileURLToPath(new URL("../c/mips-shared.c", import.meta.url));
  const stem = join(directory, `${target}${softFloat ? "-soft-float" : ""}`);
  const path = `${stem}${positionIndependentExecutable ? ".pie" : ".so"}`;
  const common = [
    `--target=${target}`,
    "-march=mips32r2",
    "-mabi=32",
    ...(softFloat ? ["-msoft-float"] : []),
    "-mno-relax-pic-calls",
    "-nostdlib",
    "-fuse-ld=lld",
    "-O1",
    "-Wl,--build-id=none",
    "-Wl,--no-rosegment",
  ];
  const imported = `${stem}.import.so`;
  if (positionIndependentExecutable)
    await run(
      fixtureCommand(FIXTURE_TOOLS.mipsClang),
      [
        ...common,
        "-fPIC",
        "-shared",
        "-Wl,-soname,librea-import.so",
        fileURLToPath(new URL("../c/mips-shared-import.c", import.meta.url)),
        "-o",
        imported,
      ],
      { timeout: 60000 },
    );
  const args = [
    ...common,
    ...(positionIndependentExecutable
      ? [
          "-DREA_MIPS_SO_PIE",
          "-fPIE",
          "-pie",
          "-Wl,-e,rea_mips_so_entry",
          "-Wl,--dynamic-linker=/lib/ld.so.1",
          imported,
        ]
      : ["-fPIC", "-shared"]),
    source,
    "-o",
    path,
  ];
  return {
    ...(await compileMipsFixture(
      path,
      byteOrder,
      3,
      args,
      { expectedFlags: 0x70001007 },
      run,
    )),
    float_abi: softFloat ? "soft" : "hard",
    source_sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  };
}

async function compileMipsFixture(
  path,
  byteOrder,
  objectType,
  args,
  options = {},
  run = execute,
) {
  const compiler = fixtureCommand(FIXTURE_TOOLS.mipsClang);
  const version = await run(compiler, ["--version"], { timeout: 10000 });
  await run(compiler, args, { timeout: 60000 });
  const bytes = await readFile(path);
  const read16 =
    byteOrder === "little"
      ? bytes.readUInt16LE.bind(bytes)
      : bytes.readUInt16BE.bind(bytes);
  const read32 =
    byteOrder === "little"
      ? bytes.readUInt32LE.bind(bytes)
      : bytes.readUInt32BE.bind(bytes);
  if (
    bytes.length < 52 ||
    bytes.toString("hex", 0, 4) !== "7f454c46" ||
    bytes[4] !== 1 ||
    bytes[5] !== (byteOrder === "little" ? 1 : 2) ||
    read16(16) !== objectType ||
    read16(18) !== 8 ||
    read32(36) !== (options.expectedFlags ?? 0x70001001)
  )
    throw new Error(
      "Compiler did not produce the declared ELF32/o32/MIPS32r2 fixture",
    );
  return {
    path,
    byte_order: byteOrder,
    flags: read32(36),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    compiler: version.stdout.trim(),
    arguments: args,
  };
}

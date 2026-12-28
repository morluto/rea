import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { importVerifierSource } from "../../../scripts/lib/verifier-source-loader.mjs";

export async function buildArmCompatibilityFixtures(directory, commands) {
  const compiler = process.env.REA_ARM_CLANG ?? "clang";
  const source = fileURLToPath(
    new URL("../c/arm-compatibility.c", import.meta.url),
  );
  const fixtures = [];
  for (const [name, flags, type, hasInterpreter, options] of [
    [
      "armhf-pie",
      0x05000400,
      3,
      true,
      [
        "--target=arm-linux-gnueabihf",
        "-march=armv7-a+fp",
        "-mfpu=vfpv3",
        "-mfloat-abi=hard",
        "-fPIE",
        "-pie",
        "-Wl,--dynamic-linker=/lib/ld-linux-armhf.so.3",
      ],
    ],
    [
      "armel-exec",
      0x05000200,
      2,
      false,
      [
        "--target=arm-linux-gnueabi",
        "-march=armv5te",
        "-mfloat-abi=soft",
        "-fno-pic",
        "-static",
      ],
    ],
    [
      "armel-v5tej-pie",
      0x05000200,
      3,
      true,
      [
        "--target=arm-linux-gnueabi",
        "-mcpu=arm926ej-s",
        "-DREA_ARM_V5TEJ",
        "-mfloat-abi=soft",
        "-fPIE",
        "-pie",
        "-Wl,--dynamic-linker=/lib/ld-linux.so.3",
      ],
    ],
    [
      "armv7a-softfp-divide-pie",
      0x05000200,
      3,
      true,
      [
        "--target=arm-linux-gnueabi",
        "-mcpu=cortex-a7",
        "-mfpu=vfpv4",
        "-mfloat-abi=softfp",
        "-DREA_ARM_HARDWARE_DIVIDE",
        "-fPIE",
        "-pie",
        "-Wl,--dynamic-linker=/lib/ld-linux.so.3",
      ],
    ],
    [
      "armel-v5tej-shared",
      0x05000200,
      3,
      false,
      [
        "--target=arm-linux-gnueabi",
        "-mcpu=arm926ej-s",
        "-DREA_ARM_V5TEJ",
        "-mfloat-abi=soft",
        "-fPIC",
        "-shared",
      ],
    ],
    [
      "armv7a-softfp-shared",
      0x05000200,
      3,
      false,
      [
        "--target=arm-linux-gnueabi",
        "-mcpu=cortex-a7",
        "-mfpu=vfpv4",
        "-mfloat-abi=softfp",
        "-fPIC",
        "-shared",
      ],
    ],
    [
      "armhf-shared",
      0x05000400,
      3,
      false,
      [
        "--target=arm-linux-gnueabihf",
        "-march=armv7-a+fp",
        "-mfpu=vfpv3",
        "-mfloat-abi=hard",
        "-fPIC",
        "-shared",
      ],
    ],
    [
      "armhf-divide-exec",
      0x05000400,
      2,
      false,
      [
        "--target=arm-linux-gnueabihf",
        "-mcpu=cortex-a7",
        "-mfpu=vfpv4",
        "-mfloat-abi=hard",
        "-DREA_ARM_HARDWARE_DIVIDE",
        "-fno-pic",
        "-static",
      ],
    ],
  ]) {
    const path = join(directory, name + ".elf");
    await commands.exec(
      compiler,
      [
        ...options,
        "-fuse-ld=lld",
        "-nostdlib",
        "-O0",
        "-g",
        ...(options.includes("-shared")
          ? []
          : ["-Wl,-e,rea_arm_compatibility"]),
        "-Wl,--build-id=none",
        source,
        "-o",
        path,
      ],
      { timeout: 60000 },
    );
    fixtures.push({
      name,
      path,
      flags,
      type,
      hasInterpreter,
      hardwareDivide: options.includes("-DREA_ARM_HARDWARE_DIVIDE"),
    });
  }
  const legacy = await readFile(join(directory, "armel-exec.elf"));
  const flags = 0x04000000;
  legacy.writeUInt32LE(flags, 36);
  const path = join(directory, "eabi4-exec.elf");
  await writeFile(path, legacy);
  fixtures.push({
    name: "eabi4-exec",
    path,
    flags,
    type: 2,
    hasInterpreter: false,
    hardwareDivide: false,
  });
  const unlabeledFloatFlags = 0x05000000;
  const baseFloatSource = fileURLToPath(
    new URL("../c/arm-base-float.c", import.meta.url),
  );
  for (const [name, type, options] of [
    ["armv7-base-float-object", 1, ["-fno-pic", "-c"]],
    [
      "armv7-base-float-optimized-object",
      1,
      ["-fno-pic", "-c", "-O2", "-mfpu=vfpv3-d16"],
    ],
    ["armv7-base-float-stripped-object", 1, ["-fno-pic", "-c", "-O2", "-g0"]],
    ["armv7-base-float-exec", 2, ["-fno-pic", "-static", "-fuse-ld=lld"]],
    ["armv7-base-float-shared", 3, ["-fPIC", "-shared", "-fuse-ld=lld"]],
  ]) {
    const path = join(directory, name + ".elf");
    await commands.exec(
      compiler,
      [
        "--target=arm-linux-gnueabi",
        "-march=armv7-a+fp",
        "-mfpu=vfpv3",
        "-mfloat-abi=softfp",
        "-nostdlib",
        "-O0",
        "-g",
        ...options,
        baseFloatSource,
        "-o",
        path,
      ],
      { timeout: 60000 },
    );
    const image = await readFile(path);
    image.writeUInt32LE(unlabeledFloatFlags, 36);
    await writeFile(path, image);
    fixtures.push({
      name,
      path,
      flags: unlabeledFloatFlags,
      type,
      hasInterpreter: false,
      baseFloat: true,
    });
  }
  return fixtures;
}

export async function buildArmFixture(directory, commands) {
  if (typeof commands?.exec !== "function")
    throw new TypeError("ARM fixture builds require an owned command runner");
  const compiler = process.env.REA_ARM_CLANG ?? "clang";
  const target = "arm-linux-gnueabihf";
  const source = fileURLToPath(new URL("../c/arm.c", import.meta.url));
  const probe = fileURLToPath(new URL("./arm-probe.S", import.meta.url));
  const path = join(directory, `${target}.elf`);
  const args = [
    `--target=${target}`,
    "-march=armv7-a+fp",
    "-mfpu=vfpv3",
    "-mfloat-abi=hard",
    "-fno-pic",
    "-fuse-ld=lld",
    "-nostdlib",
    "-static",
    "-O0",
    "-g",
    "-Wl,-e,rea_arm_entry",
    "-Wl,--build-id=none",
    source,
    probe,
    "-o",
    path,
  ];
  const version = await commands.exec(compiler, ["--version"], {
    timeout: 10000,
  });
  await commands.exec(compiler, args, { timeout: 60000 });
  const bytes = await readFile(path);
  const { BinaryReader } = await importVerifierSource(
    new URL("../../../src/domain/binaryContainer.ts", import.meta.url).href,
    import.meta.url,
  );
  const reader = new BinaryReader(bytes, true, "elf");
  const flags = reader.u32(36);
  if (
    bytes.length < 52 ||
    bytes.toString("hex", 0, 4) !== "7f454c46" ||
    bytes[4] !== 1 ||
    bytes[5] !== 1 ||
    reader.u16(16) !== 2 ||
    reader.u16(18) !== 40 ||
    (flags & 0xff000000) !== 0x05000000 ||
    (flags & 0x400) === 0
  )
    throw new Error(
      "Compiler did not produce the declared ELF32/LE/ET_EXEC/EABI5/hard-float armhf fixture",
    );
  return {
    path,
    flags,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    source_sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
    probe_sha256: createHash("sha256")
      .update(await readFile(probe))
      .digest("hex"),
    compiler: version.stdout.trim(),
    arguments: args,
  };
}

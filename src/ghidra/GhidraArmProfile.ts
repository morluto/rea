import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type {
  ArmElfMetadata,
  BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";

const ET_EXEC = 2;
const ET_DYN = 3;
const EABI_VERSION_MASK = 0xff000000;
const EF_ARM_EABI_VER4 = 0x04000000;
const EF_ARM_EABI_VER5 = 0x05000000;
const EF_ARM_BE8 = 0x00800000;
const EF_ARM_ABI_FLOAT_SOFT = 0x00000200;
const EF_ARM_ABI_FLOAT_HARD = 0x00000400;

const ARM_CPU_ARCH_V5TE = 4;
const ARM_CPU_ARCH_V5TEJ = 5;
const ARM_CPU_ARCH_V7 = 10;
const ARM_CPU_ARCH_PROFILE_A = "A";
const pinnedLane = "elf32-exec-le-eabi5-v7-pinned";
const headerSelectedLane = "elf32-le-header-selected";
const TAG_DIV_USE = 44;
const TAG_T2EE_USE = 66;
const TAG_VIRTUALIZATION_USE = 68;
const VIRTUALIZATION_TRUSTZONE_AND_HYPERVISOR = 3;

const ARM_CPU_ARCH_PROFILE_NAMES: Readonly<Record<string, string>> = {
  R: "the Realtime profile",
  M: "the Microcontroller profile",
  [String.fromCharCode(0)]: "the Not Applicable profile",
};

const armCpuArchProfileName = (profile: string | null | undefined): string =>
  profile == null
    ? "no Tag_CPU_arch_profile"
    : (ARM_CPU_ARCH_PROFILE_NAMES[profile] ?? `profile "${profile}"`);

const ARM_CPU_ARCH_NAMES: Readonly<Record<number, string>> = {
  0: "pre-v4",
  1: "v4",
  2: "v4T",
  3: "v5T",
  4: "v5TE",
  5: "v5TEJ",
  6: "v6",
  7: "v6KZ",
  8: "v6T2",
  9: "v6K",
  10: "v7",
  11: "v6-M",
  12: "v6S-M",
  13: "v7E-M",
  14: "v8-A",
  15: "v8-R",
  16: "v8-M Baseline",
  17: "v8-M Mainline",
  18: "v8.1-A",
  19: "v8.2-A",
  20: "v8.3-A",
  21: "v8.1-M Mainline",
  22: "v9-A",
};

const armCpuArchName = (value: number): string =>
  ARM_CPU_ARCH_NAMES[value] ?? `an unknown architecture (${value})`;

const isArmElf = (target: BinaryTarget) =>
  target.kind === "executable" &&
  target.format === "elf" &&
  target.architecture === "arm";

const isArmv5teDeclaration = ({
  cpuArch,
  cpuArchProfile,
}: ArmElfMetadata): boolean =>
  (cpuArch === ARM_CPU_ARCH_V5TE || cpuArch === ARM_CPU_ARCH_V5TEJ) &&
  (cpuArchProfile == null || cpuArchProfile === "\u0000");

const isArmv7aDeclaration = ({
  cpuArch,
  cpuArchProfile,
}: ArmElfMetadata): boolean =>
  cpuArch === ARM_CPU_ARCH_V7 && cpuArchProfile === ARM_CPU_ARCH_PROFILE_A;

export const isGhidraArmSoftFloatTarget = (target: BinaryTarget): boolean =>
  isArmElf(target) &&
  target.arm !== undefined &&
  (target.arm.flags & EF_ARM_ABI_FLOAT_SOFT) !== 0;

const selectArmLane = (
  metadata: ArmElfMetadata,
): Result<typeof pinnedLane | typeof headerSelectedLane, string> => {
  if (metadata.elfClass !== 32)
    return err(
      "This Ghidra ARM lane supports ELF32 only; ELF64 AArch64 images use the separately verified arm64 lane.",
    );
  if (metadata.byteOrder !== "little")
    return err(
      "This Ghidra ARM lane supports little-endian images only; big-endian armeb and mixed-endian targets need separate verification.",
    );
  const fixedAddress = metadata.type === ET_EXEC;
  if (
    !fixedAddress &&
    !(metadata.type === ET_DYN && metadata.hasInterpreter === true)
  )
    return err(
      "This Ghidra ARM lane supports ET_EXEC and ET_DYN with PT_INTERP; shared images without PT_INTERP and relocatable objects need separate load verification.",
    );
  if ((metadata.flags & EF_ARM_BE8) !== 0)
    return err(
      "EF_ARM_BE8 mixed-endian images need separate verification in this Ghidra lane.",
    );
  if ((metadata.limitations?.length ?? 0) > 0)
    return err(
      "This Ghidra ARM lane requires completely inspected .ARM.attributes declarations: " +
        (metadata.limitations ?? []).join(" "),
    );
  const eabiVersion = metadata.flags & EABI_VERSION_MASK;
  const softFloat = (metadata.flags & EF_ARM_ABI_FLOAT_SOFT) !== 0;
  const hardFloat = (metadata.flags & EF_ARM_ABI_FLOAT_HARD) !== 0;
  if (softFloat && hardFloat)
    return err(
      "Conflicting EF_ARM_ABI_FLOAT_SOFT and EF_ARM_ABI_FLOAT_HARD declarations do not establish a calling convention.",
    );
  const armv7a = isArmv7aDeclaration(metadata);
  const compatibility =
    (fixedAddress && eabiVersion === EF_ARM_EABI_VER4) ||
    (eabiVersion === EF_ARM_EABI_VER5 &&
      softFloat &&
      (isArmv5teDeclaration(metadata) || armv7a));
  if (!compatibility) {
    if (eabiVersion !== EF_ARM_EABI_VER5)
      return err(
        "This Ghidra ARM lane requires EABI5 or an EABI4 ET_EXEC image; other ABI and load combinations need separate verification.",
      );
    if (softFloat)
      return err(
        "EF_ARM_ABI_FLOAT_SOFT is supported for ARMv5TE, ARMv5TEJ and ARMv7-A images; other soft-float targets need separate verification.",
      );
    if (!hardFloat)
      return err(
        "This Ghidra ARM lane requires EF_ARM_ABI_FLOAT_HARD; images with an unspecified float convention need their own verified build.",
      );
    if (metadata.cpuArch === undefined || metadata.cpuArch === null)
      return err(
        "This Ghidra ARM lane requires .ARM.attributes declaring Tag_CPU_arch v7; an image without a readable declaration cannot establish the verified ISA, and the ELF header alone does not identify the CPU architecture.",
      );
    if (metadata.cpuArch !== ARM_CPU_ARCH_V7)
      return err(
        `This Ghidra ARM lane admits Tag_CPU_arch v7 only, and this image declares ${armCpuArchName(metadata.cpuArch)}; that ISA needs its own verified build before admission.`,
      );
    if (metadata.cpuArchProfile !== ARM_CPU_ARCH_PROFILE_A)
      return err(
        `This Ghidra ARM lane admits the ARMv7 Application profile only, and this image declares ${armCpuArchProfileName(metadata.cpuArchProfile)}; the verified build covers armv7-a.`,
      );
  }
  const verifiedExtensions = armv7a && eabiVersion === EF_ARM_EABI_VER5;
  const extension = metadata.extensions?.find(
    ({ tag, value }) =>
      (tag === TAG_T2EE_USE && value !== 0) ||
      (tag === TAG_DIV_USE && value === 2 && !verifiedExtensions) ||
      (tag === TAG_VIRTUALIZATION_USE &&
        value !== 0 &&
        !(
          verifiedExtensions && value <= VIRTUALIZATION_TRUSTZONE_AND_HYPERVISOR
        )),
  );
  if (extension !== undefined)
    return err(
      `Ghidra ARM analysis requires separate verification for ThumbEE, and for hardware divide and virtualization extensions outside EABI5 ARMv7-A. This image declares ${extension.tag === TAG_DIV_USE ? "Tag_DIV_use" : extension.tag === TAG_T2EE_USE ? "Tag_T2EE_use" : "Tag_Virtualization_use"}=${extension.value}.`,
    );
  return ok(fixedAddress && !compatibility ? pinnedLane : headerSelectedLane);
};

export const ghidraArmUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (!isArmElf(target)) return null;
  const metadata = target.arm;
  if (metadata === undefined)
    return "ARM analysis requires ELF header metadata; a family name alone does not select an ISA or ABI.";
  const selected = selectArmLane(metadata);
  return selected.ok ? null : selected.error;
};

export const ghidraArmLanguageOverride = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined => {
  if (!isArmElf(target) || target.arm === undefined) return undefined;
  const selected = selectArmLane(target.arm);
  return selected.ok && selected.value === pinnedLane
    ? { languageId: "ARM:LE:32:v7", compilerSpecId: "default" }
    : undefined;
};

export const ghidraArmProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => {
  if (!isArmElf(target) || target.arm === undefined) return {};
  const selected = selectArmLane(target.arm);
  return {
    arm_elf: {
      elf_class: target.arm.elfClass,
      byte_order: target.arm.byteOrder,
      type: target.arm.type,
      flags: target.arm.flags,
      ...(target.arm.type === ET_DYN && target.arm.hasInterpreter === true
        ? { has_interpreter: true }
        : {}),
      cpu_arch: target.arm.cpuArch ?? null,
      cpu_arch_name:
        target.arm.cpuArch == null ? null : armCpuArchName(target.arm.cpuArch),
      cpu_arch_profile: target.arm.cpuArchProfile ?? null,
      float_abi:
        (target.arm.flags & EF_ARM_ABI_FLOAT_HARD) !== 0
          ? "hard"
          : (target.arm.flags & EF_ARM_ABI_FLOAT_SOFT) !== 0
            ? "soft"
            : "unspecified",
    },
    ...(selected.ok ? { arm_support_lane: selected.value } : {}),
  };
};

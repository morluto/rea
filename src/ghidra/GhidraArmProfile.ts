import {
  GHIDRA_VARIANT_LANGUAGES,
  GHIDRA_VARIANT_LIMITATIONS,
  ghidraVariantProcessorLabels,
} from "./GhidraRawBinaryLanguage.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import {
  ARM_ATTRIBUTE_TAG as tagId,
  type ArmElfMetadata,
  type BinaryTarget,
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
const ARM_CPU_ARCH_V7 = 10;
const ARM_CPU_ARCH_PROFILE_A = "A";
const pinnedLane = "elf32-exec-le-eabi5-v7-pinned";
const headerSelectedLane = "elf32-le-header-selected";
export const GHIDRA_ARMV7_M_LANE = "elf32-exec-le-eabi5-v7-m-pinned";

const ARM_CPU_ARCH_PROFILE_NAMES: Readonly<Record<string, string>> = {
  [ARM_CPU_ARCH_PROFILE_A]: 'the Application profile ("A")',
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

const selectMicrocontrollerLane = (
  metadata: ArmElfMetadata,
): Result<typeof GHIDRA_ARMV7_M_LANE, string> => {
  if (metadata.hasInterpreter === true)
    return err(
      "ARMv7-M ELF analysis requires a standalone executable without PT_INTERP.",
    );
  if (metadata.flags !== (EF_ARM_EABI_VER5 | EF_ARM_ABI_FLOAT_SOFT))
    return err(
      `The ARMv7-M Microcontroller profile requires EABI5 with only EF_ARM_ABI_FLOAT_SOFT (0x05000200). This image declares 0x${metadata.flags.toString(16)}.`,
    );
  if (metadata.declaredEntry === undefined)
    return err("ARMv7-M ELF analysis requires the original ELF entry field.");
  const facts = metadata.extensions ?? [];
  if (
    facts.some(
      ({ tag, value }) =>
        (tag === tagId.armIsaUse && value !== 0) ||
        (tag === tagId.thumbIsaUse && value !== 2) ||
        (tag === tagId.fpArch && value !== 0) ||
        (tag === tagId.advancedSimdArch && value !== 0) ||
        (tag === tagId.vfpArgs && value !== 0),
    )
  )
    return err(
      "ARMv7-M ELF analysis requires Thumb-2 without ARM, floating-point or SIMD instructions or VFP argument passing.",
    );
  if (facts.some(({ tag }) => tag === tagId.noDefaults))
    return err("ARMv7-M ELF analysis requires AEABI defaults to be available.");
  const armUse = facts.filter(({ tag }) => tag === tagId.armIsaUse);
  if (armUse.length && !armUse.some(({ scope }) => scope === "file"))
    return err(
      "ARMv7-M ELF analysis cannot infer ARM instruction use from a section or symbol alone.",
    );
  if (
    !facts.some(
      ({ tag, scope }) => tag === tagId.thumbIsaUse && scope === "file",
    )
  )
    return err(
      "ARMv7-M ELF analysis requires an explicit Thumb declaration at file scope.",
    );
  if (
    facts.some(
      ({ tag }) =>
        tag === tagId.divUse ||
        tag === tagId.t2eeUse ||
        tag === tagId.virtualizationUse,
    )
  )
    return err(
      "ARMv7-M ELF analysis does not cover additional ISA declarations.",
    );
  return ok(GHIDRA_ARMV7_M_LANE);
};

const selectArmLane = (
  metadata: ArmElfMetadata,
): Result<
  typeof pinnedLane | typeof headerSelectedLane | typeof GHIDRA_ARMV7_M_LANE,
  string
> => {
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
  if (
    fixedAddress &&
    eabiVersion === EF_ARM_EABI_VER5 &&
    metadata.cpuArch === ARM_CPU_ARCH_V7 &&
    metadata.cpuArchProfile === "M"
  ) {
    return selectMicrocontrollerLane(metadata);
  }
  const softFloatV5TE =
    fixedAddress &&
    eabiVersion === EF_ARM_EABI_VER5 &&
    softFloat &&
    metadata.cpuArch === ARM_CPU_ARCH_V5TE;
  if (
    softFloatV5TE &&
    metadata.cpuArchProfile != null &&
    metadata.cpuArchProfile !== "\u0000"
  )
    return err(
      `This soft-float ARMv5TE ET_EXEC declares ${armCpuArchProfileName(metadata.cpuArchProfile)}. REA can import it with Ghidra only when Tag_CPU_arch_profile is absent or Not Applicable (NUL). Check the ELF attributes against the intended build.`,
    );
  const compatibility =
    (fixedAddress && eabiVersion === EF_ARM_EABI_VER4) || softFloatV5TE;
  if (!compatibility) {
    if (eabiVersion !== EF_ARM_EABI_VER5)
      return err(
        "This Ghidra ARM lane requires EABI5 or an EABI4 ET_EXEC image; other ABI and load combinations need separate verification.",
      );
    if (softFloat)
      return err(
        `EF_ARM_ABI_FLOAT_SOFT requires ARMv5TE or standalone ARMv7-M ET_EXEC. This image declares ${metadata.cpuArch == null ? "no Tag_CPU_arch" : armCpuArchName(metadata.cpuArch)} and ${armCpuArchProfileName(metadata.cpuArchProfile)}.`,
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
  const extension = metadata.extensions?.find(
    ({ tag, value }) =>
      (tag === tagId.divUse && value === 2) ||
      (tag === tagId.t2eeUse && value !== 0) ||
      (tag === tagId.virtualizationUse && value !== 0),
  );
  if (extension !== undefined)
    return err(
      `Ghidra ARM analysis requires separate verification for hardware divide, ThumbEE, and virtualization extensions. This image declares ${extension.tag === tagId.divUse ? "Tag_DIV_use" : extension.tag === tagId.t2eeUse ? "Tag_T2EE_use" : "Tag_Virtualization_use"}=${extension.value}.`,
    );
  return ok(fixedAddress && !compatibility ? pinnedLane : headerSelectedLane);
};

export const ghidraArmElfVariant = (target: BinaryTarget) => {
  if (!isArmElf(target) || target.arm === undefined) return undefined;
  const selected = selectArmLane(target.arm);
  return selected.ok && selected.value === GHIDRA_ARMV7_M_LANE
    ? ("armv7-m" as const)
    : undefined;
};

const mLimitations = [
  ...GHIDRA_VARIANT_LIMITATIONS["armv7-m"],
  "ARMv7-M uses Thumb instructions. The soft-float ABI declaration does not verify the calling convention or live processor state.",
  "declared_entry retains ELF bit 0. Reset can differ or be absent from the listing. For known vector bytes, use inspect_firmware_vector_table on a flat image with base_address set to the address of file byte zero. Check listing coverage at reset_code_address.",
];
export const ghidraArmLimitations = (
  target: BinaryTarget,
  pinned: GhidraLanguageOverride | undefined,
) =>
  !isArmElf(target)
    ? []
    : [
        ...(pinned === undefined
          ? []
          : [
              `The ARM lane pins the ${pinned.languageId} import language and checks it after import; Ghidra header auto-selection is not used for this admission.`,
            ]),
        ...(ghidraArmElfVariant(target) === undefined
          ? [
              pinned === undefined
                ? "The ELF float ABI declaration does not verify Ghidra's modeled calling convention."
                : "ARM and Thumb-2 interworking is analyzed per instruction set state; the ELF float ABI declaration does not change the modeled calling convention.",
            ]
          : mLimitations),
      ];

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
  if (selected.ok && selected.value === GHIDRA_ARMV7_M_LANE)
    return {
      languageId: GHIDRA_VARIANT_LANGUAGES["armv7-m"],
      compilerSpecId: "default",
    };
  return selected.ok && selected.value === pinnedLane
    ? { languageId: "ARM:LE:32:v7", compilerSpecId: "default" }
    : undefined;
};

export const ghidraArmProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => {
  if (!isArmElf(target) || target.arm === undefined) return {};
  const selected = selectArmLane(target.arm);
  const variant =
    selected.ok && selected.value === GHIDRA_ARMV7_M_LANE
      ? "armv7-m"
      : undefined;
  const labels = ghidraVariantProcessorLabels(variant);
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
      ...(variant === undefined || target.arm.declaredEntry === undefined
        ? {}
        : { declared_entry: "0x" + target.arm.declaredEntry.toString(16) }),
      float_abi:
        (target.arm.flags & EF_ARM_ABI_FLOAT_HARD) !== 0
          ? "hard"
          : (target.arm.flags & EF_ARM_ABI_FLOAT_SOFT) !== 0
            ? "soft"
            : "unspecified",
    },
    ...(selected.ok ? { arm_support_lane: selected.value } : {}),
    ...(labels === undefined ? {} : { processor_labels: labels }),
  };
};

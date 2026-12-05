import {
  ghidraLanguageOverrideMatches,
  type GhidraLanguageOverride,
} from "../config/ghidraLanguageOverride.js";
import {
  EF_ARM_BE8,
  EF_ARM_EABI_MASK,
  EF_ARM_EABI_VER5,
  armElfFloatAbi,
  armElfMProfile,
  type ArmElfFloatAbi,
  type ArmElfMProfile,
} from "../domain/armBuildAttributes.js";
import type {
  ArmElfMetadata,
  BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ArchitectureVariant } from "../domain/architectureVariant.js";
import type { GhidraSessionSource } from "./GhidraProviderCapabilities.js";
import {
  GHIDRA_VARIANT_LANGUAGES,
  GHIDRA_VARIANT_LIMITATIONS,
  ghidraVariantProcessorLabels,
} from "./GhidraRawBinaryLanguage.js";

/**
 * One versioned lane per M profile for little-endian EABI5 ARM ELF
 * executables. The decoder of each lane is its variant's in
 * `GHIDRA_VARIANT_LANGUAGES`, with the limitations in
 * `GHIDRA_VARIANT_LIMITATIONS`, and its label policy is
 * `ghidraVariantProcessorLabels`; this table only names the lanes.
 */
export const GHIDRA_ARM_ELF_LANES = {
  "armv6-m": "elf32-exec-le-eabi5-armv6-m-pinned-v1",
  "armv7-m": "elf32-exec-le-eabi5-armv7-m-pinned-v1",
  "armv7e-m": "elf32-exec-le-eabi5-armv7e-m-pinned-v1",
  "armv8-m.base": "elf32-exec-le-eabi5-armv8-m.base-pinned-v1",
  "armv8-m.main": "elf32-exec-le-eabi5-armv8-m.main-pinned-v1",
  "armv8.1-m.main": "elf32-exec-le-eabi5-armv8.1-m.main-pinned-v1",
} as const satisfies Record<ArchitectureVariant, string>;

/**
 * The prototype of Ghidra's ARM compiler specification that the DWARF analyzer
 * gives the signatures it imports, by float ABI; `null` keeps the analyzer's
 * default. `ARM.cspec` defines `__stdcall_softfp` for `-mfloat-abi=soft` and
 * `softfp`: floating-point arguments and results pass in core registers, as
 * the base standard declares.
 */
export const GHIDRA_ARM_ELF_DWARF_PROTOTYPES = {
  vfp: null,
  base: {
    callingConvention: "__stdcall_softfp",
    commitment: "dwarf-default-stdcall-softfp",
  },
  compatible: null,
  toolchain: null,
  unresolved: null,
  undeclared: null,
} as const satisfies Record<
  ArmElfFloatAbi,
  { readonly callingConvention: string; readonly commitment: string } | null
>;

/**
 * Float ABIs whose argument and result passing the real lane checks against
 * the default prototype of Ghidra's ARM compiler specification, which passes
 * floating-point values in VFP registers. Every other declaration stays
 * admitted under its lane with a limitation that names it, and says when its
 * DWARF signatures use another prototype.
 */
export const GHIDRA_ARM_ELF_VERIFIED_FLOAT_ABIS = [
  "vfp",
] as const satisfies readonly ArmElfFloatAbi[];

const ET_EXEC = 2;

/** The lane an ARM ELF target selects, or why Ghidra's header selection stays. */
export type GhidraArmElfLane =
  | {
      readonly kind: "pinned";
      readonly profile: Extract<ArmElfMProfile, { kind: "m-profile" }>;
      readonly language: GhidraLanguageOverride & {
        readonly compilerSpecId: "default";
      };
      readonly lane: (typeof GHIDRA_ARM_ELF_LANES)[ArchitectureVariant];
    }
  /** `reason` is present only when an M profile is declared or unknown. */
  | { readonly kind: "header-selected"; readonly reason?: string };

const loadShapeIssue = (arm: ArmElfMetadata): string | undefined =>
  arm.elfClass !== 32 || arm.byteOrder !== "little"
    ? "the lane covers little-endian ELF32 images only"
    : arm.type !== ET_EXEC
      ? `the lane covers ET_EXEC images only, and e_type is ${arm.type}`
      : (arm.flags & EF_ARM_EABI_MASK) >>> 0 !== EF_ARM_EABI_VER5
        ? "the lane covers EABI version 5 images only"
        : (arm.flags & EF_ARM_BE8) !== 0
          ? "the lane does not cover EF_ARM_BE8 images"
          : undefined;

const declaredProfile = (arm: ArmElfMetadata): ArmElfMProfile => {
  const { attributes } = arm;
  if (attributes === undefined)
    return { kind: "unknown", reason: "REA did not read .ARM.attributes" };
  switch (attributes.status) {
    case "absent":
      return {
        kind: "unknown",
        reason: "the image has no .ARM.attributes section",
      };
    case "unavailable":
      return {
        kind: "unknown",
        reason: `REA could not read .ARM.attributes: ${attributes.reason}`,
      };
    case "declared":
      return armElfMProfile(attributes.declarations);
  }
};

/** Select the lane from the target's facts; the one owner of that choice. */
export const ghidraArmElfLane = (
  target: BinaryTarget,
): GhidraArmElfLane | undefined => {
  if (
    target.kind !== "executable" ||
    target.format !== "elf" ||
    target.architecture !== "arm"
  )
    return undefined;
  const profile = declaredProfile(target.arm);
  const shape = loadShapeIssue(target.arm);
  if (profile.kind === "other-profile") return { kind: "header-selected" };
  if (profile.kind === "unknown")
    return shape === undefined
      ? { kind: "header-selected", reason: profile.reason }
      : { kind: "header-selected" };
  if (shape !== undefined)
    return {
      kind: "header-selected",
      reason: `.ARM.attributes declares ${profile.architecture.label} (${profile.variant}), but ${shape}`,
    };
  return {
    kind: "pinned",
    profile,
    language: {
      languageId: GHIDRA_VARIANT_LANGUAGES[profile.variant],
      compilerSpecId: "default",
    },
    lane: GHIDRA_ARM_ELF_LANES[profile.variant],
  };
};

/**
 * The lane REA applies to a session from this source. A saved program keeps
 * the language it was saved with, so an existing project or a checkpoint opens
 * as it did before the lane, and `ghidraArmLimitations` says so.
 */
const appliedLane = (
  target: BinaryTarget,
  source: GhidraSessionSource,
): GhidraArmElfLane | undefined =>
  source === "fresh-import" ? ghidraArmElfLane(target) : undefined;

/** The import language this target's lane pins in a session from this source, if any. */
export const ghidraArmLanguageOverride = (
  target: BinaryTarget,
  source: GhidraSessionSource,
): GhidraLanguageOverride | undefined => {
  const lane = appliedLane(target, source);
  return lane?.kind === "pinned" ? lane.language : undefined;
};

const floatAbi = (arm: ArmElfMetadata): ArmElfFloatAbi =>
  armElfFloatAbi(
    arm.flags,
    arm.attributes?.status === "declared"
      ? arm.attributes.declarations.vfpArgs
      : null,
  );

/** Profile parameters that bind a committed lane to the target. */
const LANE_COMMITMENTS = [
  "arm_support_lane",
  "processor_labels",
  "arm_float_prototype",
] as const;

/**
 * Commit the lane and the ELF facts that selected it, also for a
 * caller-selected language that names the pin. A different one wins over the
 * pin without changing the import, so the profile then stays the one that the
 * override produced before this lane existed.
 */
export const ghidraArmProfileParameters = (
  target: BinaryTarget,
  source: GhidraSessionSource,
  languageOverride?: GhidraLanguageOverride,
): Readonly<Record<string, JsonValue>> => {
  const lane = appliedLane(target, source);
  if (
    lane?.kind !== "pinned" ||
    (languageOverride !== undefined &&
      !ghidraLanguageOverrideMatches(languageOverride, lane.language)) ||
    target.kind !== "executable" ||
    target.format !== "elf" ||
    target.architecture !== "arm"
  )
    return {};
  const { arm } = target;
  const labels = ghidraVariantProcessorLabels(lane.profile.variant);
  const prototype = GHIDRA_ARM_ELF_DWARF_PROTOTYPES[floatAbi(arm)];
  return {
    arm_elf: {
      elf_class: arm.elfClass,
      byte_order: arm.byteOrder,
      type: arm.type,
      flags: arm.flags,
      cpu_arch: lane.profile.architecture.cpuArch,
      cpu_arch_profile:
        arm.attributes?.status === "declared"
          ? arm.attributes.declarations.cpuArchProfile
          : null,
    },
    arm_support_lane: lane.lane,
    ...(labels === undefined ? {} : { processor_labels: labels }),
    ...(prototype === null
      ? {}
      : { arm_float_prototype: prototype.commitment }),
  };
};

/**
 * Whether a committed profile carries the lane, label policy and DWARF
 * prototype that this target selects with the committed language, which
 * `ghidraProfileLanguageOverride` reads from the profile.
 */
export const ghidraArmProfileMismatchReason = (
  target: BinaryTarget,
  parameters: Readonly<Record<string, unknown>>,
  committedLanguage: GhidraLanguageOverride | undefined,
  source: GhidraSessionSource,
): string | null => {
  if (ghidraArmElfLane(target) === undefined) return null;
  const expected = ghidraArmProfileParameters(
    target,
    source,
    parameters.language_selection === "configured"
      ? committedLanguage
      : undefined,
  );
  return LANE_COMMITMENTS.every((key) => parameters[key] === expected[key])
    ? null
    : "Resolve the M-profile ARM ELF lane for this target into a fresh analysis profile before opening the session.";
};

/** The prototype a committed profile gives DWARF signatures, for the launcher. */
export const ghidraArmDwarfCallingConvention = (
  parameters: Readonly<Record<string, unknown>>,
): string | undefined =>
  Object.values(GHIDRA_ARM_ELF_DWARF_PROTOTYPES).find(
    (prototype) => prototype?.commitment === parameters.arm_float_prototype,
  )?.callingConvention;

/** What ReaGhidraDwarfCallingConvention.java reports during the handshake. */
export interface GhidraDwarfCallingConventionReport {
  readonly calling_convention: string;
  readonly status: "applied" | "not_applicable";
}

/** Fail closed unless the session applied exactly the committed prototype. */
export const ghidraArmDwarfCallingConventionFailure = (
  expected: string | undefined,
  report: GhidraDwarfCallingConventionReport | undefined,
): string | undefined =>
  expected === report?.calling_convention
    ? undefined
    : expected === undefined
      ? "The Ghidra session reported a DWARF calling convention that the profile did not commit."
      : `The Ghidra session did not report the committed DWARF calling convention ${expected}.`;

/** The outcome the session states once the handshake reports it. */
export const ghidraArmDwarfCallingConventionLimitations = (
  report: GhidraDwarfCallingConventionReport | undefined,
): readonly string[] =>
  report?.status === "not_applicable"
    ? [
        `The image carries no DWARF, so no signature uses ${report.calling_convention}; Ghidra infers parameters from the registers the code uses.`,
      ]
    : [];

const UNVERIFIED =
  "REA has not verified it against Ghidra's default ARM prototype, which passes floating-point arguments and results in VFP registers.";

/** What the session states about a float ABI that the lane has not verified with the default prototype. */
const FLOAT_ABI_LIMITATIONS: Readonly<Record<ArmElfFloatAbi, string>> = {
  vfp: `The image declares the VFP procedure-call standard (hard-float). ${UNVERIFIED}`,
  base: `The image declares the base procedure-call standard (soft-float or softfp): floating-point arguments and results pass in r0-r3. REA sets the DWARF analyzer's default calling convention to Ghidra's ${GHIDRA_ARM_ELF_DWARF_PROTOTYPES.base.callingConvention}, so the signatures it imports keep their float and double types in core registers. A float prototype from any other source keeps Ghidra's default ARM prototype, which passes floating-point values in VFP registers.`,
  compatible: `The image declares that no floating-point value crosses a non-variadic interface (Tag_ABI_VFP_args 3). ${UNVERIFIED}`,
  toolchain: `The image declares a toolchain-specific floating-point convention (Tag_ABI_VFP_args 2). ${UNVERIFIED}`,
  unresolved: `The image declares floating-point conventions that disagree, or a reserved Tag_ABI_VFP_args value. ${UNVERIFIED}`,
  undeclared: `The image declares no floating-point calling convention in its header or attributes. ${UNVERIFIED}`,
};

const floatAbiLimitation = (arm: ArmElfMetadata): readonly string[] => {
  const abi = floatAbi(arm);
  return (GHIDRA_ARM_ELF_VERIFIED_FLOAT_ABIS as readonly string[]).includes(abi)
    ? []
    : [FLOAT_ABI_LIMITATIONS[abi]];
};

const ARM_STATE =
  "default instruction state is ARM, so code that no entry or symbol marks as Thumb decodes in ARM state.";

/** What a session from a saved program states about the lane REA did not apply. */
const savedProgramLimitation = (
  lane: Extract<GhidraArmElfLane, { kind: "pinned" }>,
  source: Exclude<GhidraSessionSource, "fresh-import">,
): string => {
  const { architecture, variant } = lane.profile;
  const declared = `ARM ELF: .ARM.attributes declares ${architecture.label} (Tag_CPU_arch ${architecture.cpuArch})`;
  const notApplied = `so REA did not apply the ${variant} lane: it did not pin ${lane.language.languageId}, and the lane's processor-label policy and DWARF prototype do not apply.`;
  return source === "existing-project"
    ? `${declared}, but this session reads an existing Ghidra project (REA_GHIDRA_PROJECT_PATH) read-only, ${notApplied} The program keeps the language it was saved with. If Ghidra selected it from the ELF header, its ${ARM_STATE} Unset REA_GHIDRA_PROJECT_PATH to analyze a fresh import, where REA applies the lane.`
    : `${declared}, but this session keeps its program in an REA checkpoint (REA_GHIDRA_CHECKPOINT_DIR), ${notApplied} Ghidra selects the language from the ELF header when REA first imports the target, and the checkpoint keeps it; its ${ARM_STATE} Unset REA_GHIDRA_CHECKPOINT_DIR to analyze a fresh import, where REA applies the lane.`;
};

/** What the session must state about the lane, given its source and committed profile. */
export const ghidraArmLimitations = (
  target: BinaryTarget,
  parameters: Readonly<Record<string, unknown>>,
  source: GhidraSessionSource,
): readonly string[] => {
  const lane = ghidraArmElfLane(target);
  if (
    lane === undefined ||
    target.kind !== "executable" ||
    target.format !== "elf" ||
    target.architecture !== "arm"
  )
    return [];
  if (source !== "fresh-import")
    return lane.kind === "pinned" ? [savedProgramLimitation(lane, source)] : [];
  const configured = parameters.language_selection === "configured";
  if (lane.kind === "header-selected")
    return lane.reason === undefined || configured
      ? []
      : [
          `ARM ELF: REA did not select an M-profile decoder because ${lane.reason}. Ghidra selects the language from the ELF header; its ${ARM_STATE}`,
        ];
  const { architecture, variant } = lane.profile;
  // A caller-selected language that names the pin keeps the lane.
  if (parameters.arm_support_lane !== lane.lane)
    return configured
      ? [
          `ARM ELF: the configured language ${String(parameters.language_id)} replaces ${lane.language.languageId}, which REA pins for the ${variant} profile that .ARM.attributes declares.`,
        ]
      : [];
  return [
    `ARM ELF: .ARM.attributes declares ${architecture.label} (Tag_CPU_arch ${architecture.cpuArch}), so REA pins ${lane.language.languageId} for the ${variant} profile instead of Ghidra's header-based selection, whose default instruction state is ARM. The decoder does not refuse instructions that this profile lacks, and floating-point, TrustZone and memory-protection state are not modelled.`,
    ...GHIDRA_VARIANT_LIMITATIONS[variant],
    "Ghidra's processor-defined vector labels are not applied, so only the ELF's own symbols name vector-table slots and handlers. In a stripped image, a handler that only the vector table references can stay without a function; an analysis seed (REA_GHIDRA_SEED_FILE) can name it.",
    ...floatAbiLimitation(target.arm),
  ];
};

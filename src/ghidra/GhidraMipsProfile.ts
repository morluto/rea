import { isDeepStrictEqual } from "node:util";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import {
  isRecordlessLegacyMipsExecHeader,
  mipsLimitationMessages,
  type BinaryTarget,
  type MipsElfLimitation,
  type MipsElfMetadata,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  AFL_ASE_MIPS16,
  EF_MIPS_32BITMODE,
  EF_MIPS_ABI,
  EF_MIPS_ABI2,
  EF_MIPS_ABI_O32,
  EF_MIPS_ABI_ON32,
  EF_MIPS_ARCH,
  EF_MIPS_ARCH_1,
  EF_MIPS_ARCH_32,
  EF_MIPS_ARCH_32R2,
  EF_MIPS_ARCH_ASE,
  EF_MIPS_ARCH_ASE_M16,
  EF_MIPS_CPIC,
  EF_MIPS_FP64,
  EF_MIPS_LOW_OPTIONS,
  EF_MIPS_MACH,
  EF_MIPS_NAN2008,
  EF_MIPS_NOREORDER,
  EF_MIPS_PIC,
} from "../domain/mipsElfFlags.js";

const MIPS_FP_ABI_DOUBLE = 1;
const MIPS_FP_ABI_SOFT = 3;
const MIPS_FP_ABI_FPXX = 5;
const MIPS_ET_REL = 1;
const MIPS_ET_EXEC = 2;
const MIPS_ET_DYN = 3;
/** Only these low header options are understood when no ABI flags record is present. */
const DECLARED_O32_OPTIONS = EF_MIPS_NOREORDER | EF_MIPS_PIC | EF_MIPS_CPIC;

const unsupportedRecordlessO32Options = (flags: number): number =>
  flags & EF_MIPS_LOW_OPTIONS & ~DECLARED_O32_OPTIONS;

const isDeclaredMips32Exec = (metadata: MipsElfMetadata): boolean =>
  metadata.elfClass === 32 &&
  metadata.type === MIPS_ET_EXEC &&
  (metadata.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_32 &&
  (metadata.flags & (EF_MIPS_ARCH_ASE | EF_MIPS_MACH)) === 0 &&
  (metadata.flags & EF_MIPS_ABI) === EF_MIPS_ABI_O32;

/** A distinct compressed shared-image shape; admission still checks every declaration. */
const isGhidraMips16SharedTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  target.mips.type === MIPS_ET_DYN &&
  (target.mips.flags & EF_MIPS_ARCH_ASE) === EF_MIPS_ARCH_ASE_M16;

/** Candidate for plain MIPS32 PIC shared-library admission: no compressed-ISA ASE declared. */
const isGhidraMipsStandardSharedTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  target.mips.type === MIPS_ET_DYN &&
  (target.mips.flags & EF_MIPS_ARCH_ASE) === 0;

/**
 * R_MIPS_NONE, R_MIPS_REL32, and the TLS relocations whose values only the
 * dynamic loader can supply (module index, TLS offsets); those stay unapplied.
 */
const MIPS_STANDARD_SHARED_RELOCATIONS = new Set([0, 3, 38, 39, 47]);
const MIPS_TLS_RELOCATIONS = new Set([38, 39, 47]);

const hasScalarO32GnuFloatHeader = (metadata: MipsElfMetadata): boolean => {
  if (
    metadata.elfClass !== 32 ||
    (metadata.flags &
      (EF_MIPS_ABI | EF_MIPS_ABI2 | EF_MIPS_ARCH_ASE | EF_MIPS_MACH)) !==
      EF_MIPS_ABI_O32
  )
    return false;
  const arch = metadata.flags & EF_MIPS_ARCH;
  if (arch === EF_MIPS_ARCH_32) return metadata.type === MIPS_ET_REL;
  return (
    arch === EF_MIPS_ARCH_32R2 &&
    (metadata.type === MIPS_ET_EXEC ||
      metadata.type === MIPS_ET_DYN ||
      metadata.type === MIPS_ET_REL)
  );
};

/**
 * The ELF header supplies the architecture encoding and o32 ABI. A GNU
 * attribute supplies FP storage when the ABI flags record is absent.
 */
const recordlessO32FloatAbi = (
  metadata: MipsElfMetadata,
): number | undefined => {
  const attributes = metadata.gnuAttributes;
  if (
    metadata.abiFlags !== null ||
    (metadata.limitations?.length ?? 0) !== 0 ||
    !hasScalarO32GnuFloatHeader(metadata) ||
    unsupportedRecordlessO32Options(metadata.flags) !== 0 ||
    (attributes?.msa != null && attributes.msa !== 0)
  )
    return undefined;

  const fpAbi = attributes?.fpAbi;
  // Release 1 relocatables have verified storage only for soft-float.
  if ((metadata.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_32)
    return fpAbi === MIPS_FP_ABI_SOFT ? fpAbi : undefined;
  return fpAbi === MIPS_FP_ABI_DOUBLE ||
    fpAbi === MIPS_FP_ABI_SOFT ||
    fpAbi === MIPS_FP_ABI_FPXX
    ? fpAbi
    : undefined;
};

export const isGhidraMipsGnuFloatTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  recordlessO32FloatAbi(target.mips) !== undefined;

/** Derive the verified MIPS32 import pin from this target's observed byte order. */
export const ghidraMipsLanguageOverride = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined =>
  (isGhidraMips16SharedTarget(target) ||
    hasLegacyMipsHeaderShape(target) ||
    isGhidraMipsGnuFloatTarget(target) ||
    (target.architecture === "mips" &&
      target.mips !== undefined &&
      isDeclaredMips32Exec(target.mips))) &&
  ghidraMipsUnsupportedReason(target) === null &&
  target.architecture === "mips"
    ? {
        languageId: `MIPS:${target.mips.byteOrder === "little" ? "LE" : "BE"}:32:default`,
        compilerSpecId: "default",
      }
    : undefined;

/**
 * Whether every recorded inspection limitation is a truncated section header
 * table. Recordless legacy ELF32 MIPS ET_EXEC images may omit trailing section
 * tables when carved from firmware; any other incomplete declaration stays
 * fail-closed.
 */
const isOnlyTruncatedSectionTable = (
  limitations?: readonly MipsElfLimitation[],
): boolean =>
  limitations === undefined ||
  limitations.every(
    (limitation) => limitation.kind === "truncated_section_table",
  );

/**
 * Recordless legacy ELF32 MIPS admission: the header declares no ABI field and
 * carries no ABI flags record, so o32 is an analysis assumption derived from
 * ELF32/ET_EXEC structure, never a declared fact. MIPS-I (`EF_MIPS_ARCH_1`),
 * MIPS32 and MIPS32r2 headers share this recordless shape. Ghidra's header
 * auto-selection picks a 64-bit language for exactly these files, so the lane
 * pins the 32-bit language instead.
 */
const hasLegacyMipsHeaderShape = (target: BinaryTarget): boolean => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "mips" ||
    target.format !== "elf" ||
    target.mips === undefined
  )
    return false;
  return (
    // The lane and its verification cover executable firmware images only;
    // recordless relocatable objects stay outside the inferred-o32 assumption.
    isRecordlessLegacyMipsExecHeader(target.mips) &&
    // Undefined means the record was not inspected; only an inspected
    // absence establishes the recordless legacy admission. Only a truncated
    // section header table may remain unexamined in this legacy lane.
    target.mips.abiFlags === null &&
    isOnlyTruncatedSectionTable(target.mips.limitations)
  );
};

/** Return a refusal for GNU ABI attributes this existing MIPS lane cannot model. */
/**
 * Every MIPS lane, including PSP, needs every ABI declaration source examined:
 * headers outside the captured file may hold declarations that would refuse it.
 */
export const ghidraMipsIncompleteDeclarationsReason = (
  metadata: MipsElfMetadata,
): string | null =>
  (metadata.limitations?.length ?? 0) > 0
    ? [
        "MIPS ABI declaration inspection is incomplete; unsupported attributes or conflicting declaration sources may remain unknown.",
        ...mipsLimitationMessages(metadata.limitations),
      ].join(" ")
    : null;

export const ghidraMipsGnuAttributesUnsupportedReason = (
  metadata: MipsElfMetadata,
): string | null => {
  const attributes = metadata.gnuAttributes;
  if (attributes === undefined)
    return "GNU MIPS ABI attribute inspection is unavailable; provider selection cannot treat it as absent.";
  if (attributes === null) return null;
  if (attributes.msa !== null && attributes.msa !== 0)
    return "The GNU MIPS MSA ABI attribute declares an unsupported or unknown vector argument ABI.";
  if (metadata.abiFlags === null) {
    const fpAbi = attributes.fpAbi;
    if (
      fpAbi !== null &&
      fpAbi !== 0 &&
      fpAbi !== MIPS_FP_ABI_DOUBLE &&
      fpAbi !== MIPS_FP_ABI_SOFT &&
      fpAbi !== MIPS_FP_ABI_FPXX
    )
      return `GNU floating-point ABI attribute value ${fpAbi} is unsupported without a MIPS ABI flags record.`;
    if (fpAbi === MIPS_FP_ABI_SOFT && !hasScalarO32GnuFloatHeader(metadata))
      return "A GNU soft-float declaration without a MIPS ABI flags record is supported in the standard o32 MIPS32r2 profile and in standard o32 MIPS32 Release 1 relocatable objects.";
  }
  return null;
};

/** Keep family recognition separate from the deliberately bounded Ghidra lane. */
export const ghidraMipsUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable" || target.architecture !== "mips")
    return null;
  const metadata = target.mips;
  if (target.format !== "elf" || metadata === undefined)
    return "MIPS analysis requires ELF header metadata; a family name alone does not select an ISA or ABI.";
  const shared = isGhidraMips16SharedTarget(target);
  const standardShared = isGhidraMipsStandardSharedTarget(target);
  const dynamic = metadata.sharedLoad;
  // Some GNU/uClibc shared objects declare an interpreter as well as a SONAME.
  // Preserve both facts. An explicit PIE marker still takes precedence.
  if (
    standardShared &&
    dynamic?.status === "complete" &&
    (dynamic.declaresPie === true ||
      (metadata.hasInterpreter === true && dynamic.declaresSoname !== true))
  )
    return "MIPS32 position-independent executables need separate load verification; this lane verifies shared libraries.";
  if (metadata.elfClass !== 32)
    return "This Ghidra MIPS lane supports ELF32 only; MIPS64 and n64 remain unsupported.";
  const gnuAttributesReason =
    ghidraMipsGnuAttributesUnsupportedReason(metadata);
  if (gnuAttributesReason !== null) return gnuAttributesReason;
  if (
    metadata.type !== MIPS_ET_EXEC &&
    metadata.type !== MIPS_ET_REL &&
    !shared &&
    !standardShared
  )
    return "This Ghidra MIPS lane supports ET_EXEC and ET_REL only; shared images and PSP PRX need separate load verification.";
  if ((metadata.flags & EF_MIPS_ARCH_ASE) !== 0 && !shared)
    return "MIPS16, microMIPS and other ASE encodings are outside this standard-instruction MIPS lane.";
  if ((metadata.flags & EF_MIPS_MACH) !== 0)
    return "Machine-specific MIPS variants, including PSP Allegrex, need a separately supported processor profile.";
  const arch = metadata.flags & EF_MIPS_ARCH;
  if (
    arch !== EF_MIPS_ARCH_1 &&
    arch !== EF_MIPS_ARCH_32 &&
    arch !== EF_MIPS_ARCH_32R2
  )
    return "This Ghidra MIPS lane requires EF_MIPS_ARCH_32R2, or a recordless legacy EF_MIPS_ARCH_1 (MIPS-I) or EF_MIPS_ARCH_32 header; other ISA revisions need separate verification.";
  // Every lane below shares these two refusals, recordless or declared.
  if ((metadata.flags & EF_MIPS_FP64) !== 0)
    return "EF_MIPS_FP64 requires separate verification of 64-bit floating-point register semantics in this Ghidra lane.";
  if ((metadata.flags & EF_MIPS_NAN2008) !== 0)
    return "EF_MIPS_NAN2008 requires separate verification of NaN encoding semantics in this Ghidra lane.";
  const recordlessShape =
    (metadata.flags & EF_MIPS_ABI) === 0 &&
    (metadata.flags & EF_MIPS_ABI2) === 0 &&
    metadata.abiFlags === null;
  if (recordlessShape) {
    if ((metadata.flags & EF_MIPS_32BITMODE) !== 0)
      return "EF_MIPS_32BITMODE declares code for a 64-bit processor in 32-bit mode; it is outside the recordless MIPS32 admission.";
    if ((metadata.flags & EF_MIPS_ABI_ON32) !== 0)
      return "EF_MIPS_ABI_ON32 declares the n32 ABI; recordless headers carrying it are outside the recordless legacy admission.";
    if (hasLegacyMipsHeaderShape(target)) return null;
    // A recordless relocatable object is not an incomplete inspection; the
    // lane is scoped to executable firmware images by design.
    if (metadata.type !== MIPS_ET_EXEC)
      return "The inferred-o32 legacy admission covers ET_EXEC firmware images only. A recordless relocatable object needs an explicit o32 header and a supported GNU floating-point ABI declaration.";
    // The inspection could not examine every ABI declaration source, so the
    // recordless admission is not established for this header.
    return [
      "This recordless legacy admission requires a complete ABI-record inspection; ABI declarations in unavailable headers remain unknown.",
      ...mipsLimitationMessages(metadata.limitations),
    ].join(" ");
  }
  if (
    (metadata.flags & EF_MIPS_ABI) !== EF_MIPS_ABI_O32 ||
    (metadata.flags & EF_MIPS_ABI2) !== 0
  )
    return "This Ghidra MIPS lane requires an explicit o32 ABI or a recordless legacy header with an unspecified ABI; n32, EABI and mixed declarations remain unsupported.";
  const declaredMips32Exec = isDeclaredMips32Exec(metadata);
  const declaredMips32Rel =
    arch === EF_MIPS_ARCH_32 && metadata.type === MIPS_ET_REL;
  const gnuFloatAbi = recordlessO32FloatAbi(metadata);
  if (arch !== EF_MIPS_ARCH_32R2 && !declaredMips32Exec && !declaredMips32Rel)
    return "Explicit o32 requires EF_MIPS_ARCH_32R2, an EF_MIPS_ARCH_32 executable, or an EF_MIPS_ARCH_32 relocatable with a verified GNU soft-float declaration. MIPS-I remains limited to the recordless legacy admission.";
  if (
    declaredMips32Exec &&
    unsupportedRecordlessO32Options(metadata.flags) !== 0
  )
    return "For declared-o32 MIPS32 executables, only the NOREORDER, PIC and CPIC header options are supported.";
  if (shared) {
    if ((metadata.flags & EF_MIPS_ABI_ON32) !== 0)
      return "EF_MIPS_ABI_ON32 declares an unverified ABI for the MIPS16 shared-image lane.";
    const load = metadata.sharedLoad;
    if (load === undefined || load.status !== "complete")
      return `MIPS16 shared images require complete dynamic relocation inspection. ${load?.reason ?? "The source declarations have not been inspected."}`;
    if (load.relocationTypes.some((type) => type !== 0 && type !== 3))
      return "This MIPS16 shared-image lane verifies R_MIPS_NONE and R_MIPS_REL32 only; other dynamic relocation types require separate verification.";
    if (load.symbolRelativeCount !== 0)
      return "Symbol-bearing R_MIPS_REL32 is unsupported: Ghidra normalizes MIPS16 function addresses and can lose the source function-pointer mode tag. Symbol-index-zero REL32 is verified separately.";
  }
  if (standardShared) {
    const load = metadata.sharedLoad;
    if (load === undefined || load.status !== "complete")
      return `MIPS32 shared images require complete dynamic relocation inspection. ${load?.reason ?? "The source declarations have not been inspected."}`;
    if (
      load.relocationTypes.some(
        (type) => !MIPS_STANDARD_SHARED_RELOCATIONS.has(type),
      )
    )
      return "This MIPS32 shared-image lane verifies R_MIPS_NONE, R_MIPS_REL32 and the R_MIPS_TLS_DTPMOD32/DTPREL32/TPREL32 loader slots only; other dynamic relocation types require separate verification.";
    if (load.prelinkBase !== null)
      return "This MIPS32 shared image ends with a prelink trailer, which Ghidra prefers over its PT_LOAD link base; prelinked placement requires separate verification.";
  }
  const incomplete = ghidraMipsIncompleteDeclarationsReason(metadata);
  if (incomplete !== null) return incomplete;
  const abi = metadata.abiFlags;
  if (declaredMips32Exec)
    return abi === null
      ? null
      : abi === undefined
        ? "The declared-o32 MIPS32 release 1 lane requires an inspected absence of the ABI flags record; the record has not been inspected, so its absence is unknown."
        : "The declared-o32 MIPS32 release 1 lane requires an inspected absence of the ABI flags record; record-bearing images need separate verification.";
  if (abi === undefined)
    return "The MIPS ABI flags record has not been inspected. Recordless analysis requires confirmed absence.";
  if (abi === null) {
    if (shared || gnuFloatAbi !== undefined) return null;
    const unsupported = unsupportedRecordlessO32Options(metadata.flags);
    if (unsupported !== 0)
      return `This Ghidra MIPS profile does not support recordless ELF header option bits 0x${unsupported.toString(16)}. The supported options are NOREORDER, PIC and CPIC.`;
    if (declaredMips32Rel)
      return "The declared-o32 MIPS32 Release 1 relocatable lane requires a GNU soft-float attribute when the ABI flags record is absent.";
    return "This Ghidra MIPS32r2 profile requires an explicit, supported GNU floating-point ABI attribute when the ABI flags record is absent.";
  }
  if (declaredMips32Rel)
    return "The declared-o32 MIPS32 Release 1 relocatable lane requires an inspected absence of the ABI flags record; record-bearing objects need separate verification.";
  if (abi.version !== 0)
    return "This Ghidra MIPS lane requires ABI flags version 0; newer record semantics are unsupported.";
  if (abi.isaLevel !== 32 || abi.isaRevision !== 2)
    return "MIPS ABI flags must agree with the declared MIPS32r2 ISA.";
  if (abi.gprSize !== 1 || abi.cpr2Size !== 0)
    return "This Ghidra MIPS lane requires 32-bit GPRs and no CPR2; other register modes need separate verification.";
  const hardFloat = abi.cpr1Size === 1 && (abi.fpAbi === 1 || abi.fpAbi === 5);
  const softFloat = abi.cpr1Size === 0 && abi.fpAbi === MIPS_FP_ABI_SOFT;
  if (!hardFloat && !softFloat)
    return "This Ghidra MIPS lane admits double-precision or FPXX ABI declarations with 32-bit CPR1, or soft-float without CPR1; single-float, FP64 and unspecified modes need separate verification.";
  if (abi.isaExtension !== 0 || abi.ases !== (shared ? AFL_ASE_MIPS16 : 0))
    return "MIPS ABI flags declare an ISA extension or ASE outside this profile's verified instruction declarations.";
  // MIPS_AFL_FLAGS1_ODDSPREG (bit 0) is the GCC and LLVM default for MIPS32 o32
  // whatever the FP ABI; soft-float objects from both carry it. With no CPR1 it
  // selects nothing, so it is accepted for soft-float as well as hard-float.
  if ((abi.flags1 & ~1) !== 0 || abi.flags2 !== 0)
    return "MIPS ABI flags contain unsupported general flags.";
  return null;
};

/** A legacy lane is established only after every MIPS declaration is admitted. */
export const isLegacyMipsAdmission = (target: BinaryTarget): boolean =>
  hasLegacyMipsHeaderShape(target) &&
  ghidraMipsUnsupportedReason(target) === null;

const isMips1Header = (target: BinaryTarget): boolean =>
  target.architecture === "mips" &&
  target.mips !== undefined &&
  (target.mips.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_1;

/** Whether the target is admitted through the recordless MIPS-I legacy lane. */
export const isMips1LegacyAdmission = (target: BinaryTarget): boolean =>
  isMips1Header(target) && isLegacyMipsAdmission(target);

/**
 * MIPS-I predates MIPS32, but Ghidra ships a generic 32-bit MIPS language that
 * decodes later instructions too. The header establishes the declared ISA, not
 * that every decoded instruction belongs to the MIPS-I subset. Name the
 * committed language so a caller-selected variant is not reported as the pin.
 */
export const ghidraMips1Limitations = (
  target: BinaryTarget,
  importLanguage?: GhidraLanguageOverride,
  providerPinned = false,
): readonly string[] => {
  if (!isMips1LegacyAdmission(target)) return [];
  const consequence =
    "conformance to the MIPS-I subset is not established from the header alone.";
  if (providerPinned)
    return [
      `The ELF header declares the MIPS-I ISA. REA pins the generic 32-bit MIPS language, which also decodes later MIPS32 instructions; ${consequence}`,
    ];
  return [
    importLanguage === undefined
      ? `The ELF header declares the MIPS-I ISA. No import language is committed to the profile, so the decoder's MIPS-I conformance is not established from the header alone.`
      : `The ELF header declares the MIPS-I ISA. REA imports it with the caller-selected ${importLanguage.languageId} language, which may decode instructions outside the MIPS-I subset; ${consequence}`,
  ];
};

/** Soft-float prototype policy applied by ReaGhidraMipsSoftFloat.java after analysis. */
export const GHIDRA_MIPS_SOFT_FLOAT_STORAGE = "o32-soft-float-prototype-v1";

/** Whether the admitted target declares the soft-float o32 ABI. */
export const isGhidraMipsSoftFloatTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  ((target.mips.abiFlags?.cpr1Size === 0 &&
    target.mips.abiFlags.fpAbi === MIPS_FP_ABI_SOFT) ||
    recordlessO32FloatAbi(target.mips) === MIPS_FP_ABI_SOFT);

/** Prototype outcome the post-analysis script records for the bridge handshake. */
export interface GhidraMipsSoftFloatReport {
  readonly policy: typeof GHIDRA_MIPS_SOFT_FLOAT_STORAGE;
  readonly functions: number;
  readonly definitions: number;
}

/** Fail closed unless soft-float storage ran exactly for soft-float targets. */
export const ghidraMipsSoftFloatFailure = (
  expected: boolean,
  report: GhidraMipsSoftFloatReport | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? "The Ghidra session did not report the committed MIPS soft-float prototype."
      : "The Ghidra session reported MIPS soft-float storage that the profile did not commit.";

/** Keep REA's soft-float prototype distinct from Ghidra's hard-float o32 model. */
export const ghidraMipsSoftFloatLimitations = (
  expected: boolean,
  report?: GhidraMipsSoftFloatReport,
): readonly string[] =>
  expected
    ? [
        "Soft-float o32: Ghidra's MIPS32 compiler specifications model hard-float o32 only. After analysis REA installs a program-specific `__rea_soft_float` prototype, derived from the default o32 model without its floating-point registers and rules, and assigns it to every function, external function and function-pointer definition whose declared types use float or double, so those values keep their types and use integer registers and stack slots.",
        ...(report === undefined
          ? []
          : [
              `Soft-float prototype outcome: ${report.functions} functions and ${report.definitions} function-pointer definitions use __rea_soft_float.`,
            ]),
      ]
    : [];

/** Describe the declaration used; an absent record supplies no other facts. */
export const ghidraMipsGnuFloatLimitations = (
  target: BinaryTarget,
): readonly string[] => {
  if (target.kind !== "executable" || target.architecture !== "mips") return [];
  const fpAbi = recordlessO32FloatAbi(target.mips);
  if (fpAbi === undefined) return [];
  return [
    (target.mips.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_32
      ? "The ELF header declares the MIPS32 Release 1 encoding and o32. The GNU attribute supplies the floating-point ABI. Register sizes and ISA extensions specific to the missing ABI flags record remain unrecorded."
      : "The ELF header declares o32 and the GNU attribute supplies the floating-point ABI. Without a MIPS ABI flags record, the exact ISA revision is unknown, and register sizes and ISA extensions specific to that record remain unrecorded.",
    ...(fpAbi === MIPS_FP_ABI_FPXX
      ? [
          "The GNU FPXX attribute permits either floating-point register mode. Ghidra models FPXX with the standard 32-bit register mode for this analysis; the runtime mode is unspecified.",
        ]
      : []),
  ];
};

/** Ghidra-placed relocatable objects need coordinates and relocation caveats. */
export const ghidraMipsRelocatableLimitations = (
  target: BinaryTarget,
): readonly string[] =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  target.mips?.type === MIPS_ET_REL
    ? [
        "Relocatable MIPS ELF: Ghidra assigns each allocated section an analysis address and applies the object's relocations there. Returned addresses are analysis coordinates, not the addresses a kernel or linker would choose at load time.",
        "Undefined symbols (for example kernel exports used by a module) are placed in Ghidra's EXTERNAL block; their definitions are outside this artifact. inspect_native_load_image reports each relocation with Ghidra's status; HI16 entries report PARTIAL because Ghidra applies them together with their paired LO16.",
      ]
    : [];

/** Shared-image results are analysis observations, not dynamic-loader execution. */
export const ghidraMipsSharedLimitations = (
  target: BinaryTarget,
): readonly string[] => {
  if (target.kind !== "executable" || target.architecture !== "mips") return [];
  const coordinates =
    "Shared-image addresses are Ghidra analysis coordinates, not runtime addresses. The source bytes remain unchanged; inspect_native_load_image retains original relocation bytes, loaded memory bytes and provider relocation status. External GOT bindings remain unverified without their defining images.";
  if (isGhidraMips16SharedTarget(target))
    return [
      "MIPS16 shared ELF: the endian-matched generic MIPS32 language uses the provider's per-address ISA_MODE context. The program language variant is not the instruction's encoding mode.",
      coordinates,
      ...(target.mips.abiFlags === null
        ? [
            "No MIPS ABI flags record was found in the completely examined declaration tables. The header declares o32 but does not establish the floating-point ABI; the default compiler specification does not verify floating-point argument or return storage.",
          ]
        : []),
    ];
  if (!isGhidraMipsStandardSharedTarget(target)) return [];
  const load = target.mips.sharedLoad;
  return [
    "MIPS32 shared ELF: REA loads the image at its ELF link base, so returned addresses equal the addresses readelf and objdump report, not a process's runtime addresses. The source bytes remain unchanged; inspect_native_load_image retains original relocation bytes, loaded memory bytes and provider relocation status.",
    "Ghidra fills local and global GOT entries itself; global entries for undefined symbols point at the EXTERNAL block, or at an imported function's .MIPS.stubs lazy-binding stub, so calls through them name the imported function without resolving its defining image. External GOT bindings remain unverified without their defining images.",
    ...(target.mips.hasInterpreter === true &&
    load?.status === "complete" &&
    load.declaresSoname === true
      ? [
          "This ELF declares both PT_INTERP and DT_SONAME. Analysis uses the shared-library mapping at its link base. The interpreter and process startup are outside this static model.",
        ]
      : []),
    ...(load?.status === "complete" &&
    load.relocationTypes.some((type) => MIPS_TLS_RELOCATIONS.has(type))
      ? [
          "TLS relocations (R_MIPS_TLS_DTPMOD32/DTPREL32/TPREL32) hold values only the dynamic loader assigns. Ghidra reports them UNSUPPORTED and leaves their original bytes; thread-local accesses are not resolved to variables.",
        ]
      : []),
  ];
};

/** Ghidra's ELF image-base rule (`ElfHeader.getImageBase`): the lowest PT_LOAD
 * address among the first 20 program headers, else 0. Importing there applies
 * no image shift, so analysis addresses equal the image's link addresses. */
const GHIDRA_IMAGE_BASE_HEADER_LIMIT = 20;

/** Ghidra image base, as bare hex, that places a MIPS32 shared image at its link addresses. */
export const ghidraMipsElfImageBase = (
  target: BinaryTarget,
): string | undefined => {
  if (
    !isGhidraMipsStandardSharedTarget(target) ||
    target.architecture !== "mips" ||
    target.mips.sharedLoad?.status !== "complete"
  )
    return undefined;
  const counted = target.mips.sharedLoad.loadAddresses.filter(
    (load) => load.headerIndex < GHIDRA_IMAGE_BASE_HEADER_LIMIT,
  );
  const base =
    counted.length === 0
      ? 0
      : Math.min(...counted.map((load) => load.virtualAddress));
  return base.toString(16);
};

/** Profile commitment for the image base the launcher passes to ElfLoader. */
export const ghidraMipsElfImageBaseCommitment = (
  target: BinaryTarget,
): { readonly offset: string; readonly selection: string } | undefined => {
  const imageBase = ghidraMipsElfImageBase(target);
  return imageBase === undefined
    ? undefined
    : { offset: `0x${imageBase}`, selection: "elf-link-base" };
};

/** Commit source ELF interpretation without confusing target ISA with host CPU. */
export const ghidraMipsProfileParameters = (
  target: BinaryTarget,
  languageOverride?: GhidraLanguageOverride,
): Readonly<Record<string, JsonValue>> => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "mips" ||
    target.mips === undefined
  )
    return {};
  const abi = target.mips.abiFlags;
  const gnuFloatAbi = recordlessO32FloatAbi(target.mips);
  const imageBase = ghidraMipsElfImageBaseCommitment(target);
  // A deliberate caller-selected language wins over the legacy pin; the pin
  // exists because header auto-selection misselects a 64-bit language.
  const legacy = isLegacyMipsAdmission(target);
  const language = ghidraMipsLanguageOverride(target);
  const pinnedLanguage =
    legacy && languageOverride === undefined && language !== undefined
      ? {
          language_id: language.languageId,
          compiler_spec_id: language.compilerSpecId ?? "default",
          language_selection: "provider-pinned",
        }
      : {};
  return {
    mips_elf: {
      elf_class: target.mips.elfClass,
      byte_order: target.mips.byteOrder,
      type: target.mips.type,
      flags: target.mips.flags,
      ...(target.mips.type === MIPS_ET_DYN &&
      target.mips.hasInterpreter === true
        ? { has_interpreter: true }
        : {}),
      ...(target.mips.limitations === undefined
        ? {}
        : {
            abi_flags_limitations: target.mips.limitations.map(
              (limitation) => ({ ...limitation }),
            ),
          }),
      abi_flags:
        abi === undefined || abi === null
          ? null
          : {
              version: abi.version,
              isa_level: abi.isaLevel,
              isa_revision: abi.isaRevision,
              gpr_size: abi.gprSize,
              cpr1_size: abi.cpr1Size,
              cpr2_size: abi.cpr2Size,
              fp_abi: abi.fpAbi,
              isa_extension: abi.isaExtension,
              ases: abi.ases,
              flags1: abi.flags1,
              flags2: abi.flags2,
            },
      ...(target.mips.gnuAttributes === undefined
        ? {}
        : {
            gnu_attributes:
              target.mips.gnuAttributes === null
                ? null
                : {
                    fp_abi: target.mips.gnuAttributes.fpAbi,
                    msa: target.mips.gnuAttributes.msa,
                  },
          }),
      ...(target.mips.sharedLoad === undefined
        ? {}
        : {
            shared_load:
              target.mips.sharedLoad.status === "complete"
                ? {
                    status: "complete",
                    ...(target.mips.sharedLoad.declaresSoname === true
                      ? { declares_soname: true }
                      : {}),
                    ...(target.mips.sharedLoad.declaresPie === true
                      ? { declares_pie: true }
                      : {}),
                    relocation_count: target.mips.sharedLoad.relocationCount,
                    relocation_types: [
                      ...target.mips.sharedLoad.relocationTypes,
                    ],
                    symbol_relative_count:
                      target.mips.sharedLoad.symbolRelativeCount,
                  }
                : {
                    status: "unavailable",
                    reason: target.mips.sharedLoad.reason,
                  },
          }),
    },
    ...(imageBase === undefined ? {} : { elf_image_base: imageBase }),
    ...(isGhidraMipsSoftFloatTarget(target)
      ? { mips_soft_float_storage: GHIDRA_MIPS_SOFT_FLOAT_STORAGE }
      : {}),
    mips_support_lane: legacy
      ? isMips1Header(target)
        ? "elf32-exec-mips1-legacy-pinned"
        : "elf32-exec-arch32-legacy-pinned"
      : isDeclaredMips32Exec(target.mips)
        ? "elf32-exec-o32-arch32-standard"
        : isGhidraMips16SharedTarget(target)
          ? "elf32-dyn-o32-arch32r2-mips16-local-rel32"
          : isGhidraMipsStandardSharedTarget(target)
            ? "elf32-dyn-o32-arch32r2-standard"
            : target.mips.type === MIPS_ET_REL
              ? gnuFloatAbi !== undefined &&
                (target.mips.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_32
                ? "elf32-rel-o32-arch32-standard"
                : "elf32-rel-o32-arch32r2-standard"
              : "elf32-exec-o32-arch32r2-standard",
    ...(legacy
      ? { mips_abi_basis: "inferred-o32-assumption" }
      : isDeclaredMips32Exec(target.mips) || gnuFloatAbi !== undefined
        ? { mips_abi_basis: "declared-o32-header" }
        : {}),
    ...(gnuFloatAbi === undefined
      ? {}
      : { mips_fp_abi_basis: "gnu-attribute" }),
    ...pinnedLanguage,
  };
};

/**
 * Bind a committed MIPS profile to the target being imported. The recordless
 * MIPS-I and MIPS32 lanes share one language pin, so the language checks alone
 * cannot detect a profile resolved for a different ISA revision. The profile
 * also carries header metadata used by shipped evidence and snapshots, so a
 * mismatch must be refused before startup rather than attributed to this target.
 */
export const ghidraMipsProfileMismatchReason = (
  target: BinaryTarget,
  parameters: Readonly<Record<string, unknown>>,
  existingProject: boolean,
): string | null => {
  if (target.architecture !== "mips" || target.mips === undefined) return null;
  const expected = ghidraMipsProfileParameters(target);
  // PSP keeps its own loader and lane but still commits target-derived MIPS
  // metadata; bind that metadata without demanding the generic lane name.
  const pspLane = "psp-elf32-exec-eabi32-allegrex";
  const committedLane = parameters.mips_support_lane;
  const expectedLane =
    committedLane === pspLane ? pspLane : expected.mips_support_lane;
  const expectedBasis =
    committedLane === pspLane ? undefined : expected.mips_abi_basis;
  if (
    !existingProject &&
    expectedLane !== undefined &&
    (committedLane !== expectedLane ||
      parameters.mips_abi_basis !== expectedBasis ||
      parameters.mips_fp_abi_basis !== expected.mips_fp_abi_basis)
  )
    return "The committed MIPS analysis lane was resolved for a different target; reopen the target to resolve a new profile.";
  if (
    expected.mips_elf !== undefined &&
    !isDeepStrictEqual(parameters.mips_elf, expected.mips_elf)
  )
    return "The committed MIPS ELF metadata does not match the current target; reopen the target to resolve a new profile.";
  return null;
};

import { isDeepStrictEqual } from "node:util";
import type { GhidraAnalyzerOption } from "../config/ghidraAnalyzerOptions.js";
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
  AFL_ASE_MSA,
  EF_MIPS_32BITMODE,
  EF_MIPS_ABI,
  EF_MIPS_ABI2,
  EF_MIPS_ABI_O32,
  EF_MIPS_ABI_ON32,
  EF_MIPS_ARCH,
  EF_MIPS_ARCH_1,
  EF_MIPS_ARCH_2,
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

const MIPS_FP_ABI_ANY = 0;
const MIPS_FP_ABI_DOUBLE = 1;
const MIPS_FP_ABI_SOFT = 3;
const MIPS_FP_ABI_FPXX = 5;
const MIPS_MSA_ABI_ANY = 0;
const MIPS_MSA_ABI_128 = 1;
const MIPS_ET_REL = 1;
const MIPS_ET_EXEC = 2;
const MIPS_ET_DYN = 3;
const MIPS_RECORDLESS_ALLOWED_FLAGS = EF_MIPS_ARCH | 0x9f;
const DECLARED_O32_OPTIONS = EF_MIPS_NOREORDER | EF_MIPS_PIC | EF_MIPS_CPIC;

const unsupportedRecordlessO32Options = (flags: number): number =>
  flags & EF_MIPS_LOW_OPTIONS & ~DECLARED_O32_OPTIONS;

interface MipsIsa {
  readonly name: string;
  readonly lane: string;
  readonly level: number;
  readonly revision: number;
}

const DECLARED_O32_ISAS: ReadonlyMap<number, MipsIsa> = new Map([
  [EF_MIPS_ARCH_1, { name: "MIPS-I", lane: "arch1", level: 1, revision: 0 }],
  [EF_MIPS_ARCH_2, { name: "MIPS-II", lane: "arch2", level: 2, revision: 0 }],
  [
    EF_MIPS_ARCH_32,
    { name: "MIPS32 Release 1", lane: "arch32", level: 32, revision: 1 },
  ],
  [
    EF_MIPS_ARCH_32R2,
    { name: "MIPS32 Release 2", lane: "arch32r2", level: 32, revision: 2 },
  ],
]);

const headerIsa = ({ flags }: MipsElfMetadata): MipsIsa | undefined =>
  DECLARED_O32_ISAS.get((flags & EF_MIPS_ARCH) >>> 0);

const MIPS_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [MIPS_ET_EXEC, "exec"],
  [MIPS_ET_DYN, "dyn"],
  [MIPS_ET_REL, "rel"],
]);

const declaresStandardO32 = ({ elfClass, flags }: MipsElfMetadata): boolean =>
  elfClass === 32 &&
  (flags & (EF_MIPS_ABI | EF_MIPS_ABI2 | EF_MIPS_ARCH_ASE | EF_MIPS_MACH)) ===
    EF_MIPS_ABI_O32;

const hasStandardO32Header = (metadata: MipsElfMetadata): boolean => {
  const { flags, type } = metadata;
  const arch = (flags & EF_MIPS_ARCH) >>> 0;
  return (
    declaresStandardO32(metadata) &&
    headerIsa(metadata) !== undefined &&
    (type === MIPS_ET_EXEC ||
      type === MIPS_ET_DYN ||
      (type === MIPS_ET_REL &&
        (arch === EF_MIPS_ARCH_32 || arch === EF_MIPS_ARCH_32R2)))
  );
};

const FPXX_LEAST_ISA_LEVEL = 2;

const supportsFpxx = (metadata: MipsElfMetadata): boolean =>
  (headerIsa(metadata)?.level ?? 0) >= FPXX_LEAST_ISA_LEVEL;

const FPXX_ON_MIPS1 =
  "The FPXX floating-point ABI needs MIPS-II or later, and this ELF header declares MIPS-I. The declarations contradict each other.";

const predatesMips32Release2 = ({ flags }: MipsElfMetadata): boolean =>
  (flags & EF_MIPS_ARCH) >>> 0 !== EF_MIPS_ARCH_32R2;

const isGhidraMips16SharedTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  target.mips.type === MIPS_ET_DYN &&
  (target.mips.flags & EF_MIPS_ARCH_ASE) === EF_MIPS_ARCH_ASE_M16;

const isGhidraMipsStandardSharedTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  target.mips.type === MIPS_ET_DYN &&
  (target.mips.flags & EF_MIPS_ARCH_ASE) === 0;

const MIPS_STANDARD_SHARED_RELOCATIONS = new Set([0, 3, 38, 39, 47]);
const MIPS_TLS_RELOCATIONS = new Set([38, 39, 47]);

type RecordlessO32FloatAbi =
  | typeof MIPS_FP_ABI_DOUBLE
  | typeof MIPS_FP_ABI_SOFT
  | typeof MIPS_FP_ABI_FPXX
  | "undeclared";

const recordlessO32FloatAbi = (
  metadata: MipsElfMetadata,
): RecordlessO32FloatAbi | undefined => {
  const attributes = metadata.gnuAttributes;
  if (
    metadata.abiFlags !== null ||
    attributes === undefined ||
    (metadata.limitations?.length ?? 0) !== 0 ||
    !hasStandardO32Header(metadata) ||
    unsupportedRecordlessO32Options(metadata.flags) !== 0 ||
    (attributes?.msa != null &&
      attributes.msa !== MIPS_MSA_ABI_ANY &&
      attributes.msa !== MIPS_MSA_ABI_128) ||
    (attributes?.msa === MIPS_MSA_ABI_128 &&
      attributes.fpAbi === MIPS_FP_ABI_SOFT)
  )
    return undefined;

  const relocatable = metadata.type === MIPS_ET_REL;
  switch (attributes?.fpAbi ?? MIPS_FP_ABI_ANY) {
    case MIPS_FP_ABI_SOFT:
      return MIPS_FP_ABI_SOFT;
    case MIPS_FP_ABI_DOUBLE:
      return relocatable && predatesMips32Release2(metadata)
        ? undefined
        : MIPS_FP_ABI_DOUBLE;
    case MIPS_FP_ABI_FPXX:
      return !supportsFpxx(metadata) ||
        (relocatable && predatesMips32Release2(metadata))
        ? undefined
        : MIPS_FP_ABI_FPXX;
    case MIPS_FP_ABI_ANY:
      return relocatable ? undefined : "undeclared";
    default:
      return undefined;
  }
};

const isGhidraMipsRecordlessO32Target = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  recordlessO32FloatAbi(target.mips) !== undefined;

const isGhidraMipsPinnedO32Target = (target: BinaryTarget): boolean =>
  isGhidraMipsRecordlessO32Target(target) ||
  (target.kind === "executable" &&
    target.architecture === "mips" &&
    target.mips !== undefined &&
    hasStandardO32Header(target.mips) &&
    predatesMips32Release2(target.mips));

export const ghidraMipsLanguageOverride = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined =>
  (isGhidraMips16SharedTarget(target) ||
    hasLegacyMipsHeaderShape(target) ||
    isGhidraMipsPinnedO32Target(target)) &&
  ghidraMipsUnsupportedReason(target) === null &&
  target.architecture === "mips"
    ? {
        languageId: `MIPS:${target.mips.byteOrder === "little" ? "LE" : "BE"}:32:default`,
        compilerSpecId: "default",
      }
    : undefined;

const isOnlyTruncatedSectionTable = (
  limitations?: readonly MipsElfLimitation[],
): boolean =>
  limitations === undefined ||
  limitations.every(
    (limitation) => limitation.kind === "truncated_section_table",
  );

const hasLegacyMipsHeaderShape = (target: BinaryTarget): boolean => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "mips" ||
    target.format !== "elf" ||
    target.mips === undefined
  )
    return false;
  return (
    isRecordlessLegacyMipsExecHeader(target.mips) &&
    target.mips.abiFlags === null &&
    isOnlyTruncatedSectionTable(target.mips.limitations)
  );
};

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
  if (
    attributes.msa !== null &&
    attributes.msa !== MIPS_MSA_ABI_ANY &&
    attributes.msa !== MIPS_MSA_ABI_128
  )
    return `GNU MIPS MSA ABI attribute value ${attributes.msa} is unknown; only 0 (any) and 1 (128-bit MSA) are defined.`;
  if (attributes.msa === MIPS_MSA_ABI_128) {
    const abi = metadata.abiFlags;
    const softFloat =
      abi === null || abi === undefined
        ? attributes.fpAbi === MIPS_FP_ABI_SOFT
        : abi.cpr1Size === 0 && abi.fpAbi === MIPS_FP_ABI_SOFT;
    if (softFloat)
      return "The GNU MIPS MSA ABI attribute declares the 128-bit MSA vector ABI, which contradicts the soft-float declaration; MSA vector registers overlay the floating-point registers.";
  }
  if (metadata.abiFlags === null) {
    const fpAbi = attributes.fpAbi;
    if (
      fpAbi !== null &&
      fpAbi !== MIPS_FP_ABI_ANY &&
      fpAbi !== MIPS_FP_ABI_DOUBLE &&
      fpAbi !== MIPS_FP_ABI_SOFT &&
      fpAbi !== MIPS_FP_ABI_FPXX
    )
      return `GNU floating-point ABI attribute value ${fpAbi} is unsupported without a MIPS ABI flags record.`;
    if (fpAbi === MIPS_FP_ABI_FPXX && !supportsFpxx(metadata))
      return headerIsa(metadata) === undefined
        ? "The ELF header declares an ISA revision without verified GNU FPXX support."
        : FPXX_ON_MIPS1;
    if (fpAbi === MIPS_FP_ABI_SOFT && !declaresStandardO32(metadata))
      return "A GNU soft-float declaration without a MIPS ABI flags record is supported only for standard instructions under a header that declares o32.";
  }
  return null;
};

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
  if (
    standardShared &&
    dynamic?.status === "complete" &&
    (dynamic.declaresPie === true ||
      (metadata.hasInterpreter === true && dynamic.declaresSoname !== true))
  )
    return "MIPS position-independent executables need separate load verification; this lane verifies shared libraries.";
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
  const isa = headerIsa(metadata);
  if (isa === undefined)
    return "This Ghidra MIPS lane requires a MIPS-I, MIPS-II, MIPS32 Release 1 or MIPS32 Release 2 header; other ISA revisions need separate verification.";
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
    if (hasLegacyMipsHeaderShape(target)) {
      const unsupportedFlags =
        (metadata.flags & ~MIPS_RECORDLESS_ALLOWED_FLAGS) >>> 0;
      return unsupportedFlags === 0
        ? null
        : `The recordless MIPS ELF header carries unsupported e_flags bits (0x${unsupportedFlags.toString(16)}).`;
    }
    if (isa.level === 2)
      return "A MIPS-II header must declare the o32 ABI; the recordless legacy admission covers MIPS-I and MIPS32.";
    if (metadata.type !== MIPS_ET_EXEC)
      return "The inferred-o32 legacy admission covers ET_EXEC firmware images only. A recordless relocatable object needs an explicit o32 header and a supported GNU floating-point ABI declaration.";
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
  const earlier = predatesMips32Release2(metadata);
  if (shared && earlier)
    return "MIPS16 shared images require the MIPS32 Release 2 header that this lane verifies.";
  if (!shared && !hasStandardO32Header(metadata))
    return `${isa.name} relocatable objects need separate verification; this lane covers ${isa.name} executables and shared libraries.`;
  const earlierRelocatable = earlier && metadata.type === MIPS_ET_REL;
  const unsupportedOptions = unsupportedRecordlessO32Options(metadata.flags);
  if (
    unsupportedOptions !== 0 &&
    (earlier || (!shared && metadata.abiFlags === null))
  )
    return `This Ghidra MIPS profile does not support ELF header option bits 0x${unsupportedOptions.toString(16)}. The supported options are NOREORDER, PIC and CPIC.`;
  const incomplete = ghidraMipsIncompleteDeclarationsReason(metadata);
  if (incomplete !== null) return incomplete;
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
      return `MIPS shared images require complete dynamic relocation inspection. ${load?.reason ?? "The source declarations have not been inspected."}`;
    if (
      load.relocationTypes.some(
        (type) => !MIPS_STANDARD_SHARED_RELOCATIONS.has(type),
      )
    )
      return "This MIPS shared-image lane verifies R_MIPS_NONE, R_MIPS_REL32 and the R_MIPS_TLS_DTPMOD32/DTPREL32/TPREL32 loader slots only; other dynamic relocation types require separate verification.";
    if (load.prelinkBase !== null)
      return "This MIPS shared image ends with a prelink trailer, which Ghidra prefers over its PT_LOAD link base; prelinked placement requires separate verification.";
  }
  const abi = metadata.abiFlags;
  if (abi === undefined)
    return "The MIPS ABI flags record has not been inspected. Recordless analysis requires confirmed absence.";
  if (abi === null) {
    if (shared || recordlessO32FloatAbi(metadata) !== undefined) return null;
    return earlierRelocatable
      ? "The declared-o32 MIPS32 Release 1 relocatable lane requires a GNU soft-float attribute when the ABI flags record is absent."
      : "MIPS32 Release 2 relocatable objects require an explicit, supported GNU floating-point ABI attribute when the ABI flags record is absent.";
  }
  if (earlierRelocatable)
    return "The declared-o32 MIPS32 Release 1 relocatable lane requires an inspected absence of the ABI flags record; record-bearing objects need separate verification.";
  if (abi.version !== 0)
    return "This Ghidra MIPS lane requires ABI flags version 0; newer record semantics are unsupported.";
  if (abi.isaLevel !== isa.level || abi.isaRevision !== isa.revision)
    return `MIPS ABI flags must agree with the ${isa.name} ISA that the header declares.`;
  if (abi.gprSize !== 1 || abi.cpr2Size !== 0)
    return "This Ghidra MIPS lane requires 32-bit GPRs and no CPR2; other register modes need separate verification.";
  if (abi.fpAbi === MIPS_FP_ABI_FPXX && !supportsFpxx(metadata))
    return FPXX_ON_MIPS1;
  const hardFloat = abi.cpr1Size === 1 && (abi.fpAbi === 1 || abi.fpAbi === 5);
  const softFloat = abi.cpr1Size === 0 && abi.fpAbi === MIPS_FP_ABI_SOFT;
  if (!hardFloat && !softFloat)
    return "This Ghidra MIPS lane admits double-precision or FPXX ABI declarations with 32-bit CPR1, or soft-float without CPR1; single-float, FP64 and unspecified modes need separate verification.";
  if ((abi.ases & AFL_ASE_MSA) !== 0 && softFloat)
    return "MIPS ABI flags declare the MSA ASE together with soft-float; MSA vector registers overlay the floating-point registers, so the declarations contradict each other.";
  if (
    abi.isaExtension !== 0 ||
    (shared && (abi.ases & AFL_ASE_MIPS16) === 0) ||
    (abi.ases & ~((shared ? AFL_ASE_MIPS16 : 0) | AFL_ASE_MSA)) !== 0
  )
    return "MIPS ABI flags declare an ISA extension or ASE outside this profile's verified instruction declarations.";
  if ((abi.flags1 & ~1) !== 0 || abi.flags2 !== 0)
    return "MIPS ABI flags contain unsupported general flags.";
  return null;
};

export const isLegacyMipsAdmission = (target: BinaryTarget): boolean =>
  hasLegacyMipsHeaderShape(target) &&
  ghidraMipsUnsupportedReason(target) === null;

const isMips1Header = (target: BinaryTarget): boolean =>
  target.architecture === "mips" &&
  target.mips !== undefined &&
  (target.mips.flags & EF_MIPS_ARCH) === EF_MIPS_ARCH_1;

const isaBeforeMips32 = (target: BinaryTarget): MipsIsa | undefined => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "mips" ||
    target.mips === undefined ||
    (!hasStandardO32Header(target.mips) && !hasLegacyMipsHeaderShape(target)) ||
    ghidraMipsUnsupportedReason(target) !== null
  )
    return undefined;
  const isa = headerIsa(target.mips);
  return isa !== undefined && isa.level < 32 ? isa : undefined;
};

const MIPS1_LOAD_DELAY =
  "MIPS-I loads take effect one instruction late, and Ghidra's MIPS32 languages do not model that. Where the instruction after a load reads the loaded register, pseudocode shows the new value, but the processor can still use the old one.";

export const ghidraMipsEarlierIsaLimitations = (
  target: BinaryTarget,
  importLanguage?: GhidraLanguageOverride,
  providerPinned = false,
): readonly string[] => {
  const isa = isaBeforeMips32(target);
  if (isa === undefined) return [];
  const declaration = `The ELF header declares the ${isa.name} ISA.`;
  const consequence = `conformance to the ${isa.name} subset is not established from the header alone.`;
  const loadDelay = isMips1Header(target) ? [MIPS1_LOAD_DELAY] : [];
  if (providerPinned)
    return [
      `${declaration} REA pins the generic 32-bit MIPS language, which also decodes later MIPS32 instructions; ${consequence}`,
      ...loadDelay,
    ];
  return [
    importLanguage === undefined
      ? `${declaration} No import language is committed to the profile, so the decoder's ${isa.name} conformance is not established from the header alone.`
      : `${declaration} REA imports it with the caller-selected ${importLanguage.languageId} language, which may decode instructions outside the ${isa.name} subset; ${consequence}`,
    ...loadDelay,
  ];
};

export const GHIDRA_MIPS_SOFT_FLOAT_STORAGE = "o32-soft-float-prototype-v1";

export const isGhidraMipsSoftFloatTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "mips" &&
  ((target.mips.abiFlags?.cpr1Size === 0 &&
    target.mips.abiFlags.fpAbi === MIPS_FP_ABI_SOFT) ||
    recordlessO32FloatAbi(target.mips) === MIPS_FP_ABI_SOFT);

export interface GhidraMipsSoftFloatReport {
  readonly policy: typeof GHIDRA_MIPS_SOFT_FLOAT_STORAGE;
  readonly functions: number;
  readonly definitions: number;
}

export const ghidraMipsSoftFloatFailure = (
  expected: boolean,
  report: GhidraMipsSoftFloatReport | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? "The Ghidra session did not report the committed MIPS soft-float prototype."
      : "The Ghidra session reported MIPS soft-float storage that the profile did not commit.";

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

export const ghidraMipsRecordlessO32Limitations = (
  target: BinaryTarget,
): readonly string[] => {
  if (target.kind !== "executable" || target.architecture !== "mips") return [];
  const fpAbi = recordlessO32FloatAbi(target.mips);
  if (fpAbi === undefined) return [];
  return [
    predatesMips32Release2(target.mips)
      ? `The ELF header declares the ${headerIsa(target.mips)?.name ?? "MIPS"} encoding and o32. Register sizes and ISA extensions specific to the missing ABI flags record remain unrecorded.`
      : "The ELF header declares o32. Without a MIPS ABI flags record, the exact ISA revision is unknown, and register sizes and ISA extensions specific to that record remain unrecorded.",
    fpAbi === "undeclared"
      ? "No GNU attribute or ABI flags record says how the program passes floating-point values. Ghidra's default o32 model can use floating-point registers for them. In a program built for software floating point, float and double arguments and results may therefore be wrong in pseudocode. Check them against the instructions."
      : "The GNU attribute supplies the floating-point ABI.",
    ...(fpAbi === MIPS_FP_ABI_FPXX
      ? [
          "The GNU FPXX attribute permits either floating-point register mode. Ghidra models FPXX with the standard 32-bit register mode for this analysis; the runtime mode is unspecified.",
        ]
      : []),
  ];
};

export const ghidraMipsMsaLimitations = (
  target: BinaryTarget,
): readonly string[] => {
  if (target.kind !== "executable" || target.architecture !== "mips") return [];
  if (target.mips.gnuAttributes?.msa === MIPS_MSA_ABI_128)
    return [
      "The target declares the 128-bit MSA vector ABI. Ghidra's default o32 compiler specification does not model MSA vector argument or return storage, and this lane does not verify MSA instruction decoding, so vector values in pseudocode may be wrong. Check them against the instructions.",
    ];
  if (((target.mips.abiFlags?.ases ?? 0) & AFL_ASE_MSA) !== 0)
    return [
      "The ABI flags record declares the MSA instruction-set extension, but no GNU MSA attribute declares how vector values are passed. This lane does not verify MSA instruction decoding, so vector values in pseudocode may be wrong. Check them against the instructions.",
    ];
  return [];
};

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
    "Shared MIPS ELF: REA loads the image at its ELF link base, so returned addresses equal the addresses readelf and objdump report, not a process's runtime addresses. The source bytes remain unchanged; inspect_native_load_image retains original relocation bytes, loaded memory bytes and provider relocation status.",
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

const GHIDRA_IMAGE_BASE_HEADER_LIMIT = 20;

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

export const ghidraMipsElfImageBaseCommitment = (
  target: BinaryTarget,
): { readonly offset: string; readonly selection: string } | undefined => {
  const imageBase = ghidraMipsElfImageBase(target);
  return imageBase === undefined
    ? undefined
    : { offset: `0x${imageBase}`, selection: "elf-link-base" };
};

const importsMipsLanguage = (
  target: BinaryTarget,
  languageId: unknown,
): boolean =>
  languageId === "auto-from-header"
    ? target.architecture === "mips"
    : typeof languageId === "string" && /^(?:MIPS|Allegrex):/u.test(languageId);

export const ghidraMipsAnalysisThreads = (
  target: BinaryTarget,
  freshImport: {
    readonly platform: NodeJS.Platform;
    readonly languageId: unknown;
  },
  analyzerOptions: readonly GhidraAnalyzerOption[] = [],
): 1 | undefined =>
  freshImport.platform !== "win32" &&
  importsMipsLanguage(target, freshImport.languageId) &&
  !analyzerOptions.some(
    ({ analyzer, option, value }) =>
      analyzer === "MIPS Constant Reference Analyzer" &&
      option === "Max Threads" &&
      typeof value === "number" &&
      value > 1,
  )
    ? 1
    : undefined;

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
  const floatAbi = recordlessO32FloatAbi(target.mips);
  const imageBase = ghidraMipsElfImageBaseCommitment(target);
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
      : isGhidraMips16SharedTarget(target)
        ? "elf32-dyn-o32-arch32r2-mips16-local-rel32"
        : `elf32-${MIPS_TYPE_NAMES.get(target.mips.type) ?? "exec"}-o32-${headerIsa(target.mips)?.lane ?? "arch32r2"}-standard`,
    ...(legacy
      ? { mips_abi_basis: "inferred-o32-assumption" }
      : floatAbi === undefined
        ? {}
        : { mips_abi_basis: "declared-o32-header" }),
    ...(floatAbi === undefined || floatAbi === "undeclared"
      ? {}
      : { mips_fp_abi_basis: "gnu-attribute" }),
    ...pinnedLanguage,
  };
};

interface GhidraMipsProfileMismatch {
  readonly rejection: "mips_lane_mismatch" | "mips_elf_metadata_mismatch";
  readonly reason: string;
}

export const ghidraMipsProfileMismatch = (
  target: BinaryTarget,
  parameters: Readonly<Record<string, unknown>>,
  existingProject: boolean,
): GhidraMipsProfileMismatch | null => {
  if (target.architecture !== "mips" || target.mips === undefined) return null;
  const expected = ghidraMipsProfileParameters(target);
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
    return {
      rejection: "mips_lane_mismatch",
      reason:
        "The committed MIPS analysis lane was resolved for a different target or by another REA version; reopen the target to resolve a new profile.",
    };
  if (
    expected.mips_elf !== undefined &&
    !isDeepStrictEqual(parameters.mips_elf, expected.mips_elf)
  )
    return {
      rejection: "mips_elf_metadata_mismatch",
      reason:
        "The committed MIPS ELF metadata does not match the current target; reopen the target to resolve a new profile.",
    };
  return null;
};

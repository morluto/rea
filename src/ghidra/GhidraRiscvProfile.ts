import type {
  BinaryTarget,
  ElfSectionExtent,
  ElfSectionOverlap,
  ElfSectionWitness,
  RiscvElfMetadata,
  RiscvIsaDeclaration,
  RiscvRv64CodeCandidate,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  riscvAbiName,
  riscvFloatAbi,
  type RiscvFloatAbi,
} from "../domain/riscvIsaDeclaration.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";

export const GHIDRA_RISCV_CALLING_CONVENTION_IDS = [
  "ilp32-prototype-v1",
  "ilp32f-prototype-v1",
] as const;
export type GhidraRiscvCallingConvention =
  (typeof GHIDRA_RISCV_CALLING_CONVENTION_IDS)[number];

const GHIDRA_RISCV_CALLING_CONVENTIONS: Readonly<
  Record<
    GhidraRiscvCallingConvention,
    { readonly abi: string; readonly prototype: string }
  >
> = {
  "ilp32-prototype-v1": { abi: "ilp32", prototype: "__rea_ilp32" },
  "ilp32f-prototype-v1": { abi: "ilp32f", prototype: "__rea_ilp32f" },
};

type GhidraRiscvLoadModel = "exec" | "pie";

interface GhidraRiscvLane {
  readonly elfClass: 32 | 64;
  readonly floatAbi: RiscvFloatAbi;
  readonly loadModels: readonly GhidraRiscvLoadModel[];
  readonly callingConvention?: GhidraRiscvCallingConvention;
  readonly requiredExtensions?: readonly string[];
  readonly excludedExtensions?: {
    readonly names: readonly string[];
    readonly reason: string;
  };
}

const GHIDRA_RISCV_LANES: readonly GhidraRiscvLane[] = [
  { elfClass: 64, floatAbi: "double", loadModels: ["exec", "pie"] },
  { elfClass: 32, floatAbi: "double", loadModels: ["exec", "pie"] },
  {
    elfClass: 32,
    floatAbi: "soft",
    loadModels: ["exec"],
    callingConvention: "ilp32-prototype-v1",
  },
  {
    elfClass: 32,
    floatAbi: "single",
    loadModels: ["exec"],
    callingConvention: "ilp32f-prototype-v1",
    requiredExtensions: ["f"],
    excludedExtensions: {
      names: ["d", "zcd"],
      reason:
        "ilp32f then preserves only the low 32 bits of fs0-fs11 across calls, and Ghidra's model preserves all 64",
    },
  },
];

const ghidraRiscvSupportLane = (lane: {
  readonly elfClass: 32 | 64;
  readonly floatAbi: RiscvFloatAbi;
  readonly loadModel?: GhidraRiscvLoadModel;
}): string =>
  `elf${lane.elfClass}-${lane.loadModel ?? "exec"}-le-${lane.floatAbi}-float-generic-v1`;

const GHIDRA_RISCV32_DECODED_EXTENSIONS: ReadonlySet<string> = new Set([
  "m",
  "a",
  "f",
  "d",
  "c",
  "zicsr",
  "zifencei",
  "zmmul",
  "zaamo",
  "zalrsc",
  "zca",
  "zcf",
  "zcd",
]);

export const GHIDRA_RISCV_LOAD_PREPARATION = "nobits-reservation-overlay-v1";

export interface GhidraRiscvLoadPreparation {
  readonly policy: typeof GHIDRA_RISCV_LOAD_PREPARATION;
  readonly code: ElfSectionExtent & { readonly offset: string };
  readonly reservation: ElfSectionExtent;
}

export interface GhidraPreparedBlock {
  readonly name: string;
  readonly address: string;
  readonly size: string;
  readonly space_before: string;
  readonly space_after: string;
}

export type GhidraRiscvLoadPreparationReport =
  | {
      readonly policy: typeof GHIDRA_RISCV_LOAD_PREPARATION;
      readonly outcome: "moved";
      readonly code: GhidraPreparedBlock & { readonly file_offset: string };
      readonly reservation: GhidraPreparedBlock;
      readonly functions: number;
      readonly entry_points: number;
      readonly reservation_labels: number;
    }
  | {
      readonly policy: typeof GHIDRA_RISCV_LOAD_PREPARATION;
      readonly outcome: "canonical";
      readonly code: GhidraPreparedBlock & { readonly file_offset: string };
    }
  | {
      readonly policy: typeof GHIDRA_RISCV_LOAD_PREPARATION;
      readonly refused: string;
    };

export type GhidraRiscvCallingConventionReport =
  | {
      readonly policy: GhidraRiscvCallingConvention;
      readonly functions: number;
      readonly definitions: number;
    }
  | { readonly policy: GhidraRiscvCallingConvention; readonly refused: string };

export const GHIDRA_RISCV_REFUSAL_MAX_LENGTH = 2048;

const EF_RISCV_RVC = 0x0001;
const EF_RISCV_FLOAT_ABI = 0x0006;
const EF_RISCV_RVE = 0x0008;
const EF_RISCV_TSO = 0x0010;

const ET_REL = 1;
const ET_EXEC = 2;
const ET_DYN = 3;

const EF_RISCV_DECLARED_BITS = EF_RISCV_RVC | EF_RISCV_FLOAT_ABI;

const ghidraRiscvLane = (
  metadata: RiscvElfMetadata,
): GhidraRiscvLane | undefined => {
  const floatAbi = riscvFloatAbi(metadata.flags);
  return GHIDRA_RISCV_LANES.find(
    (lane) => lane.elfClass === metadata.elfClass && lane.floatAbi === floatAbi,
  );
};

const ghidraRiscvFloatAbiRefusal = (metadata: RiscvElfMetadata): string => {
  const floatAbi = riscvFloatAbi(metadata.flags);
  const name = riscvAbiName(metadata.elfClass, floatAbi);
  const admitted = GHIDRA_RISCV_LANES.filter(
    (lane) => lane.elfClass === metadata.elfClass,
  ).map((lane) => `${lane.floatAbi}-float`);
  return `This Ghidra RISC-V lane admits ELF${metadata.elfClass} images that declare the ${
    admitted.length < 3
      ? admitted.join(" or ")
      : `${admitted.slice(0, -1).join(", ")} or ${admitted.slice(-1).join("")}`
  } ABI; the ${floatAbi}-float ABI${
    name === null ? "" : ` (${name})`
  } declared by e_flags has no verified calling-convention policy.`;
};

const ghidraRiscvIsaRefusal = (
  isa: RiscvIsaDeclaration | undefined,
  lane: GhidraRiscvLane,
): string | null => {
  if (isa === undefined)
    return "This RISC-V lane requires the image's .riscv.attributes ISA declaration, which was not inspected.";
  if (isa.status === "absent")
    return "This RISC-V lane requires a Tag_RISCV_arch declaration in .riscv.attributes; the image declares none, so its extensions are unknown.";
  if (isa.status === "unavailable")
    return `This RISC-V lane requires a readable Tag_RISCV_arch declaration: ${isa.reason}.`;
  if (isa.xlen !== 32 || isa.base !== "i")
    return `Tag_RISCV_arch declares ${isa.arch}; this lane requires the RV32I base.`;
  const outside = isa.extensions.filter(
    (extension) => !GHIDRA_RISCV32_DECODED_EXTENSIONS.has(extension),
  );
  if (outside.length > 0)
    return `Tag_RISCV_arch declares extensions outside the set this lane decodes: ${outside.join(
      ", ",
    )}. Ghidra 12.1.4's generic RV32 language implements only ${[
      ...GHIDRA_RISCV32_DECODED_EXTENSIONS,
    ].join(", ")} with p-code; see docs/providers/ghidra-riscv.md.`;
  const missing = (lane.requiredExtensions ?? []).filter(
    (extension) => !isa.extensions.includes(extension),
  );
  const name = riscvAbiName(lane.elfClass, lane.floatAbi);
  if (missing.length > 0)
    return `Tag_RISCV_arch declares ${isa.arch} without ${missing.join(
      ", ",
    )}, which the ${lane.floatAbi}-float ABI${
      name === null ? "" : ` (${name})`
    } declared by e_flags requires.`;
  const exclusion = lane.excludedExtensions;
  const excluded = (exclusion?.names ?? []).filter((extension) =>
    isa.extensions.includes(extension),
  );
  return exclusion === undefined || excluded.length === 0
    ? null
    : `Tag_RISCV_arch declares ${isa.arch} with ${excluded.join(", ")}: ${
        exclusion.reason
      }; see docs/providers/ghidra-riscv.md.`;
};

const sectionLabel = (extent: ElfSectionExtent): string =>
  extent.name === null || extent.name === ""
    ? `section [${extent.index}]`
    : `\`${extent.name}\``;

const witnessLabel = (witness: ElfSectionWitness): string =>
  `${sectionLabel(witness)} (${[
    ...(witness.executable ? ["executable"] : []),
    ...(witness.nobits ? ["NOBITS"] : []),
    `${witness.address}, ${witness.size} bytes`,
  ].join(", ")})`;

const ghidraRiscvSectionOverlapRefusal = (
  overlap: ElfSectionOverlap | undefined,
  loadModel: GhidraRiscvLoadModel,
): string | null => {
  if (overlap === undefined)
    return "This RISC-V lane requires the image's section table, which was not inspected; overlapping sections decide where Ghidra loads code.";
  if (overlap.status === "unavailable")
    return `This RISC-V lane requires a readable section table: ${overlap.reason}.`;
  if (overlap.status === "code-reservation" && loadModel === "pie")
    return `Section ${sectionLabel(overlap.reservation)} reserves the addresses of executable section ${sectionLabel(overlap.code)}; this lane verifies that preparation for fixed-address ET_EXEC images only, so a position-independent executable (PIE) with it needs separate load verification.`;
  if (overlap.status !== "unsupported") return null;
  const [first, second] = overlap.witnesses;
  return `Sections ${witnessLabel(first)} and ${witnessLabel(second)} share addresses, so Ghidra 12.2's ELF loader would put one of them in an overlay address space. This lane prepares only one NOBITS section that starts at an executable PROGBITS section's address and covers it, with no other section overlapping either; see docs/providers/ghidra-riscv.md.`;
};

export const ghidraRiscvUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable" || target.architecture !== "riscv")
    return null;
  const metadata = target.riscv;
  if (target.format !== "elf")
    return "RISC-V analysis requires ELF header metadata; a family name alone does not select an ISA or ABI.";
  if (metadata.byteOrder !== "little")
    return "This Ghidra RISC-V lane supports little-endian images only; Ghidra 12.1.4 ships no big-endian RISC-V language.";
  if (metadata.elfClass !== 32 && metadata.elfClass !== 64)
    return "This Ghidra RISC-V lane requires ELF32 or ELF64; the class decides which generic language is pinned.";
  if ((metadata.flags & EF_RISCV_RVE) !== 0)
    return "EF_RISCV_RVE declares the embedded 16-register ABI (x0-x15), which needs its own processor specification and compiler verification.";
  if ((metadata.flags & EF_RISCV_TSO) !== 0)
    return "EF_RISCV_TSO declares the total-store-order memory model; this lane verifies the baseline model only.";
  if (metadata.type === ET_DYN && !metadata.hasInterpreter)
    return "This Ghidra RISC-V lane supports fixed-address ET_EXEC and position-independent executables (PIE) only; shared libraries without PT_INTERP need separate load verification.";
  if (metadata.type !== ET_EXEC && metadata.type !== ET_DYN)
    return `This Ghidra RISC-V lane supports fixed-address ET_EXEC and position-independent executables (PIE) only; ${
      metadata.type === ET_REL ? "relocatable" : `e_type ${metadata.type}`
    } images need separate load verification.`;
  const lane = ghidraRiscvLane(metadata);
  if (lane === undefined) return ghidraRiscvFloatAbiRefusal(metadata);
  const loadModel: GhidraRiscvLoadModel =
    metadata.type === ET_DYN ? "pie" : "exec";
  if (!lane.loadModels.includes(loadModel))
    return `This Ghidra RISC-V ${lane.floatAbi}-float lane supports fixed-address ET_EXEC only; position-independent executables (PIE) need separate load verification.`;
  const unsupportedFlags = (metadata.flags & ~EF_RISCV_DECLARED_BITS) >>> 0;
  if (unsupportedFlags !== 0)
    return `RISC-V e_flags declares bits outside the verified lane (0x${unsupportedFlags.toString(16)}); reserved or newer declarations are not treated as compatible with this profile.`;
  const isa =
    lane.callingConvention === undefined
      ? null
      : ghidraRiscvIsaRefusal(metadata.isa, lane);
  return (
    isa ?? ghidraRiscvSectionOverlapRefusal(metadata.sectionOverlap, loadModel)
  );
};

export const ghidraRiscvLoadPreparation = (
  target: BinaryTarget,
): GhidraRiscvLoadPreparation | undefined => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "riscv" ||
    ghidraRiscvUnsupportedReason(target) !== null
  )
    return undefined;
  const overlap = target.riscv.sectionOverlap;
  return overlap?.status === "code-reservation"
    ? {
        policy: GHIDRA_RISCV_LOAD_PREPARATION,
        code: overlap.code,
        reservation: overlap.reservation,
      }
    : undefined;
};

const sectionParameters = (
  extent: ElfSectionExtent,
): { [key: string]: JsonValue } => ({
  index: extent.index,
  name: extent.name,
  address: extent.address,
  size: extent.size,
});

export const ghidraRiscvLoadPreparationParameters = (
  preparation: GhidraRiscvLoadPreparation,
): JsonValue => ({
  policy: preparation.policy,
  code: {
    ...sectionParameters(preparation.code),
    offset: preparation.code.offset,
  },
  reservation: sectionParameters(preparation.reservation),
});

export const ghidraRiscvCallingConvention = (
  target: BinaryTarget,
): GhidraRiscvCallingConvention | undefined =>
  target.kind === "executable" &&
  target.architecture === "riscv" &&
  ghidraRiscvUnsupportedReason(target) === null
    ? ghidraRiscvLane(target.riscv)?.callingConvention
    : undefined;

export const ghidraRiscvLanguageOverride = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined =>
  target.kind === "executable" &&
  target.architecture === "riscv" &&
  ghidraRiscvUnsupportedReason(target) === null
    ? {
        languageId: `RISCV:LE:${target.riscv.elfClass}:default`,
        compilerSpecId: "gcc",
      }
    : undefined;

const ghidraRiscvRv64CodeCandidates = (
  target: BinaryTarget,
): readonly RiscvRv64CodeCandidate[] =>
  target.kind === "executable" &&
  target.architecture === "riscv" &&
  target.riscv.elfClass === 32 &&
  riscvFloatAbi(target.riscv.flags) === "double" &&
  !(
    target.riscv.isa?.status === "declared" &&
    (target.riscv.isa.extensions.includes("f") ||
      target.riscv.isa.extensions.includes("d"))
  )
    ? (target.riscv.rv64CodeCandidates ?? [])
    : [];

export const ghidraRiscvMaySelectRv64Language = (
  target: BinaryTarget,
  override: GhidraLanguageOverride,
): boolean =>
  ghidraRiscvRv64CodeCandidates(target).length > 0 &&
  override.languageId === "RISCV:LE:64:default" &&
  (override.compilerSpecId === undefined || override.compilerSpecId === "gcc");

export const ghidraRiscvProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => {
  if (
    target.kind !== "executable" ||
    target.architecture !== "riscv" ||
    target.riscv === undefined
  )
    return {};
  const isPie = target.riscv.type === ET_DYN;
  const floatAbi = riscvFloatAbi(target.riscv.flags);
  const convention = ghidraRiscvCallingConvention(target);
  const preparation = ghidraRiscvLoadPreparation(target);
  const isa = target.riscv.isa;
  const candidates = ghidraRiscvRv64CodeCandidates(target);
  return {
    riscv_elf: {
      elf_class: target.riscv.elfClass,
      byte_order: target.riscv.byteOrder,
      type: target.riscv.type,
      flags: target.riscv.flags,
      float_abi_double: floatAbi === "double",
      rvc_declared: (target.riscv.flags & EF_RISCV_RVC) !== 0,
      rve_declared: (target.riscv.flags & EF_RISCV_RVE) !== 0,
      tso_declared: (target.riscv.flags & EF_RISCV_TSO) !== 0,
      ...(convention === undefined || isa?.status !== "declared"
        ? {}
        : { float_abi: floatAbi, arch: isa.arch }),
      ...(isPie
        ? {
            has_interpreter: true,
            load_model: "pie",
            expected_default_image_base:
              target.riscv.elfClass === 32 ? "0x10000" : "0x100000",
          }
        : {}),
    },
    ...(convention === undefined
      ? {}
      : { riscv_calling_convention: convention }),
    ...(preparation === undefined
      ? {}
      : {
          elf_load_preparation:
            ghidraRiscvLoadPreparationParameters(preparation),
        }),
    riscv_support_lane: ghidraRiscvSupportLane({
      elfClass: target.riscv.elfClass,
      floatAbi,
      ...(isPie ? { loadModel: "pie" } : {}),
    }),
    ...(candidates.length === 0
      ? {}
      : {
          rv64_code_candidates: candidates.map((candidate) => ({
            ...candidate,
          })),
        }),
  };
};

const ghidraRiscvRv64CodeLimitation = (
  target: BinaryTarget,
  selectedLanguage?: GhidraLanguageOverride,
): readonly string[] => {
  const candidates = ghidraRiscvRv64CodeCandidates(target);
  const selected =
    selectedLanguage !== undefined &&
    ghidraRiscvMaySelectRv64Language(target, selectedLanguage);
  if (candidates.length === 0) return [];
  const first = candidates[0]!;
  return [
    `ELF32 code looks like RV64: executable segments contain ${candidates.length} compressed RV64 load/store candidate${candidates.length === 1 ? "" : "s"}, beginning with \`${first.mnemonic}\` (${first.bytes}) at ${first.address} (file offset ${first.fileOffset}). The default RV32 language reads these bits as RV32F floating-point instructions instead, so its pseudocode may lose integer memory accesses. These encodings are shared with RV32F \`c.flw\`/\`c.fsw\` and do not prove RV64; REA reports them only when the ISA declaration does not establish F or D. ${
      selected
        ? "The caller selected `RISCV:LE:64:default` for this file."
        : "The default remains `RISCV:LE:32:default`. To analyze the file as RV64, set `REA_GHIDRA_LANGUAGE_ID=RISCV:LE:64:default` and, optionally, `REA_GHIDRA_COMPILER_SPEC_ID=gcc`, then reopen it."
    }`,
  ];
};

export const ghidraRiscvLimitations = (
  target: BinaryTarget,
  selectedLanguage?: GhidraLanguageOverride,
  callerSelected = selectedLanguage !== undefined,
): readonly string[] => {
  if (target.kind !== "executable" || target.architecture !== "riscv")
    return [];
  const convention = ghidraRiscvCallingConvention(target);
  const floatAbi = riscvFloatAbi(target.riscv.flags);
  const isa = target.riscv.isa;
  const rv64Selected =
    selectedLanguage !== undefined &&
    ghidraRiscvMaySelectRv64Language(target, selectedLanguage);
  return [
    ...ghidraRiscvRv64CodeLimitation(target, selectedLanguage),
    !callerSelected
      ? `RISC-V ELF: REA pins the Ghidra generic \`RISCV:LE:${target.riscv.elfClass}:default\` language with the \`gcc\` compiler specification instead of accepting the loader's header-based choice, which selects \`RISCV:LE:32:AndeStar_v5\` for ordinary RV32 images on Ghidra 12.1.4.`
      : `RISC-V ELF: REA uses the caller-selected Ghidra generic \`${selectedLanguage?.languageId}\` language with the \`${selectedLanguage?.compilerSpecId ?? "language-default"}\` compiler specification instead of the loader's header-based choice, which selects \`RISCV:LE:32:AndeStar_v5\` for ordinary RV32 images on Ghidra 12.1.4.`,
    rv64Selected
      ? "The ELF header declares the ELF32 double-float ABI (ilp32d), but the caller-selected RV64 `gcc` compiler specification does not preserve the ELF32 ilp32d ABI: pointer, `long` and calling-convention widths can differ. The declaration remains an ELF fact; the ABI and calling convention of this override are unverified."
      : convention === undefined
        ? "The generic language models the double-float ABI declared by `e_flags`; the declaration is recorded as an ELF fact and is not evidence of the original compiler or of verified instruction semantics."
        : `The ELF header declares the ${floatAbi}-float ABI (${
            GHIDRA_RISCV_CALLING_CONVENTIONS[convention].abi
          }); the pinned language's compiler specification models ilp32d, so REA applies its \`${
            GHIDRA_RISCV_CALLING_CONVENTIONS[convention].prototype
          }\` prototype instead. The declaration is recorded as an ELF fact and is not evidence of the original compiler.`,
    ...(convention !== undefined && isa?.status === "declared"
      ? [
          `\`.riscv.attributes\` declares \`${isa.arch}\`. Every declared extension is in the set this lane decodes; the declaration does not prove that every instruction belongs to it.`,
        ]
      : []),
    target.riscv.type === ET_DYN
      ? `Position-independent executable (PIE): Ghidra assigns analysis coordinates from its default image base (${target.riscv.elfClass === 32 ? "0x10000" : "0x100000"}). Runtime load addresses and dynamic linker relocation are not executed or verified by this lane.`
      : "Admission reads `e_type` and section overlaps: a fixed-address ET_EXEC declaration does not establish static linkage, and an ET_EXEC image's `PT_INTERP` and dynamic dependencies do not change its admission or analysis.",
  ];
};

export const ghidraRiscvCallingConventionFailure = (
  expected: GhidraRiscvCallingConvention | undefined,
  report: GhidraRiscvCallingConventionReport | undefined,
): string | undefined =>
  expected !== report?.policy
    ? expected === undefined
      ? "The Ghidra session reported a RISC-V calling-convention policy that the profile did not commit."
      : `The Ghidra session did not report the committed RISC-V calling-convention policy ${expected}.`
    : report !== undefined && "refused" in report
      ? `RISC-V calling-convention policy ${report.policy} refused this image, so REA does not serve its analysis: ${report.refused} See docs/providers/ghidra-riscv.md.`
      : undefined;

export const GHIDRA_RISCV_HIDDEN_REFERENCE_LIMITATION =
  "Ghidra shows a C++ class with a non-trivial copy constructor or destructor as passed by value, although compilers pass it through a hidden pointer. REA cannot detect such a signature, so its storage is unverified.";

export const GHIDRA_RISCV_SOURCE_LANGUAGE_LIMITATION =
  "REA refuses an image whose DWARF compile units define functions in a language other than C, C++ or assembly, because the prototype models the C psABI. Functions that no DWARF compile unit describes, such as every function of a stripped image, are not checked and are taken to follow the C psABI.";

export const GHIDRA_RISCV_ERASED_TYPE_LIMITATION =
  "Ghidra's DWARF import erases two ilp32f distinctions, and REA does not refuse them, so their storage is unverified. A GNU vector in a structure shows as an array of floats, although compilers use integer registers. `_Atomic(float)` shows as a `float`, which matches GCC, although Clang uses integer registers.";

export const ghidraRiscvCallingConventionLimitations = (
  expected: GhidraRiscvCallingConvention | undefined,
  report?: GhidraRiscvCallingConventionReport,
): readonly string[] => {
  if (expected === undefined) return [];
  const { abi, prototype } = GHIDRA_RISCV_CALLING_CONVENTIONS[expected];
  return [
    `RISC-V ${abi}: Ghidra's generic RV32 compiler specification models ilp32d. After analysis REA installs a program-specific \`${prototype}\` prototype, derived from the default prototype by policy ${expected} (docs/providers/ghidra-riscv.md), and assigns it with dynamic storage to every function, external function and function definition. Thunks follow their targets.`,
    ...(report === undefined || "refused" in report
      ? []
      : [
          `RISC-V calling-convention outcome: ${report.functions} functions and ${report.definitions} function definitions use ${prototype}.`,
        ]),
    "Ghidra recovers a variadic call's arguments from the registers the caller writes, not from their types: a padding register can appear as an argument, and arguments after an unwritten register are omitted.",
    GHIDRA_RISCV_SOURCE_LANGUAGE_LIMITATION,
    GHIDRA_RISCV_HIDDEN_REFERENCE_LIMITATION,
    ...(expected === "ilp32f-prototype-v1"
      ? [GHIDRA_RISCV_ERASED_TYPE_LIMITATION]
      : []),
  ];
};

type PreparedSpaces = readonly [
  before: "default" | "overlay",
  after: "default" | "overlay",
];

const preparedMismatch = (
  committed: ElfSectionExtent & { readonly offset?: string },
  block: GhidraPreparedBlock & { readonly file_offset?: string },
  [before, after]: PreparedSpaces,
  defaultSpace: string,
): string | undefined => {
  const coordinate = (
    [
      ["address", committed.address, block.address],
      ["size", committed.size, block.size],
      ["file offset", committed.offset, block.file_offset],
    ] as const
  ).find(
    ([, expected, reported]) => expected !== undefined && expected !== reported,
  );
  if (coordinate !== undefined)
    return `${sectionLabel(committed)}: Ghidra's block reports ${coordinate[0]} ${String(coordinate[2])}, not ${coordinate[1]}`;
  const space = (
    [
      ["before", before, block.space_before],
      ["after", after, block.space_after],
    ] as const
  ).find(
    ([, expected, reported]) =>
      (reported === defaultSpace) !== (expected === "default"),
  );
  return space === undefined
    ? undefined
    : `${sectionLabel(committed)}: Ghidra's block reports space \`${space[2]}\` ${space[0]} the preparation, not ${space[1] === "default" ? `the default space \`${defaultSpace}\`` : "an overlay space"}`;
};

export const ghidraRiscvLoadPreparationFailure = (
  expected: GhidraRiscvLoadPreparation | undefined,
  report: GhidraRiscvLoadPreparationReport | undefined,
  defaultSpace: string,
): string | undefined => {
  if (expected === undefined)
    return report === undefined
      ? undefined
      : "The Ghidra session reported a RISC-V load preparation that the profile did not commit.";
  if (report !== undefined && "refused" in report)
    return `REA could not prepare Ghidra's memory map for ${sectionLabel(expected.code)}: ${report.refused}`;
  if (report === undefined || report.policy !== expected.policy)
    return `The Ghidra session did not report the committed RISC-V load preparation ${expected.policy}.`;
  const moved = report.outcome === "moved";
  let mismatch = preparedMismatch(
    expected.code,
    report.code,
    [moved ? "overlay" : "default", "default"],
    defaultSpace,
  );
  if (mismatch === undefined && moved)
    mismatch = preparedMismatch(
      expected.reservation,
      report.reservation,
      ["default", "overlay"],
      defaultSpace,
    );
  return mismatch === undefined
    ? undefined
    : `The RISC-V load preparation did not act on the committed sections. ${mismatch}.`;
};

export const ghidraRiscvLoadPreparationLimitations = (
  expected: GhidraRiscvLoadPreparation | undefined,
  report?: GhidraRiscvLoadPreparationReport,
): readonly string[] => {
  if (expected === undefined) return [];
  const code = sectionLabel(expected.code);
  const reservation = sectionLabel(expected.reservation);
  return [
    `RISC-V ELF load layout: NOBITS section ${reservation} reserves the addresses of executable section ${code} (${expected.code.address}, ${expected.code.size} bytes). When the reservation follows the code in the section table, Ghidra 12.2's ELF loader puts the code in an overlay address space, which its DWARF import, call-frame entries and default-space references do not reach; see docs/providers/ghidra-riscv.md.`,
    report === undefined || "refused" in report
      ? `Before analysis REA moves ${code} out of such an overlay into the default address space, with the same file bytes and offsets, and keeps ${reservation} as an uninitialized overlay.`
      : report.outcome === "moved"
        ? `RISC-V load preparation outcome: before analysis REA moved ${code} from overlay space \`${report.code.space_before}\` into default space \`${report.code.space_after}\`, with the same file bytes and offsets, and kept ${reservation} as uninitialized overlay space \`${report.reservation.space_after}\`. Functions in the moved block: ${report.functions}; entry points: ${report.entry_points}; labels in the overlay: ${report.reservation_labels}.`
        : `RISC-V load preparation outcome: Ghidra loaded ${code} in default space \`${report.code.space_after}\`, so REA changed nothing.`,
  ];
};

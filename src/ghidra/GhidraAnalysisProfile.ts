import type { ArtifactResourceScope } from "../resources/index.js";
import type {
  AnalysisProfileResolution,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { createFunctionCoordinateContext } from "../domain/native/functionCoordinateContext.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import { hexLiteral } from "../domain/hexLiteral.js";
import { intelHexProgramRecovery } from "../domain/providerAlternativeRecovery.js";
import { binaryTargetSelection } from "../domain/targetIdentity.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import type {
  BinaryTarget,
  MachODebugCompanion,
} from "../domain/binaryTargetTypes.js";
import {
  machODebugCompanionCommitmentSchema,
  type MachODebugCompanionCommitment,
} from "../domain/machoDebugCompanion.js";
import { cancelledBy, unsupportedTarget } from "../domain/analysisErrorCore.js";
import { resolveGhidraComImport } from "./GhidraComImport.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import { ghidraDisabledAnalyzerPreset } from "./GhidraDisabledAnalyzers.js";
import type { GhidraAnalyzerOption } from "../config/ghidraAnalyzerOptions.js";
import {
  ghidraProducerIdentity,
  ghidraIntelHexProducerIdentity,
} from "./GhidraProducerIdentity.js";
import type {
  AvailableGhidraInstallation,
  GhidraInstallationInspection,
} from "./GhidraInstallation.js";
import {
  isLegacyMipsAdmission,
  ghidraMipsAnalysisThreads,
  ghidraMipsProfileParameters,
  ghidraMipsLanguageOverride,
  isGhidraMipsGnuFloatTarget,
} from "./GhidraMipsProfile.js";
import {
  ghidraRiscvLanguageOverride,
  ghidraRiscvProfileParameters,
} from "./GhidraRiscvProfile.js";
import {
  ghidraXtensaLanguageUnsupportedReason,
  ghidraXtensaProfileParameters,
} from "./GhidraXtensaProfile.js";
import {
  ghidraPowerPcLanguage,
  ghidraPowerPcProfileParameters,
} from "./GhidraPowerPcProfile.js";
import {
  ghidraArmLanguageOverride,
  ghidraArmProfileParameters,
} from "./GhidraArmProfile.js";
import {
  GHIDRA_PROCESSOR_LABELS_NOT_APPLIED,
  GHIDRA_RAW_ENTRY_CONTEXT,
  ghidraRawBinaryLanguage,
  ghidraVariantProcessorLabels,
} from "./GhidraRawBinaryLanguage.js";
import { isLegacyRawLoad, rawLoadIdentity } from "../domain/rawBinary.js";
import {
  GHIDRA_GAMECUBE_DOL_LANGUAGE,
  ghidraDolLanguage,
  ghidraDolLanguageUnsupportedReason,
  ghidraDolProfileParameters,
} from "./GhidraDolProfile.js";

import { ghidraProcessorUnsupportedReason } from "./GhidraProcessorAdmission.js";
import { isGhidraPspTarget } from "./GhidraPspProfile.js";
import { resolveGhidraPspExtension } from "./GhidraPspExtension.js";
import {
  NATIVE_AOT_MAX_REPORT_BYTES,
  NATIVE_AOT_MAX_SOURCE_BYTES,
  NATIVE_AOT_MAX_WORKING_MEMORY_BYTES,
  NATIVE_AOT_BASE_WORK_UNITS,
  NATIVE_AOT_WORK_UNITS_PER_SOURCE_BYTE,
} from "../domain/native/nativeAotPe.js";

const sharedAnalysisSemantics = (producer = ghidraProducerIdentity) => ({
  producer: producer(),
  annotation_policy: "atomic-function-entry-metadata",
});
const loaderRelocationSemantics = "volatile-unapplied-relocation-destinations";
const readOnlyLoaderRelocationSemantics = "read-only-relocation-limitations";

export const ghidraPinnedLanguage = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined =>
  target.format === "intel-hex-program"
    ? ghidraRawBinaryLanguage("arm", target.intelHex.selection.variant)
    : (ghidraMipsLanguageOverride(target) ??
      ghidraArmLanguageOverride(target) ??
      ghidraRiscvLanguageOverride(target) ??
      ghidraPowerPcLanguage(target));

/** Keep the verified compiler when the GNU FP lane's caller sets only its language. */
export const ghidraEffectiveImportLanguage = (
  target: BinaryTarget,
  configured: GhidraLanguageOverride | undefined,
  pinned: GhidraLanguageOverride | undefined,
): GhidraLanguageOverride | undefined =>
  configured !== undefined &&
  configured.compilerSpecId === undefined &&
  pinned?.languageId === configured.languageId &&
  isGhidraMipsGnuFloatTarget(target)
    ? pinned
    : (configured ?? pinned);

const languageOverrideConflict = (
  override: GhidraLanguageOverride,
  constraint: string,
  pinned?: GhidraLanguageOverride,
): ConfigurationError =>
  new ConfigurationError(constraint, {
    settings: [
      ...(pinned?.languageId === override.languageId
        ? []
        : [{ setting: "REA_GHIDRA_LANGUAGE_ID", constraint }]),
      ...(override.compilerSpecId === undefined ||
      pinned?.compilerSpecId === override.compilerSpecId
        ? []
        : [{ setting: "REA_GHIDRA_COMPILER_SPEC_ID", constraint }]),
    ],
  });

const binaryLoaderPolicy = (
  target: Extract<
    BinaryTarget,
    { format: "raw-binary" | "gamecube-dol" | "intel-hex-program" }
  >,
  installation: GhidraInstallationInspection,
): Readonly<Record<string, JsonValue>> => ({
  target_kind: target.kind,
  target_format: target.format,
  architecture: target.architecture,
  available_architectures: [...target.availableArchitectures].sort(),
  import_mode: "ephemeral-source-immutable",
  ...sharedAnalysisSemantics(
    target.format === "intel-hex-program"
      ? ghidraIntelHexProducerIdentity
      : ghidraProducerIdentity,
  ),
  no_return_repair:
    installation.platform === "win32"
      ? "disabled-windows-p0"
      : "returning-imports-decoded-return",
  process_launch:
    installation.platform === "win32"
      ? "official-headless-script"
      : "inspected-jvm-launch-support",
  decompiler_jump_loads: true,
});

export const ghidraContainerRecovery = (
  target: BinaryTarget,
  platform: NodeJS.Platform,
): string | undefined =>
  target.format === "intel-hex" && platform !== "win32"
    ? intelHexProgramRecovery()
    : undefined;

export const ghidraIntelHexUnsupportedReason = (
  target: BinaryTarget,
  platform: NodeJS.Platform,
): string | null =>
  target.format === "intel-hex-program" && platform === "win32"
    ? "Ghidra opens Intel HEX programs on Linux and macOS. To inspect the original file, use open_binary with only its path, then inspect_artifact."
    : null;

export const resolveGhidraAnalysisProfile = async (
  target: BinaryTarget,
  identity: ProviderIdentity,
  installation: GhidraInstallationInspection,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  languageOverride?: GhidraLanguageOverride,
  analysis: GhidraAnalysisOverrides = {},
): Promise<Result<AnalysisProfileResolution, AnalysisError>> => {
  if (signal?.aborted === true)
    return Promise.resolve(err(cancelledBy("open_binary", signal)));
  if (target.kind !== "executable")
    return Promise.resolve(ok({ profile: null }));
  if (installation.status === "unavailable")
    return Promise.resolve(
      err(new ProviderAdapterError(identity.id, "resolve_analysis_profile")),
    );
  if (target.format === "intel-hex-program") {
    const reason = ghidraIntelHexUnsupportedReason(
      target,
      installation.platform,
    );
    if (reason !== null)
      return err(
        unsupportedTarget(
          "resolve_analysis_profile",
          target.path,
          target.format,
          reason,
        ),
      );
    const result = resolveGhidraIntelHexAnalysisProfile(
      target,
      identity,
      installation,
      languageOverride,
      analysis,
    );
    return result.ok ? ok({ profile: result.value }) : result;
  }
  const processorReason = ghidraProcessorUnsupportedReason(target);
  if (processorReason !== null)
    return Promise.resolve(
      err(
        unsupportedTarget(
          "resolve_analysis_profile",
          target.path,
          target.format,
          processorReason,
        ),
      ),
    );
  if (isGhidraPspTarget(target) && languageOverride !== undefined)
    return err(
      languageOverrideConflict(
        languageOverride,
        "The bounded PSP Allegrex profile does not accept processor or compiler specification overrides.",
      ),
    );
  const pspExtension = isGhidraPspTarget(target)
    ? await resolveGhidraPspExtension(installation, resources, signal)
    : null;
  if (pspExtension !== null && !pspExtension.ok) return pspExtension;
  const provider = { ...identity, version: installation.providerVersion };
  const createProfile = (parameters: Readonly<Record<string, JsonValue>>) => {
    const threads = ghidraMipsAnalysisThreads(
      target,
      {
        platform: installation.platform,
        languageId: parameters.language_id,
      },
      analysis.analyzerOptions,
    );
    return createGhidraProfile(
      provider,
      {
        ...parameters,
        ...(threads === undefined ? {} : { analysis_threads: threads }),
      },
      target,
    );
  };
  const analyzerParameters = ghidraAnalyzerParameters(analysis);
  if (target.format === "gamecube-dol") {
    const reason = ghidraDolLanguageUnsupportedReason(languageOverride);
    if (reason !== null && languageOverride !== undefined)
      return Promise.resolve(
        err(
          languageOverrideConflict(languageOverride, reason, {
            languageId: GHIDRA_GAMECUBE_DOL_LANGUAGE.languageId,
            ...(languageOverride.compilerSpecId === undefined
              ? {}
              : { compilerSpecId: languageOverride.compilerSpecId }),
          }),
        ),
      );
    const language = ghidraDolLanguage(languageOverride);
    return Promise.resolve(
      ok({
        profile: createProfile({
          ...binaryLoaderPolicy(target, installation),
          loader: "BinaryLoader",
          language_id: language.languageId,
          compiler_spec_id: language.compilerSpecId ?? "language-default",
          language_selection:
            languageOverride === undefined ? "provider-pinned" : "configured",
          entry_point: target.entryPoint,
          ...ghidraDolProfileParameters(target.dol),
          ...analyzerParameters,
        }),
      }),
    );
  }
  if (target.format === "raw-binary") {
    if (languageOverride !== undefined)
      return Promise.resolve(
        err(
          languageOverrideConflict(
            languageOverride,
            "Processor or compiler specification overrides cannot replace the admitted raw-binary import.",
          ),
        ),
      );
    const { rawLoad } = target;
    const language = ghidraRawBinaryLanguage(
      target.architecture,
      rawLoad.architectureVariant,
    );
    const identity = rawLoadIdentity(rawLoad);
    const processorLabels = ghidraVariantProcessorLabels(
      rawLoad.architectureVariant,
    );
    return Promise.resolve(
      ok({
        profile: createProfile({
          ...binaryLoaderPolicy(target, installation),
          loader: "BinaryLoader",
          language_id: language.languageId,
          compiler_spec_id: language.compilerSpecId,
          language_selection: "caller-supplied",
          ...(identity === undefined
            ? { entry_point: rawLoad.entryPoint }
            : { raw_load: identity }),
          ...(rawLoad.entryIsaMode === undefined
            ? {}
            : {
                entry_context:
                  GHIDRA_RAW_ENTRY_CONTEXT[rawLoad.entryIsaMode].commitment,
              }),
          ...(processorLabels === undefined
            ? {}
            : { processor_labels: processorLabels }),
          ...analyzerParameters,
        }),
      }),
    );
  }
  const dosMz = target.format === "dos-mz";
  const dosCom = target.format === "dos-com";
  const dos = dosMz || dosCom;
  const pinnedLanguage = ghidraPinnedLanguage(target);
  const xtensaLanguageReason = ghidraXtensaLanguageUnsupportedReason(
    target,
    languageOverride?.languageId,
  );
  if (xtensaLanguageReason !== null && languageOverride !== undefined)
    return err(
      languageOverrideConflict(languageOverride, xtensaLanguageReason, {
        languageId: "Xtensa:LE:32:default",
        ...(languageOverride.compilerSpecId === undefined
          ? {}
          : { compilerSpecId: languageOverride.compilerSpecId }),
      }),
    );
  const callerMaySelectLegacyMipsLanguage =
    target.architecture === "mips" && isLegacyMipsAdmission(target);
  if (
    pinnedLanguage !== undefined &&
    target.architecture !== "powerpc" &&
    target.architecture !== "arm" &&
    !callerMaySelectLegacyMipsLanguage &&
    languageOverride !== undefined &&
    (languageOverride.languageId !== pinnedLanguage.languageId ||
      (languageOverride.compilerSpecId !== undefined &&
        languageOverride.compilerSpecId !== pinnedLanguage.compilerSpecId))
  )
    return err(
      languageOverrideConflict(
        languageOverride,
        `The caller-selected processor or compiler specification is outside the verified ${
          target.architecture === "riscv"
            ? "generic little-endian RISC-V"
            : "endian-matched MIPS32"
        } profile. The requested override has not been changed.`,
        pinnedLanguage,
      ),
    );
  const selectedLanguage = ghidraEffectiveImportLanguage(
    target,
    languageOverride,
    pinnedLanguage,
  );
  if (dos && languageOverride !== undefined)
    return Promise.resolve(
      err(
        languageOverrideConflict(
          languageOverride,
          "Processor or compiler specification overrides cannot replace the admitted DOS real-mode import.",
        ),
      ),
    );
  const debugCompanion = ghidraTargetDebugCompanion(target);
  const comImport = dosCom
    ? await resolveGhidraComImport(target, resources, signal)
    : undefined;
  if (comImport !== undefined && !comImport.ok) return comImport;
  const com = comImport?.ok === true ? comImport.value : undefined;
  return Promise.resolve(
    ok({
      profile: createProfile({
        target_kind: target.kind,
        target_format: target.format,
        ...(target.format === "pe"
          ? {
              executable_role: target.executableRole ?? null,
              managed: target.managed ?? null,
              native_aot_metadata: {
                source_bytes: NATIVE_AOT_MAX_SOURCE_BYTES,
                base_work_units: NATIVE_AOT_BASE_WORK_UNITS,
                work_units_per_source_byte:
                  NATIVE_AOT_WORK_UNITS_PER_SOURCE_BYTE,
                working_memory_bytes: NATIVE_AOT_MAX_WORKING_MEMORY_BYTES,
                report_bytes: NATIVE_AOT_MAX_REPORT_BYTES,
              },
            }
          : {}),
        architecture: target.architecture ?? null,
        available_architectures: [
          ...(target.availableArchitectures ?? []),
        ].sort(),
        ...(debugCompanion !== undefined
          ? {
              debug_companion: {
                source_path: debugCompanion.sourcePath,
                uuid: debugCompanion.uuid,
                member_sha256: debugCompanion.memberSha256,
              },
            }
          : {}),
        import_mode: "ephemeral-source-immutable",
        ...(installation.platform === "win32" &&
        target.format === "pe" &&
        (target.architecture === "arm" || target.architecture === "arm64")
          ? {
              windows_arm_pe_import:
                selectedLanguage === undefined
                  ? "loader-selected-language"
                  : "explicit-language",
              windows_arm_pe_machine: target.peMachine ?? null,
            }
          : {}),
        ...sharedAnalysisSemantics(),
        loader_relocation_semantics:
          installation.platform === "win32"
            ? readOnlyLoaderRelocationSemantics
            : loaderRelocationSemantics,
        no_return_repair:
          installation.platform === "win32"
            ? "disabled-windows-p0"
            : "returning-imports-decoded-return",
        process_launch:
          installation.platform === "win32"
            ? "official-headless-script"
            : "inspected-jvm-launch-support",
        decompiler_jump_loads: true,
        loader: dosMz
          ? "MzLoader"
          : com !== undefined
            ? com.loader
            : "auto-from-header",
        language_id: dos
          ? "x86:LE:16:Real Mode"
          : (selectedLanguage?.languageId ?? "auto-from-header"),
        compiler_spec_id: dos
          ? "default"
          : selectedLanguage === undefined
            ? "auto-default"
            : (selectedLanguage.compilerSpecId ?? "language-default"),
        ...(languageOverride === undefined
          ? pinnedLanguage === undefined
            ? {}
            : { language_selection: "provider-pinned" }
          : { language_selection: "configured" }),
        ...(dos
          ? {
              load_segment: com?.loadSegment ?? "0x1000",
              address_coordinates: "linear-byte-offset",
              ...(com === undefined ? {} : { load_address: com.loadAddress }),
            }
          : {}),
        ...(com === undefined
          ? {}
          : {
              entry_offset: "0x100",
              register_context: {
                CS: com.segmentRegister,
                DS: com.segmentRegister,
                ES: com.segmentRegister,
                SS: com.segmentRegister,
              },
              ...(com.fallback === undefined
                ? {}
                : { loader_fallback: com.fallback }),
            }),
        ...analyzerParameters,
        ...ghidraMipsProfileParameters(target, languageOverride),
        ...ghidraArmProfileParameters(target),
        ...ghidraRiscvProfileParameters(target),
        ...ghidraXtensaProfileParameters(target),
        ...ghidraPowerPcProfileParameters(target),
        ...(pspExtension?.ok === true
          ? {
              mips_support_lane: "psp-elf32-exec-eabi32-allegrex",
              loader: "PspElfLoader",
              language_id: "Allegrex:LE:32:default",
              compiler_spec_id: "default",
              psp_extension: { ...pspExtension.value },
            }
          : {}),
      }),
    }),
  );
};

export const ghidraTargetDebugCompanion = (
  target: BinaryTarget,
): MachODebugCompanion | undefined =>
  target.format === "mach-o" || target.format === "mach-o-universal"
    ? target.debugCompanion
    : undefined;

export const ghidraDebugCompanionCommitmentSchema =
  machODebugCompanionCommitmentSchema;
export type GhidraDebugCompanionCommitment = MachODebugCompanionCommitment;

export const sameGhidraDebugCompanion = (
  committed: GhidraDebugCompanionCommitment | undefined,
  companion: MachODebugCompanion | undefined,
): boolean =>
  committed === undefined || companion === undefined
    ? committed === companion
    : committed.source_path === companion.sourcePath &&
      committed.uuid === companion.uuid &&
      committed.member_sha256 === companion.memberSha256;

export const ghidraProfileLanguageOverride = (
  parameters: Readonly<Record<string, unknown>>,
): GhidraLanguageOverride | undefined => {
  if (
    parameters.language_selection !== "configured" &&
    parameters.language_selection !== "provider-pinned"
  )
    return undefined;
  const languageId = parameters.language_id;
  const compilerSpecId = parameters.compiler_spec_id;
  if (typeof languageId !== "string" || typeof compilerSpecId !== "string")
    return undefined;
  return compilerSpecId === "language-default"
    ? { languageId }
    : { languageId, compilerSpecId };
};

export const ghidraProfilePinnedLanguage = (
  parameters: Readonly<Record<string, unknown>>,
): GhidraLanguageOverride | undefined =>
  parameters.language_selection === "provider-pinned"
    ? ghidraProfileLanguageOverride(parameters)
    : undefined;

export interface GhidraAnalysisOverrides {
  readonly disabledAnalyzers?: readonly string[];
  readonly analyzerOptions?: readonly GhidraAnalyzerOption[];
}

export const resolveGhidraIntelHexAnalysisProfile = (
  target: Extract<BinaryTarget, { format: "intel-hex-program" }>,
  identity: ProviderIdentity,
  installation: AvailableGhidraInstallation,
  languageOverride?: GhidraLanguageOverride,
  analysis: GhidraAnalysisOverrides = {},
): Result<ReturnType<typeof createAnalysisProfile>, AnalysisError> => {
  if (languageOverride !== undefined)
    return err(
      languageOverrideConflict(
        languageOverride,
        "The selected Intel HEX program fixes its processor and compiler specification.",
      ),
    );
  const selection = binaryTargetSelection(target);
  if (selection?.kind !== "addressed-program")
    throw invariantViolation("An Intel HEX program must commit its selection");

  const { intelHex } = target;
  const language = ghidraRawBinaryLanguage(
    target.architecture,
    selection.architecture_variant,
  );
  const interpretation = {
    language_id: language.languageId,
    compiler_spec_id: language.compilerSpecId,
    default_address_space: language.defaultAddressSpace,
    addressable_unit_size: 1,
    image_base: "0x0",
  };
  const coordinates = createFunctionCoordinateContext({
    selection_version: selection.version,
    ...interpretation,
    regions: intelHex.regions.map(({ ordinal, start, length, sha256 }) => ({
      source_ordinal: ordinal,
      byte_address: hexLiteral(start),
      length,
      initialized: true,
      sha256,
    })),
  });
  return ok(
    createAnalysisProfile(
      { ...identity, version: installation.providerVersion },
      {
        ...binaryLoaderPolicy(target, installation),
        loader: "BinaryLoader",
        ...interpretation,
        language_selection: "provider-pinned",
        target_selection: selection,
        carrier_sha256: target.sha256,
        packed_sha256: target.packedSha256,
        entry_point: hexLiteral(intelHex.resetAddress),
        entry_context: GHIDRA_RAW_ENTRY_CONTEXT.thumb.commitment,
        region_permissions: "rwx",
        processor_labels: GHIDRA_PROCESSOR_LABELS_NOT_APPLIED,
        ...ghidraAnalyzerParameters(analysis),
        function_coordinate_context: coordinates,
      },
    ),
  );
};

const ghidraAnalyzerParameters = ({
  disabledAnalyzers,
  analyzerOptions,
}: GhidraAnalysisOverrides): Readonly<Record<string, JsonValue>> => {
  const disabled =
    disabledAnalyzers === undefined || disabledAnalyzers.length === 0
      ? undefined
      : disabledAnalyzers;
  const options =
    analyzerOptions === undefined || analyzerOptions.length === 0
      ? undefined
      : analyzerOptions;
  const preset = `${
    disabled === undefined
      ? "ghidra-default"
      : ghidraDisabledAnalyzerPreset(disabled)
  }${options === undefined ? "" : "+analyzer-options"}`;
  return disabled === undefined && options === undefined
    ? { analyzer_preset: preset }
    : {
        analyzer_preset: preset,
        analysis_options: {
          ...(disabled === undefined
            ? {}
            : { disabled_analyzers: [...disabled] }),
          ...(options === undefined
            ? {}
            : {
                analyzer_options: options.map(
                  ({ analyzer, option, value }) => ({
                    analyzer,
                    option,
                    value,
                  }),
                ),
              }),
        },
      };
};

export const sameGhidraLanguageOverride = (
  left: GhidraLanguageOverride | undefined,
  right: GhidraLanguageOverride | undefined,
): boolean =>
  left?.languageId === right?.languageId &&
  left?.compilerSpecId === right?.compilerSpecId;

export const ghidraProfileDisabledAnalyzers = (
  parameters: Readonly<Record<string, unknown>>,
): readonly string[] | undefined => {
  const options = parameters.analysis_options;
  if (typeof options !== "object" || options === null) return undefined;
  const disabled = (options as Record<string, unknown>).disabled_analyzers;
  if (!Array.isArray(disabled)) return undefined;
  return disabled.every((name) => typeof name === "string")
    ? (disabled as readonly string[])
    : undefined;
};

export const sameGhidraDisabledAnalyzers = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length &&
      left.every((name, index) => name === right[index]);

const createGhidraProfile = (
  provider: Parameters<typeof createAnalysisProfile>[0],
  parameters: Readonly<Record<string, JsonValue>>,
  target: BinaryTarget,
) =>
  createAnalysisProfile(provider, {
    ...parameters,
    ...(target.kind === "executable" && target.format !== "mach-o-universal"
      ? {
          function_coordinate_context: createFunctionCoordinateContext({
            loader: parameters.loader ?? null,
            language_id: parameters.language_id ?? null,
            compiler_spec_id: parameters.compiler_spec_id ?? null,
            load_segment: parameters.load_segment ?? null,
            address_coordinates: parameters.address_coordinates ?? null,
            ...(target.format === "raw-binary" &&
            !isLegacyRawLoad(target.rawLoad)
              ? { base_address: target.rawLoad.baseAddress }
              : { entry_point: parameters.entry_point ?? null }),
            ...(parameters.entry_context === undefined
              ? {}
              : { entry_context: parameters.entry_context }),
          }),
        }
      : {}),
  });

export const existingGhidraAnalysisProfile = (
  target: BinaryTarget,
  provider: Parameters<typeof createAnalysisProfile>[0],
  project: JsonValue,
) => {
  const mipsElf = ghidraMipsProfileParameters(target).mips_elf;
  return createAnalysisProfile(provider, {
    target_kind: target.kind,
    target_format: target.format,
    architecture: target.architecture ?? null,
    ...(mipsElf === undefined ? {} : { mips_elf: mipsElf }),
    import_mode: "existing-project-private-copy",
    ...sharedAnalysisSemantics(),
    selected_project_relationship_coverage: "prior-analysis-unknown",
    annotation_policy: "read-only-existing-project",
    loader_relocation_semantics: readOnlyLoaderRelocationSemantics,
    existing_project: project,
    original_analysis: { completeness: "unknown", settings: "unknown" },
    no_return_repair: "disabled-existing-project",
    process_launch: "inspected-jvm-launch-support",
  });
};

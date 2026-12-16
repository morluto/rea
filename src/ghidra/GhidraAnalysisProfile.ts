import type { ArtifactResourceScope } from "../resources/index.js";
import { GHIDRA_GAME_BOY_LANGUAGE } from "./GhidraGameBoyProfile.js";
import {
  readGhidraLanguageCatalog,
  readGhidraLanguageFingerprint,
} from "./GhidraLanguageCatalog.js";
import type {
  AnalysisProfileResolution,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { createFunctionCoordinateContext } from "../domain/native/functionCoordinateContext.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { createAnalysisProfile } from "../domain/analysisProfile.js";
import type { GhidraLanguageOverride } from "../config/ghidraLanguageOverride.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { cancelledBy, unsupportedTarget } from "../domain/analysisErrorCore.js";
import { resolveGhidraComImport } from "./GhidraComImport.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import { ghidraDisabledAnalyzerPreset } from "./GhidraDisabledAnalyzers.js";
import type { GhidraAnalyzerOption } from "../config/ghidraAnalyzerOptions.js";
import { ghidraProducerIdentity } from "./GhidraProducerIdentity.js";
import type { GhidraInstallationInspection } from "./GhidraInstallation.js";
import {
  isLegacyMipsAdmission,
  ghidraMipsProfileParameters,
  ghidraMipsLanguageOverride,
  isGhidraMipsGnuFloatTarget,
} from "./GhidraMipsProfile.js";
import {
  ghidraRiscvLanguageOverride,
  ghidraRiscvProfileParameters,
} from "./GhidraRiscvProfile.js";
import { ghidraXtensaProfileParameters } from "./GhidraXtensaProfile.js";
import {
  ghidraPowerPcLanguage,
  ghidraPowerPcProfileParameters,
} from "./GhidraPowerPcProfile.js";
import {
  ghidraArmLanguageOverride,
  ghidraArmProfileParameters,
} from "./GhidraArmProfile.js";
import {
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

/**
 * The producer every Ghidra result depends on. Behaviour REA implements (bridge
 * scripts or TypeScript projection) is covered by the producer identity; the
 * profile adds only facts selected at runtime, so no revision marker needs a
 * hand bump when that behaviour changes.
 */
const sharedAnalysisSemantics = () => ({
  producer: ghidraProducerIdentity(),
  annotation_policy: "atomic-function-entry-metadata",
});
const loaderRelocationSemantics = "volatile-unapplied-relocation-destinations";
// Read-only sessions record relocation limitations without marking blocks volatile.
const readOnlyLoaderRelocationSemantics = "read-only-relocation-limitations";

/**
 * The processor language REA pins for this target, or undefined when Ghidra may
 * select from the header. The committed profile and the session readback both
 * compare against this single owner rather than re-deriving a lane.
 */
export const ghidraPinnedLanguage = (
  target: BinaryTarget,
): GhidraLanguageOverride | undefined =>
  (target.format === "gameboy-rom" ? GHIDRA_GAME_BOY_LANGUAGE : undefined) ??
  ghidraMipsLanguageOverride(target) ??
  ghidraArmLanguageOverride(target) ??
  ghidraRiscvLanguageOverride(target) ??
  ghidraPowerPcLanguage(target);

/** Keep the verified compiler for fixed-compiler lanes when only their language is set. */
export const ghidraEffectiveImportLanguage = (
  target: BinaryTarget,
  configured: GhidraLanguageOverride | undefined,
  pinned: GhidraLanguageOverride | undefined,
): GhidraLanguageOverride | undefined =>
  configured !== undefined &&
  configured.compilerSpecId === undefined &&
  pinned?.languageId === configured.languageId &&
  (target.format === "gameboy-rom" || isGhidraMipsGnuFloatTarget(target))
    ? pinned
    : (configured ?? pinned);

/** Policy conflicts belong to the selected settings, not to the target's support. */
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

/**
 * Analysis policy shared by lanes that import one file image through
 * BinaryLoader. Each lane adds its own loader, language, and entry facts.
 */
const binaryLoaderPolicy = (
  target: Extract<
    BinaryTarget,
    { format: "raw-binary" | "gamecube-dol" | "gameboy-rom" }
  >,
  installation: GhidraInstallationInspection,
): Readonly<Record<string, JsonValue>> => ({
  target_kind: target.kind,
  target_format: target.format,
  architecture: target.architecture,
  available_architectures: [...target.availableArchitectures].sort(),
  import_mode: "ephemeral-source-immutable",
  ...sharedAnalysisSemantics(),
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

/** Resolve version-bound, deterministic semantics before Ghidra imports a target. */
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
  // A caller-selected generic processor cannot override this verified PSP loader.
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
  const createProfile = (parameters: Readonly<Record<string, JsonValue>>) =>
    createGhidraProfile(provider, parameters, target);
  const analyzerParameters = ghidraAnalyzerParameters(analysis);
  if (target.format === "gameboy-rom") {
    if (
      languageOverride !== undefined &&
      (languageOverride.languageId !== GHIDRA_GAME_BOY_LANGUAGE.languageId ||
        (languageOverride.compilerSpecId !== undefined &&
          languageOverride.compilerSpecId !== "default"))
    )
      return err(
        languageOverrideConflict(
          languageOverride,
          "Game Boy ROMs require SM83:LE:16:default with the default compiler specification.",
          GHIDRA_GAME_BOY_LANGUAGE,
        ),
      );
    const catalog = await readGhidraLanguageCatalog(
      installation.installDir,
      resources,
      signal,
    );
    if (
      !catalog.definitions.some(
        (language) =>
          language.id === GHIDRA_GAME_BOY_LANGUAGE.languageId &&
          language.compilerSpecIds.includes("default"),
      )
    )
      return err(
        unsupportedTarget(
          "resolve_analysis_profile",
          target.path,
          target.format,
          "Install a compatible SM83 language (SM83:LE:16:default, compiler default) in GHIDRA_INSTALL_DIR/Ghidra/Processors or Ghidra/Extensions. Stock Ghidra Z80 cannot decode Game Boy ROMs. REA does not install this prerequisite.",
        ),
      );
    const languageFingerprint = await readGhidraLanguageFingerprint(
      installation.installDir,
      GHIDRA_GAME_BOY_LANGUAGE.languageId,
      resources,
      signal,
    );
    if (languageFingerprint === null)
      return err(
        unsupportedTarget(
          "resolve_analysis_profile",
          target.path,
          target.format,
          "The installed SM83 language definition disappeared while the analysis profile was being resolved.",
        ),
      );
    return ok({
      profile: createProfile({
        ...binaryLoaderPolicy(target, installation),
        loader: "BinaryLoader",
        language_id: GHIDRA_GAME_BOY_LANGUAGE.languageId,
        compiler_spec_id: "default",
        language_selection:
          languageOverride === undefined ? "provider-pinned" : "configured",
        language_fingerprint: languageFingerprint,
        entry_point: "0x100",
        gameboy_import: "physical-banks-overlays-v1",
        gameboy_header: {
          ...target.gameBoy,
          limitations: [...target.gameBoy.limitations],
        },
        ...analyzerParameters,
      }),
    });
  }
  if (target.format === "gamecube-dol") {
    // The DOL admission owns the processor family; only a BE32 PowerPC variant may replace the stock language.
    const reason = ghidraDolLanguageUnsupportedReason(languageOverride);
    // The DOL is admitted; only the selected language conflicts with it.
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
    // A legacy-equivalent load commits exactly the parameters it always did.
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
          // A legacy load commits its entry, which is also its base; any other
          // load commits raw_load, which holds both.
          ...(identity === undefined
            ? { entry_point: rawLoad.entryPoint }
            : { raw_load: identity }),
          // How Ghidra seeds the entry's instruction set; raw_load records only
          // the mode.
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
  const callerMaySelectLegacyMipsLanguage =
    target.architecture === "mips" && isLegacyMipsAdmission(target);
  // A deliberate caller-selected language wins over the ARM pin; the pin exists
  // because header auto-selection misselects for interworked images.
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
  // DOS imports already force an admitted loader, language, and context.
  if (dos && languageOverride !== undefined)
    return Promise.resolve(
      err(
        languageOverrideConflict(
          languageOverride,
          "Processor or compiler specification overrides cannot replace the admitted DOS real-mode import.",
        ),
      ),
    );
  // ComLoader's acceptance depends on the provider name and the image bytes.
  // Read them once here; the launcher uses this committed selection.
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
        // Windows P0 has no database-mutation authority: limitations only.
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

/** Read the import-language commitment back from a resolved profile. */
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

/** Read back the language a provider-pinned profile imports with, for any pinned lane. */
export const ghidraProfilePinnedLanguage = (
  parameters: Readonly<Record<string, unknown>>,
): GhidraLanguageOverride | undefined =>
  parameters.language_selection === "provider-pinned"
    ? ghidraProfileLanguageOverride(parameters)
    : undefined;

/** Caller-selected changes to Ghidra's default auto-analysis for a fresh import. */
export interface GhidraAnalysisOverrides {
  readonly disabledAnalyzers?: readonly string[];
  readonly analyzerOptions?: readonly GhidraAnalyzerOption[];
}

/** Commit every analysis override, so different overrides never share a profile. */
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

/** Whether a committed profile and the active configuration select the same language. */
export const sameGhidraLanguageOverride = (
  left: GhidraLanguageOverride | undefined,
  right: GhidraLanguageOverride | undefined,
): boolean =>
  left?.languageId === right?.languageId &&
  left?.compilerSpecId === right?.compilerSpecId;

/** Read the analyzer-option commitment back from a resolved profile. */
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

/** Whether a committed profile and the active configuration disable the same analyzers. */
export const sameGhidraDisabledAnalyzers = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length &&
      left.every((name, index) => name === right[index]);

/** Keep coordinate-affecting import facts with the provider that interprets them. */
const createGhidraProfile = (
  provider: Parameters<typeof createAnalysisProfile>[0],
  parameters: Readonly<Record<string, JsonValue>>,
  target: BinaryTarget,
) =>
  createAnalysisProfile(provider, {
    ...parameters,
    // Ghidra does not currently commit an exact universal-container slice selection.
    ...(target.kind === "executable" && target.format !== "mach-o-universal"
      ? {
          function_coordinate_context: createFunctionCoordinateContext({
            loader: parameters.loader ?? null,
            language_id: parameters.language_id ?? null,
            compiler_spec_id: parameters.compiler_spec_id ?? null,
            load_segment: parameters.load_segment ?? null,
            address_coordinates: parameters.address_coordinates ?? null,
            // Resolved values only. A legacy raw load maps file offset 0 at its
            // entry, so its entry is its base. Any other raw load maps at
            // base_address, and its entry address and how it was chosen move
            // no coordinates.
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

/** A caller database supplies analysis state; no import or completion claims are inferred. */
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

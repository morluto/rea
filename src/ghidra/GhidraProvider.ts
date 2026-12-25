import { isDeepStrictEqual } from "node:util";
import { resolveGhidraCheckpoint } from "./GhidraCheckpoint.js";
import { ghidraCompanionDsymDigest } from "./GhidraCompanionDsym.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  checkpointCapabilities,
  CAPABILITIES,
  existingProjectCapabilities,
  refusedConfigurationCapabilities,
  EXISTING_PROJECT_WINDOWS_REMEDIATION,
  EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
  windowsP0Capabilities,
  WINDOWS_P0_NATIVE_PE_ARCHITECTURES,
} from "./GhidraProviderCapabilities.js";
import {
  existingGhidraAnalysisProfile,
  ghidraPinnedLanguage,
  ghidraTargetDebugCompanion,
  resolveGhidraAnalysisProfile,
} from "./GhidraAnalysisProfile.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { resolveGhidraProject } from "./GhidraProjectSnapshot.js";
import { DeferredAnalysisClient } from "../providers/DeferredAnalysisClient.js";
import { refusedLaunchSettings } from "../providers/refusedLaunchSettings.js";
import type { ProviderInspectionScope } from "../ports/ProviderInspectionScope.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  bindArtifactFileCleanup,
} from "../resources/index.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import type {
  AnalysisClient,
  AnalysisClientContext,
  AnalysisProviderInspectionOptions,
  RetainedResourceScope,
  AnalysisProfileResolutionOptions,
  AnalysisProfileResolution,
  AnalysisProviderBoundClientFactory,
  AnalysisProviderCandidate,
  AnalysisProviderReadinessSnapshot,
  CapabilityDescriptor,
  ProviderAvailability,
  ProviderIdentity,
  ProviderTargetSupport,
} from "../ports/AnalysisProvider.js";
import type { AppConfig } from "../config/types.js";
import {
  analysisProfilesEqual,
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import {
  isMachOFormat,
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
  type BinaryArchitecture,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  type JsonValue,
} from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { Logger } from "pino";
import { GhidraClient } from "./GhidraClient.js";
import {
  ghidraInstallationDiagnostics,
  inspectGhidraInstallation,
  type GhidraInstallationHost,
  type GhidraInstallationInspection,
} from "./GhidraInstallation.js";
import { GhidraBridgeBundleCache } from "./GhidraBridgeBundleCache.js";
import { GhidraLaunchPreparation } from "./GhidraLaunchPreparation.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { resolveGhidraAnalysisSeeds } from "./GhidraAnalysisSeeds.js";
import {
  admitGhidraLanguageOverride,
  readGhidraLanguageCatalog,
} from "./GhidraLanguageCatalog.js";
import { ghidraFileDialect } from "./GhidraFileArtifacts.js";
import { ghidraProcessorUnsupportedReason } from "./GhidraProcessorAdmission.js";
import { isGhidraPspTarget } from "./GhidraPspProfile.js";
import { resolveGhidraExtensions } from "./extensions/GhidraExtensions.js";
import { GHIDRA_PROVIDER_IDENTITY } from "./GhidraProviderMetadata.js";
import {
  createGhidraProviderClient,
  admitGhidraClient,
  type GhidraProviderClientFactory,
} from "./GhidraProviderClient.js";
import { windowsNativeCapabilities } from "../process/WindowsAuthority.js";
import {
  admitGhidraInstallation,
  type GhidraAdmission,
} from "./GhidraAdmission.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  ghidraContainerRecovery,
  ghidraEspAppConfigurationError,
  ghidraEspAppTargetDiagnostics,
  ghidraEspAppUnsupportedReason,
  isEspAppTarget,
} from "./GhidraEspAppProfile.js";

const GHIDRA_ARCHITECTURES = {
  x86: true,
  x86_64: true,
  arm: true,
  arm64: true,
  arm64_32: false,
  mips: true,
  "6502": true,
  riscv: true,
  powerpc: true,
  m68k: true,
  hexagon: true,
  xtensa: true,
  "8051": true,
} as const satisfies Record<BinaryArchitecture, boolean>;

const admittedArchitecturesText = (): string => {
  const rawOnly = new Set<BinaryArchitecture>(RAW_ONLY_ARCHITECTURES);
  const admitted = BINARY_ARCHITECTURES.filter(
    (family) => GHIDRA_ARCHITECTURES[family],
  );
  const detected = admitted.filter((family) => !rawOnly.has(family));
  const raw = admitted.filter((family) => rawOnly.has(family));
  return `Admitted families: ${detected.join(", ")}; raw-binary only: ${raw.join(", ")}.`;
};

export class GhidraProvider implements AnalysisProviderCandidate {
  readonly #inspectionResources = new ArtifactResourceScope();
  readonly #inspectionWork = new Set<Promise<unknown>>();
  #lifetime = new AbortController();
  readonly #observations = new WeakMap<
    ProviderInspectionScope,
    {
      readonly lifetime: AbortSignal;
      readonly installation: GhidraInstallationInspection;
    }
  >();
  #inspectionAttempt:
    | SharedStartupAttempt<Result<GhidraInstallationInspection, AnalysisError>>
    | undefined;
  readonly #inspectionOwner = this.#inspectionResources.forCloseOwners();
  readonly #launchPreparation = new GhidraLaunchPreparation();
  readonly #bridgeBundles: GhidraBridgeBundleCache;
  #closing: Promise<Result<null, AnalysisError>> | undefined;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    environment: Readonly<NodeJS.ProcessEnv>,
    private readonly installationHost?: GhidraInstallationHost,
    private readonly clientFactory: GhidraProviderClientFactory = (options) =>
      new GhidraClient(options),
  ) {
    this.environment = snapshotEnvironment(
      environment,
      installationHost?.platform ?? HOST_PLATFORM.platform,
    );
    this.#bridgeBundles = new GhidraBridgeBundleCache(this.environment);
  }

  identity(): ProviderIdentity {
    return GHIDRA_PROVIDER_IDENTITY;
  }

  capabilities(): readonly CapabilityDescriptor[] {
    const refused = this.config.ghidraConfigurationFailure;
    if (refused !== undefined)
      return refusedConfigurationCapabilities(refusedConfiguration(refused));
    const platform = this.installationHost?.platform ?? HOST_PLATFORM.platform;
    return this.config.ghidraExistingProject !== undefined
      ? existingProjectCapabilities(platform)
      : platform === "win32"
        ? windowsP0Capabilities()
        : this.config.ghidraCheckpointDirectory === undefined
          ? CAPABILITIES
          : checkpointCapabilities();
  }

  async inspectAvailability(
    options: AnalysisProviderInspectionOptions = {},
  ): Promise<ProviderAvailability> {
    return (await this.inspectReadinessSnapshot(options)).availability;
  }

  inspectReadinessSnapshot(
    options: AnalysisProviderInspectionOptions = {},
  ): Promise<AnalysisProviderReadinessSnapshot> {
    return this.#runInspectionWork(
      (signal) => this.#readinessSnapshot(signal, options.scope),
      options.signal,
    );
  }

  async #readinessSnapshot(
    signal: AbortSignal,
    scope?: ProviderInspectionScope,
  ): Promise<AnalysisProviderReadinessSnapshot> {
    const refused = this.config.ghidraConfigurationFailure;
    if (refused !== undefined) {
      const availability = refusedConfiguration(refused);
      return {
        availability,
        capabilities: refusedConfigurationCapabilities(availability),
      };
    }
    const installation = await this.#inspectInstallation(
      signal,
      "binary_session",
      scope,
    );
    const admission = admitGhidraInstallation(installation, {
      existingProject: this.config.ghidraExistingProject !== undefined,
    });
    const readiness = admission.windowsNative;
    const availability = this.#availability(installation, admission);
    if (availability.status === "available" && signal.aborted)
      throw cancelledBy("binary_session", signal, {
        diagnostics: availability.diagnostics,
      });
    return {
      availability,
      capabilities:
        this.config.ghidraExistingProject !== undefined
          ? existingProjectCapabilities(installation.platform)
          : readiness === undefined
            ? this.config.ghidraCheckpointDirectory === undefined
              ? CAPABILITIES
              : checkpointCapabilities()
            : windowsP0Capabilities(readiness),
    };
  }

  #availability(
    installation: GhidraInstallationInspection,
    admission: GhidraAdmission,
  ): ProviderAvailability {
    const diagnostics = ghidraInstallationDiagnostics(installation);
    if (admission.admitted)
      return { status: "available", code: null, reason: null, diagnostics };
    const { refusal } = admission;
    switch (refusal.kind) {
      case "existing_project_unsupported_host":
        return {
          status: "unavailable",
          code: "unsupported_host",
          reason: EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
          remediation: EXISTING_PROJECT_WINDOWS_REMEDIATION,
          diagnostics,
        };
      case "installation_rejected":
        return {
          status: "unavailable",
          code: refusal.installation.rejection.code,
          reason: refusal.installation.rejection.reason,
          remediation: refusal.installation.rejection.remediation,
          diagnostics,
        };
      case "windows_native_unavailable":
        return {
          status: "unavailable",
          code: refusal.readiness.code,
          reason: refusal.readiness.reason,
          remediation: refusal.readiness.remediation,
          diagnostics: {
            ...diagnostics,
            windows_security: jsonObjectSchema.parse(
              windowsNativeCapabilities(
                installation.platform,
                refusal.readiness,
              ),
            ),
            windows_native_failure: { stage: refusal.readiness.failureStage },
          },
        };
      default: {
        const unreachable: never = refusal;
        return unreachable;
      }
    }
  }

  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    const hostPlatform =
      this.installationHost?.platform ?? HOST_PLATFORM.platform;
    const diagnostics = {
      host_platform: hostPlatform,
      target_kind: target.kind,
      target_format: target.format,
      architecture: target.architecture ?? null,
      available_architectures:
        target.kind === "executable"
          ? [...target.availableArchitectures]
          : null,
      executable_role: target.executableRole ?? null,
      managed: target.managed ?? null,
      ...(isEspAppTarget(target) ? ghidraEspAppTargetDiagnostics(target) : {}),
    };
    const espAppReason = ghidraEspAppUnsupportedReason(target, hostPlatform);
    if (espAppReason !== null)
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason: espAppReason,
        diagnostics,
      };
    if (target.kind !== "executable") {
      const remediation = ghidraContainerRecovery(target, hostPlatform);
      return {
        status: "unsupported",
        code: "target_kind_unsupported",
        reason: `Ghidra v1 imports executable targets, not ${target.kind} targets.`,
        ...(remediation === undefined ? {} : { remediation }),
        diagnostics,
      };
    }
    if (hostPlatform === "win32")
      return inspectWindowsP0TargetSupport(target, diagnostics);
    const processorReason =
      isGhidraPspTarget(target) &&
      (hostPlatform !== "linux" ||
        (this.installationHost?.architecture ?? HOST_PLATFORM.architecture) !==
          "x64")
        ? "The initial PSP Allegrex profile is verified on Linux x64 only."
        : ghidraProcessorUnsupportedReason(target);
    if (processorReason !== null)
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: processorReason,
        diagnostics,
      };
    if (
      isMachOFormat(target.format) &&
      (target.format === "mach-o-universal"
        ? !target.availableArchitectures.includes(target.architecture)
        : target.availableArchitectures.length > 1)
    )
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason:
          "Ghidra v1 can import only the admitted slice of a universal Mach-O, and this target has no admitted slice for its selected architecture; analyze a thinned Mach-O slice instead.",
        diagnostics,
      };
    if (!GHIDRA_ARCHITECTURES[target.architecture])
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: `Ghidra v1 has no ${target.architecture} lane. ${admittedArchitecturesText()}`,
        diagnostics,
      };
    return {
      status: "supported",
      code: null,
      reason: null,
      diagnostics,
    };
  }

  hasPendingOwnedResources(): boolean {
    return (
      this.#inspectionWork.size > 0 ||
      this.#inspectionAttempt !== undefined ||
      this.#inspectionResources.hasPending
    );
  }

  closeOwnedResources() {
    this.#closing ??= Promise.resolve()
      .then(async () => {
        this.#launchPreparation.clear();
        this.#lifetime.abort(OwnerCancellation.startupOwnerClosed);
        this.#inspectionAttempt?.close();
        await Promise.allSettled([
          ...this.#inspectionWork,
          ...(this.#inspectionAttempt === undefined
            ? []
            : [this.#inspectionAttempt.promise]),
        ]);
        this.#launchPreparation.clear();
        return this.#closeInspectionResources();
      })
      .finally(() => {
        this.#lifetime = new AbortController();
        this.#closing = undefined;
      });
    return this.#closing;
  }

  async #closeInspectionResources() {
    try {
      await this.#inspectionResources.retryCleanup();
      return ok(null);
    } catch (cause: unknown) {
      const error = new ProviderCleanupError(
        "ghidra",
        cause instanceof ArtifactReaderFailure
          ? (cause.cleanup?.resources ?? [])
          : [],
        { reason: errorMessage(cause) },
        { cause },
      );
      bindArtifactFileCleanup(cause, error);
      return err(error);
    }
  }

  async resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>> {
    try {
      return await this.#runInspectionWork(async (signal) => {
        const resolved = await this.#resolveProfile(target, {
          ...options,
          signal,
        });
        if (!resolved.ok && resolved.error instanceof AnalysisCancelledError)
          return err(
            analysisClientFailureForOperation(
              resolved.error,
              "ghidra",
              "open_binary",
            ),
          );
        return finalizedResult(
          await runOwned(async () => resolved, {
            providerId: "ghidra",
            operation: "open_binary",
            signal,
            close: async () => undefined,
            diagnostics: (resolution) => ({
              completed_profile_digest: resolution.profile?.digest ?? null,
            }),
          }),
        );
      }, options?.signal);
    } catch (cause: unknown) {
      return err(
        analysisClientFailureForOperation(
          cause,
          "ghidra",
          cause instanceof AnalysisCancelledError
            ? "open_binary"
            : "resolve_analysis_profile",
        ),
      );
    }
  }

  async #resolveProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>> {
    const refused = this.config.ghidraConfigurationFailure;
    if (refused !== undefined) return err(refused);
    const installation = await this.#inspectInstallation(
      options?.signal,
      "resolve_analysis_profile",
      options?.scope,
    );
    const resolved = await this.#resolveProfileFor(
      target,
      installation,
      options,
    );
    if (
      !resolved.ok ||
      resolved.value.profile === null ||
      installation.status !== "available"
    )
      return resolved;
    return ok({
      ...resolved.value,
      createClient: this.#installationBoundClient(
        target,
        resolved.value.profile,
        installation,
      ),
    });
  }

  #installationBoundClient(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment,
    installation: GhidraInstallationInspection,
  ): AnalysisProviderBoundClientFactory {
    return (requestedTarget, requestedProfile, context) =>
      isDeepStrictEqual(requestedTarget, target) &&
      analysisProfilesEqual(requestedProfile, profile)
        ? this.#createClient(target, profile, context, installation)
        : this.createClient(requestedTarget, requestedProfile, context);
  }

  async #resolveProfileFor(
    target: BinaryTarget,
    installation: GhidraInstallationInspection,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>> {
    const espAppRefusal = ghidraEspAppConfigurationError(target, this.config);
    if (espAppRefusal !== undefined) return err(espAppRefusal);
    if (
      this.config.ghidraExistingProject !== undefined &&
      target.kind === "executable" &&
      installation.status === "available"
    ) {
      const unsupportedExistingProject =
        installation.platform === "win32" ||
        ghidraPinnedLanguage(target) !== undefined ||
        !(
          target.format === "elf" ||
          target.format === "pe" ||
          isMachOFormat(target.format)
        );
      const debugCompanion = ghidraTargetDebugCompanion(target) !== undefined;
      if (unsupportedExistingProject || debugCompanion)
        return err(
          existingProjectUnsupported(
            !unsupportedExistingProject && debugCompanion,
          ),
        );
      const project = await resolveGhidraProject(
        this.config.ghidraExistingProject,
        target,
        this.#inspectionResources,
        options?.signal,
      );
      return ok({
        profile: existingGhidraAnalysisProfile(
          target,
          {
            ...GHIDRA_PROVIDER_IDENTITY,
            version: installation.providerVersion,
          },
          jsonValueSchema.parse(project),
        ),
      });
    }
    const resolved = await resolveGhidraAnalysisProfile(
      target,
      GHIDRA_PROVIDER_IDENTITY,
      installation,
      this.#inspectionResources,
      options?.signal,
      this.config.ghidraLanguageOverride,
      {
        ...(this.config.ghidraDisabledAnalyzers === undefined
          ? {}
          : { disabledAnalyzers: this.config.ghidraDisabledAnalyzers }),
        ...(this.config.ghidraAnalyzerOptions === undefined
          ? {}
          : { analyzerOptions: this.config.ghidraAnalyzerOptions }),
      },
    );
    if (
      !resolved.ok ||
      resolved.value.profile === null ||
      isEspAppTarget(target)
    )
      return resolved;
    const override = this.config.ghidraLanguageOverride;
    if (override !== undefined && installation.status === "available") {
      let catalog: Awaited<ReturnType<typeof readGhidraLanguageCatalog>>;
      try {
        catalog = await readGhidraLanguageCatalog(
          installation.installDir,
          this.#inspectionResources,
          options?.signal,
        );
      } catch (cause: unknown) {
        return err(
          classifyProviderFailure(
            cause,
            ghidraFileDialect("resolve_analysis_profile", {
              setting: "REA_GHIDRA_LANGUAGE_ID",
            }),
          ),
        );
      }
      const refused = admitGhidraLanguageOverride(
        override,
        catalog,
        installation.providerVersion,
      );
      if (refused !== null) return err(refused);
    }
    const extensions = await resolveGhidraExtensions(
      this.config,
      target,
      installation.platform,
      this.#inspectionResources,
      options?.signal,
    );
    if (!extensions.ok) return extensions;
    if (options?.signal?.aborted === true)
      return err(cancelledBy("open_binary", options.signal));
    const seeds = await resolveGhidraAnalysisSeeds(
      this.config.ghidraSeedFile,
      this.#inspectionResources,
      options?.signal,
    );
    if (!seeds.ok) return seeds;
    const universalSlice =
      "universalSlice" in target ? target.universalSlice : undefined;
    const companionDsymSha256 =
      installation.platform === "win32" ||
      ghidraTargetDebugCompanion(target) !== undefined
        ? null
        : await ghidraCompanionDsymDigest(
            target.path,
            this.#inspectionResources,
            options?.signal,
            universalSlice,
          );
    if (
      companionDsymSha256 === null &&
      extensions.value.length === 0 &&
      seeds.value === undefined &&
      this.config.ghidraCheckpointDirectory === undefined
    )
      return resolved;
    const baseProfile = createAnalysisProfile(resolved.value.profile.provider, {
      ...resolved.value.profile.parameters,
      ...(companionDsymSha256 === null
        ? {}
        : { companion_dsym_sha256: companionDsymSha256 }),
      ...(extensions.value.length === 0
        ? {}
        : { analysis_extensions: jsonValueSchema.parse(extensions.value) }),
      ...(seeds.value === undefined
        ? {}
        : { analysis_seeds: jsonValueSchema.parse(seeds.value) }),
    });
    const checkpointDirectory = this.config.ghidraCheckpointDirectory;
    if (
      checkpointDirectory !== undefined &&
      (installation.platform === "win32" ||
        target.kind !== "executable" ||
        !(
          target.format === "elf" ||
          target.format === "pe" ||
          isMachOFormat(target.format)
        ) ||
        ghidraPinnedLanguage(target) !== undefined ||
        extensions.value.length !== 0 ||
        baseProfile.parameters.loader !== "auto-from-header" ||
        baseProfile.parameters.elf_image_base !== undefined ||
        baseProfile.parameters.psp_extension !== undefined ||
        seeds.value !== undefined ||
        this.config.ghidraLanguageOverride !== undefined ||
        this.config.ghidraDisabledAnalyzers !== undefined)
    )
      return err(
        new ConfigurationError(
          "Ghidra checkpoints currently support stock ELF/PE/Mach-O imports on Linux/macOS",
          {
            settings: [
              {
                setting: "REA_GHIDRA_CHECKPOINT_DIR",
                constraint:
                  "Select a stock native import on Linux/macOS, or unset this setting for the existing ephemeral workflow.",
              },
            ],
          },
        ),
      );
    const checkpoint =
      checkpointDirectory === undefined
        ? undefined
        : await resolveGhidraCheckpoint(
            checkpointDirectory,
            target.sha256,
            baseProfile,
            this.#inspectionResources,
            options?.signal,
          );
    return ok({
      ...resolved.value,
      ...(checkpoint === undefined
        ? {}
        : { refreshAfterRetirement: true as const }),
      profile:
        checkpoint === undefined
          ? baseProfile
          : createAnalysisProfile(baseProfile.provider, {
              ...baseProfile.parameters,
              owned_checkpoint: jsonValueSchema.parse(checkpoint),
            }),
    });
  }

  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
    context?: AnalysisClientContext,
  ): AnalysisClient {
    return this.#createClient(target, profile, context);
  }

  #createClient(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | undefined,
    context: AnalysisClientContext | undefined,
    resolvedInstallation?: GhidraInstallationInspection,
  ): AnalysisClient {
    return new DeferredAnalysisClient(async (signal, resourceOwner) => {
      const refused = this.config.ghidraConfigurationFailure;
      if (refused !== undefined) throw refused;
      const espAppRefusal = ghidraEspAppConfigurationError(target, this.config);
      if (espAppRefusal !== undefined) throw espAppRefusal;
      const admitted = admitGhidraClient(
        target,
        profile,
        this.installationHost?.platform ?? HOST_PLATFORM.platform,
      );
      if (!admitted.ok) throw admitted.error;
      const installation =
        resolvedInstallation ??
        (await this.#observeInstallation(signal, resourceOwner));
      if (isEspAppTarget(target) && resolvedInstallation === undefined) {
        const current = await this.#resolveProfileFor(target, installation, {
          signal,
        });
        if (!current.ok) throw current.error;
        if (
          current.value.profile === null ||
          !analysisProfilesEqual(admitted.value.profile, current.value.profile)
        )
          throw new ProviderAdapterError("ghidra", "open_binary", {
            userMessage:
              "The Ghidra analysis profile belongs to a different ESP app selection or installation.",
            remediationAction:
              "Reopen the selected app occurrence with open_binary to resolve its current Ghidra analysis profile.",
            diagnostics: ghidraEspAppTargetDiagnostics(target),
          });
      }
      const created = createGhidraProviderClient({
        config: this.config,
        environment: this.environment,
        logger: this.logger,
        clientFactory: this.clientFactory,
        admission: admitted.value,
        ...(context === undefined ? {} : { context }),
        installation,
        launchPreparation: this.#launchPreparation,
        bridgeBundles: this.#bridgeBundles,
        signal,
      });
      if (!created.ok) throw created.error;
      return created.value;
    }, "ghidra");
  }

  async #runInspectionWork<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (this.#closing !== undefined) {
      const closed = await this.#closing;
      if (!closed.ok) throw closed.error;
    }
    const signal =
      callerSignal === undefined
        ? this.#lifetime.signal
        : AbortSignal.any([callerSignal, this.#lifetime.signal]);
    if (signal.aborted) throw cancelledBy("ghidra:inspection", signal);
    const work = Promise.resolve().then(() => operation(signal));
    this.#inspectionWork.add(work);
    try {
      return await work;
    } finally {
      this.#inspectionWork.delete(work);
    }
  }

  async #inspectInstallation(
    callerSignal: AbortSignal | undefined,
    operation: string,
    scope?: ProviderInspectionScope,
  ): Promise<GhidraInstallationInspection> {
    if (callerSignal?.aborted) throw cancelledBy(operation, callerSignal);
    if (scope?.active) {
      const observed = this.#observations.get(scope);
      if (observed?.lifetime === this.#lifetime.signal)
        return observed.installation;
    }
    let attempt = this.#inspectionAttempt;
    const draining = attempt?.signal.aborted === true;
    if (attempt === undefined) {
      attempt = new SharedStartupAttempt(
        (signal) =>
          Promise.resolve().then(async () => {
            try {
              return ok(await this.#observeInstallation(signal));
            } catch (cause: unknown) {
              return err(
                analysisClientFailureForOperation(
                  cause,
                  "ghidra",
                  "ghidra:inspection",
                ),
              );
            }
          }),
        this.#lifetime.signal,
      );
      const owned = attempt;
      this.#inspectionAttempt = owned;
      const clearInspection = (): void => {
        if (this.#inspectionAttempt === owned)
          this.#inspectionAttempt = undefined;
      };
      void owned.promise.then(clearInspection, clearInspection);
    }
    const waited = await attempt.wait(callerSignal);
    if (waited.status === "cancelled")
      throw cancelledBy(operation, carriedReason(waited.reason));
    if (
      draining &&
      !callerSignal?.aborted &&
      !waited.value.ok &&
      waited.value.error instanceof AnalysisCancelledError &&
      !waited.value.error.cleanupIncomplete &&
      waited.value.error.cause === attempt.signal.reason
    )
      return this.#inspectInstallation(callerSignal, operation, scope);
    if (!waited.value.ok)
      throw analysisClientFailureForOperation(
        waited.value.error,
        "ghidra",
        operation,
      );
    if (
      waited.value.value.status === "available" &&
      (callerSignal?.aborted || attempt.signal.aborted)
    )
      throw cancelledBy(
        operation,
        carriedReason(
          callerSignal?.aborted ? callerSignal.reason : attempt.signal.reason,
        ),
        { diagnostics: ghidraInstallationDiagnostics(waited.value.value) },
      );
    if (scope?.active && !callerSignal?.aborted && !attempt.signal.aborted)
      this.#observations.set(scope, {
        lifetime: this.#lifetime.signal,
        installation: waited.value.value,
      });
    return waited.value.value;
  }

  #observeInstallation(
    signal: AbortSignal,
    resourceOwner: RetainedResourceScope = this.#inspectionOwner,
  ): Promise<GhidraInstallationInspection> {
    const options = {
      resourceOwner,
      signal,
      environment: this.environment,
      launchPreparation: this.#launchPreparation,
      ...(this.config.ghidraInstallDir === undefined
        ? {}
        : { installDir: this.config.ghidraInstallDir }),
      ...(this.config.ghidraJavaHome === undefined
        ? {}
        : { javaHome: this.config.ghidraJavaHome }),
      ...(this.installationHost?.platform === undefined
        ? {}
        : { platform: this.installationHost.platform }),
      ...(this.installationHost?.architecture === undefined
        ? {}
        : { architecture: this.installationHost.architecture }),
    };
    return this.installationHost === undefined
      ? inspectGhidraInstallation(options)
      : inspectGhidraInstallation(options, this.installationHost);
  }
}

const refusedConfiguration = (error: ConfigurationError) =>
  refusedLaunchSettings(
    error,
    "Unsetting changes how Ghidra analyzes the target.",
  );

const existingProjectUnsupported = (
  debugCompanion = false,
): ConfigurationError => {
  const constraint = debugCompanion
    ? "Existing-project mode opens a saved Ghidra program with -process -noanalysis and does not import or analyze a dsym_path companion"
    : "Existing-project mode supports native ELF/PE/Mach-O programs on POSIX without fresh-import loader preparation or pinned language overrides; unset REA_GHIDRA_PROJECT_PATH to use fresh import for this target/host.";
  return new ConfigurationError(constraint, {
    settings: [{ setting: "REA_GHIDRA_PROJECT_PATH", constraint }],
    ...(debugCompanion
      ? {
          related: { parameters: ["dsym_path"] },
          remediationAction:
            "Unset REA_GHIDRA_PROJECT_PATH (and REA_GHIDRA_PROGRAM_NAME if set) to run a fresh Ghidra import with dsym_path, or omit dsym_path to inspect the saved Ghidra project as-is.",
        }
      : {}),
  });
};

const inspectWindowsP0TargetSupport = (
  target: BinaryTarget,
  diagnostics: Readonly<Record<string, JsonValue>>,
): ProviderTargetSupport => {
  if (target.format === "elf")
    return {
      status: "unsupported",
      code: "target_format_unsupported",
      reason:
        "Windows Ghidra P0 does not admit ELF targets. For a Linux import, run REA and Ghidra inside WSL2 or on a supported Linux host. See https://github.com/morluto/rea/blob/main/docs/providers/windows-ghidra-p0.md#elf-targets-on-windows.",
      diagnostics,
    };
  if (target.format === "raw-binary" && target.architecture === "6502")
    return { status: "supported", code: null, reason: null, diagnostics };
  if (target.format === "dos-mz")
    return { status: "supported", code: null, reason: null, diagnostics };
  if (target.format === "gamecube-dol")
    return {
      status: "unsupported",
      code: "target_format_unsupported",
      reason:
        "GameCube DOL analysis is not part of Windows Ghidra P0; it is verified on POSIX hosts only.",
      diagnostics,
    };
  if (target.format !== "pe")
    return {
      status: "unsupported",
      code: "target_format_unsupported",
      reason:
        "Windows Ghidra P0 accepts native PE, DOS MZ, and explicitly selected raw 6502 targets only.",
      diagnostics,
    };
  if (!WINDOWS_P0_NATIVE_PE_ARCHITECTURES.includes(target.architecture))
    return {
      status: "unsupported",
      code: "architecture_unsupported",
      reason:
        "Windows Ghidra P0 accepts x86, x86-64, ARM and ARM64 PE targets only.",
      diagnostics,
    };
  if (
    target.executableRole !== "application" &&
    target.executableRole !== "shared-library"
  )
    return {
      status: "unsupported",
      code: "target_role_unsupported",
      reason:
        "Windows Ghidra P0 accepts PE applications and DLLs, not non-executable or unclassified images.",
      diagnostics,
    };
  if (target.managed !== false)
    return {
      status: "unsupported",
      code: "managed_target_unsupported",
      reason:
        "Windows Ghidra P0 accepts native PE applications and DLLs; managed or unclassified PE targets are unsupported.",
      diagnostics,
    };
  if (
    (target.architecture === "arm" && target.peMachine !== 0x01c4) ||
    (target.architecture === "arm64" && target.peMachine !== 0xaa64)
  )
    return {
      status: "unsupported",
      code: "architecture_unsupported",
      reason:
        "Windows Ghidra P0 ARM PE targets require observed ARMNT (0x01c4) or ARM64 (0xaa64) COFF machines; legacy ARM/Thumb and unknown machines are unsupported.",
      diagnostics: { ...diagnostics, pe_machine: target.peMachine ?? null },
    };
  return {
    status: "supported",
    code: null,
    reason: null,
    diagnostics,
  };
};

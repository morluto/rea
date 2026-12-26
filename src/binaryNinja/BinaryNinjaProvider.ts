import { cancelledBy, isAborted } from "../domain/analysisErrorCore.js";
import {
  ArtifactResourceScope,
  bindArtifactFileCleanup,
} from "../resources/index.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isDeepStrictEqual } from "node:util";
import canonicalize from "canonicalize";
import type {
  AnalysisClient,
  AnalysisProviderBoundClientFactory,
  AnalysisProviderInspectionOptions,
  AnalysisProviderReadinessSnapshot,
  AnalysisProfileResolutionOptions,
  AnalysisProviderCandidate,
  ProviderAvailability,
  ProviderTargetSupport,
} from "../ports/AnalysisProvider.js";
import type { AppConfig } from "../config/types.js";
import {
  createAnalysisProfile,
  analysisProfilesEqual,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { err, ok } from "../domain/result.js";
import {
  binaryNinjaConfigurationError,
  readBinaryNinjaConfiguration,
  type BinaryNinjaConfiguration,
} from "./BinaryNinjaConfiguration.js";
import {
  createBinaryNinjaMcpConnection,
  type BinaryNinjaMcpConnection,
} from "./BinaryNinjaMcpConnection.js";
import {
  BINARY_NINJA_PROVIDER_IDENTITY,
  binaryNinjaCapabilities,
} from "./BinaryNinjaProviderCapabilities.js";
import { BinaryNinjaSessionClient } from "./BinaryNinjaSessionClient.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  ProviderRegistrationCache,
  registrationDiagnostics,
  registrationFailure,
  unavailableRegistration,
} from "../providers/ReadProviderRegistration.js";
import { refusedLaunchSettings } from "../providers/refusedLaunchSettings.js";

export class BinaryNinjaProvider implements AnalysisProviderCandidate {
  readonly #ownedResources = new ArtifactResourceScope();
  readonly #inspectionOwner = this.#ownedResources.forCloseOwners();
  readonly #registrations =
    new ProviderRegistrationCache<BinaryNinjaConfiguration>();

  constructor(
    private readonly config: AppConfig,
    private readonly connectionFactory: (
      config: BinaryNinjaConfiguration,
    ) => BinaryNinjaMcpConnection = createBinaryNinjaMcpConnection,
  ) {}

  identity() {
    return BINARY_NINJA_PROVIDER_IDENTITY;
  }

  capabilities() {
    return binaryNinjaCapabilities(this.config);
  }

  hasPendingOwnedResources() {
    return this.#ownedResources.hasPending;
  }

  async closeOwnedResources() {
    try {
      await this.#ownedResources.close();
      return ok(null);
    } catch (cause: unknown) {
      const failure = new ProviderCleanupError(
        BINARY_NINJA_PROVIDER_IDENTITY.id,
        this.#ownedResources.cleanupResources,
        { cause: errorMessage(cause) },
        { cause, operation: "close_owned_resources" },
      );
      bindArtifactFileCleanup(cause, failure);
      return err(failure);
    }
  }

  async inspectAvailability(
    options?: AnalysisProviderInspectionOptions,
  ): Promise<ProviderAvailability> {
    return (await this.inspectReadinessSnapshot(options)).availability;
  }

  async inspectReadinessSnapshot(
    options?: AnalysisProviderInspectionOptions,
  ): Promise<AnalysisProviderReadinessSnapshot> {
    const config = await this.#configuration(options);
    const capabilities = this.capabilities();
    const path = this.config.binaryNinjaMcpConfigPath;
    const refused = this.config.binaryNinjaConfigurationFailure;
    if (refused !== undefined) {
      const availability = refusedLaunchSettings(
        refused,
        "Unsetting leaves Binary Ninja unconfigured.",
      );
      return unavailableRegistration(capabilities, {
        ...availability,
        diagnostics: {
          ...registrationDiagnostics(path),
          configured: true,
          ...availability.diagnostics,
        },
      });
    }
    if (!config.ok)
      return registrationFailure(capabilities, path, config.error);
    return {
      availability: {
        status: "available",
        code: null,
        reason: null,
        diagnostics: { ...registrationDiagnostics(path), transport: "http" },
      },
      capabilities,
    };
  }

  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    const diagnostics = {
      target_kind: target.kind,
      target_format: target.format,
    };
    if (target.kind !== "executable")
      return {
        status: "unsupported",
        code: "target_kind_unsupported",
        reason:
          "Binary Ninja MCP integration admits the original executable open in the GUI, not analysis databases or archives.",
        diagnostics,
      };
    if (target.format === "pe" && target.managed)
      return {
        status: "unsupported",
        code: "managed_target_unsupported",
        reason:
          "Binary Ninja does not decompile managed .NET code. Use REA's managed-code tools instead.",
        diagnostics,
      };
    if (
      target.format !== "pe" &&
      target.format !== "elf" &&
      target.format !== "mach-o"
    )
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          target.format === "mach-o-universal"
            ? "Binary Ninja's Raw view holds the whole universal file, so REA cannot verify which slice the GUI loaded. Extract the slice with lipo -thin and open the thin file in both Binary Ninja and REA."
            : `REA's Binary Ninja adapter admits PE, ELF and thin Mach-O executables, not ${target.format} inputs.`,
        diagnostics,
      };
    if (target.architecture === "arm64_32")
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason:
          "REA has not verified Binary Ninja GUI analysis for arm64_32 Mach-O files. Use inspect_macho for static inspection.",
        diagnostics: { ...diagnostics, architecture: target.architecture },
      };
    return { status: "supported", code: null, reason: null, diagnostics };
  }

  async resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ) {
    if (isAborted(options?.signal))
      return err(cancelledBy("binary-ninja:profile", options.signal));
    const config = await this.#configuration(options);
    if (!config.ok) return config;
    const { headers, ...settings } = config.value;
    const profile = createAnalysisProfile(BINARY_NINJA_PROVIDER_IDENTITY, {
      version_scope: "rea-binary-ninja-adapter",
      engine_version: null,
      mode: "attached-gui",
      compatibility_profile: "binary-ninja-gui-mcp",
      database_revision: null,
      cache_policy: "live",
      registration_digest: sha256Hex(
        canonicalize({
          ...settings,
          header_names: Object.keys(headers).sort(),
        }) ?? "",
      ),
    });
    this.#registrations.release(options?.scope);
    const registration = config.value;
    const createClient: AnalysisProviderBoundClientFactory = (
      requestedTarget,
      requestedProfile,
    ) =>
      isDeepStrictEqual(requestedTarget, target) &&
      analysisProfilesEqual(requestedProfile, profile)
        ? new BinaryNinjaSessionClient(
            registration,
            target,
            this.connectionFactory(registration),
            profile,
            {
              regexMatchingDeadline: this.config.regexMatchingDeadline,
              regexWorkerHeapRequest: this.config.regexWorkerHeapRequest,
            },
          )
        : this.#unboundClient(
            "Binary Ninja client factory received a target or profile different from the resolved binding.",
          );
    return ok({ profile, createClient });
  }

  createClient(
    _target: BinaryTarget,
    _profile?: AnalysisProfileCommitment,
  ): AnalysisClient {
    return this.#unboundClient(
      "Binary Ninja client creation requires the provider-owned selected profile binding.",
    );
  }

  #configuration(options?: AnalysisProviderInspectionOptions) {
    const refused = this.config.binaryNinjaConfigurationFailure;
    if (refused !== undefined) return Promise.resolve(err(refused));
    return this.#registrations.read(options?.scope, () => {
      const signal = options?.signal;
      return this.config.binaryNinjaMcpConfigPath === undefined
        ? Promise.resolve(
            err(
              binaryNinjaConfigurationError(
                "Set REA_BINARY_NINJA_MCP_CONFIG to a Binary Ninja GUI MCP JSON registration; see docs/providers/binary-ninja.md.",
              ),
            ),
          )
        : readBinaryNinjaConfiguration(this.config.binaryNinjaMcpConfigPath, {
            ...(signal === undefined ? {} : { signal }),
            resourceScope: options?.resourceScope ?? this.#inspectionOwner,
          });
    });
  }

  #unboundClient(reason: string): AnalysisClient {
    const error = binaryNinjaConfigurationError(reason);
    return { execute: async () => err(error), close: async () => ok(null) };
  }
}

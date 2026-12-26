import type {
  BinaryArchitecture,
  BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { KUNA_STRING_MIN_LENGTH } from "./KunaLimits.js";

import type {
  AnalysisClient,
  AnalysisProfileResolutionOptions,
  AnalysisProviderCandidate,
  ProviderAvailability,
  ProviderTargetSupport,
} from "../ports/AnalysisProvider.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import {
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../domain/analysisProfile.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { err, ok } from "../domain/result.js";
import {
  resolveRegexMatchingDeadline,
  type RegexMatchingDeadline,
} from "../config/regexMatchingDeadline.js";
import {
  resolveRegexWorkerHeapRequest,
  type RegexWorkerHeapRequest,
} from "../config/regexWorkerHeapRequest.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import {
  kunaInstallationDialect,
  type KunaProcessLauncher,
} from "./KunaCommand.js";
import {
  readKunaConfiguration,
  type KunaConfiguration,
} from "./KunaConfiguration.js";
import {
  createKunaResourceScope,
  inspectKunaInstallation,
} from "./KunaInstallation.js";
import { admitKunaCommand } from "./KunaAdmission.js";
import { KunaProjectCache } from "./KunaProjectCache.js";
import { kunaCapabilities } from "./KunaProviderCapabilities.js";
import { KUNA_PROVIDER_IDENTITY } from "./KunaProviderMetadata.js";
import {
  KUNA_RELEASE_VERIFICATION_EXPLANATION,
  KUNA_UNVERIFIED_VERSION_REMEDIATION,
  KUNA_VERIFIED_VERSION,
} from "./KunaRelease.js";
import { KunaRunSlots } from "./KunaRunSlots.js";
import { KunaSessionClient } from "./KunaSessionClient.js";
import { kunaExternalSpecParameter } from "./KunaSpecIdentity.js";
import { kunaUnavailable } from "./KunaUnavailable.js";
import {
  KUNA_FUNCTION_BOUNDS_VERSION,
  kunaAcceptsFunctionBounds,
  kunaFunctionBoundsParameter,
} from "./KunaFunctionBounds.js";

const KUNA_ARCHITECTURE_LABELS = {
  x86: null,
  x86_64: "x86-64",
  arm64: "AArch64",
  arm: "ARM",
  arm64_32: null,
  mips: null,
  "6502": null,
  riscv: null,
  powerpc: null,
  loongarch: null,
  m68k: null,
  hexagon: null,
  xtensa: null,
  "8051": null,
} as const satisfies Record<BinaryArchitecture, string | null>;

const kunaArchitectureLabels = new Intl.ListFormat("en-GB").format(
  Object.values(KUNA_ARCHITECTURE_LABELS).filter((label) => label !== null),
);

export class KunaProvider implements AnalysisProviderCandidate {
  readonly acceptsFunctionBounds = true;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #deadline: RegexMatchingDeadline;
  readonly #heapRequest: RegexWorkerHeapRequest;
  readonly #platform: NodeJS.Platform;
  readonly #launcher: KunaProcessLauncher | undefined;
  readonly #singleFunctionRuns: number | undefined;
  #cache: KunaProjectCache | undefined;
  #runSlots: KunaRunSlots | undefined;

  constructor(
    environment: Readonly<NodeJS.ProcessEnv>,
    options: {
      readonly platform?: NodeJS.Platform;
      readonly launcher?: KunaProcessLauncher;
      readonly singleFunctionRuns?: number;
      readonly regexMatchingDeadline?: RegexMatchingDeadline;
      readonly regexWorkerHeapRequest?: RegexWorkerHeapRequest;
    } = {},
  ) {
    this.#platform = options.platform ?? HOST_PLATFORM.platform;
    this.#environment = snapshotEnvironment(environment, this.#platform);
    this.#deadline =
      options.regexMatchingDeadline ??
      resolveRegexMatchingDeadline(this.#environment);
    this.#heapRequest =
      options.regexWorkerHeapRequest ??
      resolveRegexWorkerHeapRequest(this.#environment);
    this.#launcher = options.launcher;
    this.#singleFunctionRuns = options.singleFunctionRuns;
  }

  identity() {
    return KUNA_PROVIDER_IDENTITY;
  }

  capabilities() {
    return kunaCapabilities(
      this.inspectAvailability(),
      this.#deadline,
      this.#heapRequest,
    );
  }

  inspectAvailability(): ProviderAvailability {
    const admission = admitKunaCommand(this.#environment, this.#platform);
    if (!admission.ok)
      return {
        status: "unavailable",
        code: admission.error.code,
        reason: admission.error.reason,
        remediation: admission.error.remediation,
        diagnostics: { ...admission.error.diagnostics, version_probed: false },
      };
    return {
      status: "available",
      code: null,
      reason: null,
      diagnostics: {
        configured: true,
        command: admission.value.command,
        cache_root: admission.value.cacheRoot,
        jobs: admission.value.jobs,
        version_probed: false,
      },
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
        reason: "Kuna decompiles executable images, not databases or archives.",
        diagnostics,
      };
    if (target.format === "pe" && target.architecture !== "x86_64")
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: `REA verified the Kuna provider on x86-64 PE; ${target.architecture} PE is not admitted yet.`,
        diagnostics: { ...diagnostics, architecture: target.architecture },
      };
    if (
      target.format !== "elf" &&
      target.format !== "mach-o" &&
      target.format !== "pe"
    )
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          target.format === "mach-o-universal"
            ? "REA's Kuna provider has no verified universal Mach-O slice selection yet; open a thin slice or use another provider."
            : `REA verified the Kuna provider on ELF, thin Mach-O and PE images; ${target.format} is not admitted yet.`,
        diagnostics,
      };
    if (KUNA_ARCHITECTURE_LABELS[target.architecture] === null)
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: `REA verified the Kuna provider on ${kunaArchitectureLabels}; ${target.architecture} is not admitted yet.`,
        diagnostics: { ...diagnostics, architecture: target.architecture },
      };
    return { status: "supported", code: null, reason: null, diagnostics };
  }

  async resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ) {
    if (options?.signal?.aborted === true)
      return err(cancelledBy("kuna:profile", options.signal));
    let installation: Awaited<ReturnType<typeof inspectKunaInstallation>>;
    const resourceScope = options?.resourceScope;
    if (resourceScope === undefined)
      return err(
        kunaUnavailable(
          "kuna:profile",
          "Kuna profile inspection requires a durable resource scope",
        ),
      );
    const kunaResources = createKunaResourceScope(resourceScope);
    try {
      installation = await inspectKunaInstallation(this.#environment, {
        platform: this.#platform,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        resourceScope: kunaResources.owner,
        ...(this.#launcher === undefined
          ? {}
          : { processLauncher: this.#launcher }),
      });
    } catch (cause: unknown) {
      return err(
        classifyProviderFailure(
          cause,
          kunaInstallationDialect(
            "kuna:profile",
            kunaResources,
            (unrecognised) => {
              throw unrecognised;
            },
          ),
        ),
      );
    }
    if (!installation.ok)
      return err(
        kunaResources.readinessError("open_binary", installation.error),
      );
    const { value } = installation;
    const { functionBounds } = target;
    if (
      functionBounds !== undefined &&
      !kunaAcceptsFunctionBounds(value.version)
    )
      return err(
        kunaUnavailable(
          "open_binary",
          `Kuna ${value.version} cannot take a function map; function_bounds_path needs Kuna ${KUNA_FUNCTION_BOUNDS_VERSION} or later.`,
          {
            remediationAction: `Ask the person to point REA_KUNA_COMMAND at Kuna ${KUNA_FUNCTION_BOUNDS_VERSION} or later and restart REA, or open the target without function_bounds_path.`,
          },
        ),
      );
    const externalSpecs = kunaExternalSpecParameter(
      value.externalSpecIdentities,
    );
    return ok({
      releaseVerification: {
        status: value.verified
          ? ("verified" as const)
          : ("unverified" as const),
        basis: "reported_version" as const,
        reported_version: value.version,
        verified_version: KUNA_VERIFIED_VERSION,
        explanation: KUNA_RELEASE_VERIFICATION_EXPLANATION,
        remediation: value.verified
          ? null
          : KUNA_UNVERIFIED_VERSION_REMEDIATION,
      },
      profile: createAnalysisProfile(
        { ...KUNA_PROVIDER_IDENTITY, version: value.version },
        {
          kuna_version: value.version,
          kuna_sha256: value.sha256,
          kuna_command: value.configuration.command,
          kuna_executable: value.executable,
          jobs: value.configuration.jobs,
          export: "decompile-project",
          reference_graph: {
            command: "decompile-graph",
            schema_version: 4,
            bodies: false,
            edge_kind: "call",
            discovery: "body-classification-v1",
          },
          xrefs: {
            command: "xrefs",
            direction: "to",
            exact_address: true,
            stored_pointers: true,
          },
          strings: {
            command: "strings",
            encoding: "all",
            min_length: KUNA_STRING_MIN_LENGTH,
            termination: "any",
            xrefs: false,
          },
          value_flow: "explicitly-unavailable-v1",
          cache_policy: "live",
          ...(externalSpecs === undefined
            ? {}
            : { external_specs: externalSpecs }),
          ...(functionBounds === undefined
            ? {}
            : { function_bounds: kunaFunctionBoundsParameter(functionBounds) }),
        },
      ),
    });
  }

  closeOwnedResources() {
    return this.#cache?.close() ?? Promise.resolve(ok(null));
  }

  hasPendingOwnedResources(): boolean {
    return this.#cache?.hasPendingCleanup === true;
  }

  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
  ): AnalysisClient {
    const configuration = readKunaConfiguration(
      this.#environment,
      this.#platform,
    );
    if (!configuration.ok)
      return {
        execute: async (operation) =>
          err(
            kunaUnavailable(operation, configuration.error.reason, {
              remediationAction: configuration.error.remediation,
            }),
          ),
        close: async () => ok(null),
      };
    return new KunaSessionClient(target, profile, {
      cache: this.#projectCache(configuration.value),
      runSlots: this.#foregroundSlots(configuration.value),
      environment: this.#environment,
      platform: this.#platform,
      deadline: this.#deadline,
      heapRequest: this.#heapRequest,
      ...(this.#launcher === undefined ? {} : { launcher: this.#launcher }),
    });
  }

  #projectCache(configuration: KunaConfiguration): KunaProjectCache {
    this.#cache ??= new KunaProjectCache(configuration.cacheRoot, {
      maxBytes: configuration.cacheMaxBytes,
      ...(this.#launcher === undefined ? {} : { launcher: this.#launcher }),
    });
    return this.#cache;
  }

  #foregroundSlots(configuration: KunaConfiguration): KunaRunSlots {
    this.#runSlots ??=
      this.#singleFunctionRuns === undefined
        ? KunaRunSlots.forHost(configuration.jobs)
        : new KunaRunSlots(this.#singleFunctionRuns);
    return this.#runSlots;
  }
}

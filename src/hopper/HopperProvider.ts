import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  bindArtifactFileCleanup,
  AnalysisCleanupLease,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  readMachoTargetEncryptionLimitations,
} from "../resources/index.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { AbortedWait } from "../process/AbortablePromise.js";
import { MachoEncryptionObservation } from "../providers/MachoEncryptionObservation.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { fileURLToPath } from "node:url";

import { HOPPER_BRIDGE_SCRIPT_URL } from "./HopperBridgeSources.js";
import { accessSync, constants, statSync } from "node:fs";

import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import type {
  AnalysisClient,
  AnalysisOperation,
  AnalysisClientContext,
  AnalysisProfileResolutionOptions,
  AnalysisProviderCandidate,
  CapabilityDescriptor,
  ProviderAvailability,
  ProviderIdentity,
  ProviderTargetSupport,
} from "../ports/AnalysisProvider.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import type { AppConfig } from "../config/types.js";
import type { LinuxHopperLauncherVerification } from "../ports/LinuxHopperLauncherVerification.js";
import {
  hopperHostSupported,
  selectedHopperLauncherPath,
} from "../hopperPaths/HopperLauncherDiscovery.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Logger } from "pino";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import {
  machoTargetSliceOffset,
  type MachoProgramInput,
} from "../domain/apple/machoEncryptionLimitations.js";
import { err, ok, type Result } from "../domain/result.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { HopperApplicationLauncher } from "./BridgeLauncher.js";
import {
  hopperDeclinedArchitectureReason,
  hopperLoaderArgsForTarget,
  isHopperDeclinedArchitecture,
  resolveHopperAnalysisProfile,
} from "./HopperAnalysisProfile.js";
import { mapHopperFileOffset } from "./HopperFileOffset.js";
import { HopperRegexSearch } from "./HopperRegexSearch.js";
import { HopperClient } from "./HopperClient.js";
import { projectHopperNameInventory } from "./HopperNameInventory.js";
import {
  HopperReplyContractError,
  hopperBridgeMethod,
  hopperReplyJson,
  isHopperOperation,
  type HopperReplyMethod,
} from "./HopperReplyContracts.js";
import { hopperMachOImageSchema } from "./HopperMachOImage.js";
import {
  reconcileHopperCallers,
  reconciliationChildOptions,
  type HopperCallerNativeReply,
  hopperAddressReferencesReason,
  projectHopperAddressReferences,
} from "./HopperCallerReconciliation.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import {
  providerSourceCleanupError,
  sourceReadCleanupFailure,
} from "../providers/sourceReadCleanupError.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";

import { hopperCapabilities } from "./HopperProviderCapabilities.js";
import {
  HOPPER_LAUNCHER_MISSING_REMEDIATION,
  HOPPER_PROVIDER_IDENTITY,
} from "./HopperProviderMetadata.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** Concrete analysis provider backed by REA's private Hopper bridge. */
export class HopperProvider implements AnalysisProviderCandidate {
  private readonly environment: Readonly<NodeJS.ProcessEnv>;
  /** The configured launcher, else the one automatic discovery selected. */
  readonly #launcherSpelling: string;
  readonly #launcherPath: string;
  readonly #ownedResources = new ArtifactResourceScope();
  readonly #inspectionOwner = this.#ownedResources.forCloseOwners();

  /**
   * Host platform, injected so availability and launch-mode decisions can be
   * exercised for any host rather than only the machine running the suite.
   * Mirrors `GhidraProvider`, which already threads its installation host's
   * platform the same way.
   */
  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    environment: Readonly<NodeJS.ProcessEnv>,
    private readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
    /**
     * Linux launcher authentication from Hopper setup, supplied by
     * composition. Without it a Linux launch is refused before Hopper runs.
     */
    private readonly linuxLauncherVerification?: LinuxHopperLauncherVerification,
  ) {
    this.environment = snapshotEnvironment(environment, platform);
    this.#launcherSpelling = selectedHopperLauncherPath(
      config.hopperLauncherPath,
      platform,
      environment,
    );
    // Bind lookup once; retain the selected spelling for diagnostics.
    this.#launcherPath = absoluteCallerPath(this.#launcherSpelling);
  }

  identity(): ProviderIdentity {
    return HOPPER_PROVIDER_IDENTITY;
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return hopperCapabilities(
      this.config.regexMatchingDeadline,
      this.config.regexWorkerHeapRequest,
    );
  }

  inspectAvailability(): ProviderAvailability {
    const diagnostics = {
      launcher_path: this.#launcherSpelling,
      platform: this.platform,
    };
    if (!hopperHostSupported(this.platform))
      return {
        status: "unavailable",
        code: "unsupported_host",
        reason: `Hopper integration is not supported on ${this.platform}.`,
        remediation:
          "Run Hopper analysis on macOS or Linux, or select another analysis provider with REA_ANALYSIS_PROVIDER.",
        diagnostics,
      };
    try {
      accessSync(this.#launcherPath, constants.X_OK);
      // A searchable directory, such as an .app bundle, also passes X_OK.
      if (!statSync(this.#launcherPath).isFile())
        throw new TypeError("Hopper launcher is not a regular file");
      return {
        status: "available",
        code: null,
        reason: null,
        diagnostics,
      };
    } catch (cause: unknown) {
      // best-effort cleanup: optional launcher probing; failure means unavailable.
      void cause;
      return {
        status: "unavailable",
        code: "executable_missing",
        reason: `Hopper launcher is missing or not executable: ${this.#launcherSpelling}`,
        remediation: HOPPER_LAUNCHER_MISSING_REMEDIATION,
        diagnostics,
      };
    }
  }

  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport {
    const diagnostics = {
      target_kind: target.kind,
      target_format: target.format,
      architecture: target.architecture ?? null,
    };
    if (target.kind !== "executable" && target.kind !== "database")
      return {
        status: "unsupported",
        code: "target_kind_unsupported",
        reason: `Hopper cannot directly analyze ${target.kind} targets.`,
        diagnostics,
      };
    if (target.kind === "database" && target.databaseEngine === "ida")
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          "Hopper cannot open IDA databases. Select the ida provider or open the original executable.",
        diagnostics,
      };
    if (target.kind === "database" && this.platform === "darwin")
      return {
        status: "unsupported",
        code: "target_kind_unsupported",
        reason:
          "This Hopper macOS launcher cannot start REA's analysis bridge when opening a saved Hopper database. Open an executable target instead; saved-database analysis is unavailable until Hopper exposes a database launch route that runs the bridge script.",
        diagnostics,
      };
    if (target.kind === "database")
      return {
        status: "supported",
        code: null,
        reason: null,
        diagnostics,
      };
    if (target.format === "gameboy-rom")
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          "Game Boy ROM analysis requires Ghidra with the installed SM83 language.",
        diagnostics,
      };
    if (target.format === "gamecube-dol")
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          "GameCube DOL analysis requires the Ghidra adapter with a caller-selected gamecube-dol format.",
        diagnostics,
      };
    if (isHopperDeclinedArchitecture(target.architecture))
      return {
        status: "unsupported",
        code: "architecture_unsupported",
        reason: hopperDeclinedArchitectureReason(target.architecture),
        diagnostics,
      };
    if (target.format === "raw-binary")
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          "Headerless raw-binary analysis requires the Ghidra adapter with a caller-supplied architecture and entry point.",
        diagnostics,
      };
    if (target.format === "dos-mz" || target.format === "dos-com")
      return {
        status: "unsupported",
        code: "target_format_unsupported",
        reason:
          "DOS MZ/COM analysis requires the Ghidra 16-bit real-mode adapter.",
        diagnostics,
      };
    return {
      status: "supported",
      code: null,
      reason: null,
      diagnostics,
    };
  }

  resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ) {
    const resourceScope = options?.resourceScope ?? this.#inspectionOwner;
    return resolveHopperAnalysisProfile(target, {
      launcherPath: this.#launcherPath,
      loaderArgsOverride: this.config.hopperLoaderArgs,
      provider: HOPPER_PROVIDER_IDENTITY,
      resourceScope,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  hasPendingOwnedResources(): boolean {
    return this.#ownedResources.hasPending;
  }

  async closeOwnedResources() {
    try {
      await this.#ownedResources.close();
      return ok(null);
    } catch (cause: unknown) {
      const failure = new ProviderCleanupError(
        HOPPER_PROVIDER_IDENTITY.id,
        this.#ownedResources.cleanupResources,
        { reason: errorMessage(cause) },
        { cause, operation: "close_owned_resources" },
      );
      bindArtifactFileCleanup(cause, failure);
      return err(failure);
    }
  }

  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
    context?: AnalysisClientContext,
  ): AnalysisClient {
    if (target.kind !== "executable" && target.kind !== "database")
      return {
        execute: (operation) =>
          Promise.resolve(
            err(
              new AnalysisCapabilityUnavailableError(
                HOPPER_PROVIDER_IDENTITY.id,
                operation,
                `Hopper cannot open ${target.kind} targets directly. Inventory or extract the artifact first.`,
              ),
            ),
          ),
        close: () => Promise.resolve(ok(null)),
      };
    const preparation = profile?.parameters.prepared_image;
    const parsedImage =
      preparation === undefined
        ? undefined
        : hopperMachOImageSchema.safeParse(preparation);
    if (parsedImage?.success === false)
      return {
        execute: (operation) =>
          Promise.resolve(
            err(
              new AnalysisCapabilityUnavailableError(
                HOPPER_PROVIDER_IDENTITY.id,
                operation,
                "Hopper prepared-image profile is malformed; resolve the analysis profile again.",
              ),
            ),
          ),
        close: () => Promise.resolve(ok(null)),
      };
    const preparedImage = parsedImage?.data;
    const container =
      preparedImage === undefined
        ? profile?.parameters.macho_container
        : "thin";
    const derivedLoaderArgs = hopperLoaderArgsForTarget(
      target,
      container === "thin" ||
        container === "fat" ||
        container === "fat32" ||
        container === "fat64"
        ? container
        : undefined,
    );
    if (!derivedLoaderArgs.ok)
      return {
        execute: () => Promise.resolve(err(derivedLoaderArgs.error)),
        close: () => Promise.resolve(ok(null)),
      };
    const executionProvider = profile?.provider ?? HOPPER_PROVIDER_IDENTITY;
    const client = new HopperClient({
      launcher: new HopperApplicationLauncher(
        {
          environment: this.environment,
          launcherPath: this.#launcherPath,
          targetPath: target.path,
          targetKind: target.kind,
          ...(target.kind === "executable"
            ? { targetSha256: target.sha256 }
            : {}),
          ...(preparedImage === undefined
            ? {}
            : {
                preparedImage: {
                  image: preparedImage,
                  sourceSha256: target.sha256,
                },
              }),
          loaderArgs:
            this.config.hopperLoaderArgs.length > 0
              ? this.config.hopperLoaderArgs
              : derivedLoaderArgs.value,
          bridgeScriptPath: fileURLToPath(HOPPER_BRIDGE_SCRIPT_URL),
          bridgeMaxRequestBytes: this.config.bridgeMaxRequestBytes,
          ...(this.platform === "linux"
            ? {
                launchMode: "verified_linux_demo" as const,
                demoHelperPath: fileURLToPath(
                  new URL("../../scripts/hopper-demo-x11.py", import.meta.url),
                ),
              }
            : { launchMode: "native" as const }),
        },
        {
          platform: this.platform,
          ...(this.linuxLauncherVerification === undefined
            ? {}
            : {
                verifyLinuxLauncher: this.linuxLauncherVerification.inspect,
                retryPublisherCleanup:
                  this.linuxLauncherVerification.retryCleanup,
              }),
        },
      ),
      ...(context === undefined ? {} : { runId: context.runId }),
      readStartupTimeoutMs: () => this.config.hopperStartupTimeoutMs,
      readStartupTimeoutSource: () => this.config.hopperStartupTimeoutSource,
      bridgeMaxRequestBytes: this.config.bridgeMaxRequestBytes,
      bridgeMaxReplyBytes: this.config.bridgeMaxReplyBytes,
      logger: this.logger.child({ layer: "bridge" }),
      onDiagnostic: (diagnostic) =>
        this.logger.info(diagnostic, "Hopper bridge reported a diagnostic"),
    });
    const regexSearch = new HopperRegexSearch(
      client,
      this.config.regexMatchingDeadline,
      this.config.regexWorkerHeapRequest,
    );
    const sourceReads = new ArtifactResourceScope();
    const sourceLeases = new WeakMap<OwnedFileHandle, AnalysisCleanupLease>();
    const retainSourceDescriptor = (owner: OwnedFileHandle): void => {
      const lease = AnalysisCleanupLease.forCloseOwner(owner, target.path);
      sourceLeases.set(owner, lease);
      sourceReads.retain({
        kind: "lease",
        resource: target.path,
        lease,
      });
    };
    // Read once from the admitted source before the first Mach-O result;
    // other targets have no slice encryption state to wait for. With
    // derived loader arguments Hopper opens REA's thin image of the slice: a
    // prepared image, or a private copy of a thin target. Without a prepared
    // image a universal file reaches Hopper whole, through its FAT loader.
    // REA does not verify the base Hopper loads the thin image at.
    const machoProgram: MachoProgramInput =
      this.config.hopperLoaderArgs.length > 0
        ? {
            kind: "other-program",
            reason:
              "Hopper loaded this image with configured loader arguments, which may rebase it",
          }
        : preparedImage !== undefined || target.format === "mach-o"
          ? { kind: "rea-thin-image-unverified-base", engine: "Hopper" }
          : { kind: "rea-universal-container", engine: "Hopper" };
    // Each shared read, including one restarted after a stopped read, is
    // admitted by its own scope: a descriptor an earlier read failed to close
    // is retried first, and blocks the read while it stays open. Requests
    // already hold `sourceReads` admission, so the reads cannot nest in it.
    const encryptionReads = new ArtifactResourceScope();
    const encryption =
      machoTargetSliceOffset(target) === undefined
        ? undefined
        : new MachoEncryptionObservation((signal) =>
            encryptionReads.run(() =>
              readMachoTargetEncryptionLimitations(
                target,
                machoProgram,
                encryptionReads,
                signal,
              ),
            ),
          );
    const projectExecution = (
      operation: AnalysisOperation,
      normalized: JsonValue,
      rawResult: JsonValue | null = null,
      reconciliationReason?: string,
    ) =>
      createAnalysisExecution(normalized, executionProvider, {
        // Retain the source reply when an adapter-owned projection changes it.
        rawResult,
        ...(reconciliationReason === undefined
          ? {}
          : { cachePolicy: "live" as const }),
        ...(profile === undefined ? {} : { analysisProfile: profile }),
        ...(operation === "procedure_callers" ||
        operation === "procedure_callees" ||
        operation === "analyze_function"
          ? {
              relationshipCoverage: {
                status: "unknown" as const,
                limited_directions:
                  operation === "procedure_callers"
                    ? (["callers"] as const)
                    : operation === "procedure_callees"
                      ? (["callees"] as const)
                      : (["callers", "callees"] as const),
                reason:
                  reconciliationReason ??
                  "Hopper reports caller and callee procedures through independent public API inventories. Their completeness, including resolved tail calls and agreement between reverse and forward relationships, has not been established. Observed relationships are retained.",
              },
            }
          : {}),
        limitations: [
          ...(reconciliationReason === undefined ||
          operation !== "procedure_references"
            ? []
            : [reconciliationReason]),
          ...(target.kind !== "executable"
            ? []
            : [
                preparedImage === undefined
                  ? "REA loaded a digest-verified private executable copy. Evidence identifies the selected original source; Hopper document names describe the private image. The owned image and its Hopper document close together."
                  : "REA loaded a verified thin Mach-O image prepared from the original source. Identity and file offsets refer to the original file. The owned temporary image and its Hopper document close together, including on MCP shutdown.",
              ]),
          ...(encryption?.limitations ?? []),
          ...(this.capabilities().find(
            (descriptor) => descriptor.operation === operation,
          )?.limitations ?? []),
          ...(operation === "read_bytes"
            ? [
                "Hopper byte reads stop at the containing segment's exclusive end; a readable prefix is returned with complete=false when the requested range crosses it.",
              ]
            : []),
          ...(operation === "procedure_references"
            ? [
                "Native CallReference classifications and unresolved targets are preserved. Detailed reference flags and coverage beyond reported CallReference objects remain unknown.",
              ]
            : []),
        ],
      });
    return {
      execute: async (operation, parameters, options) => {
        try {
          return await sourceReads.run(async () => {
            if (!isHopperOperation(operation))
              return err(
                new AnalysisCapabilityUnavailableError(
                  "hopper",
                  operation,
                  "Hopper does not serve this operation.",
                ),
              );
            const observed = await encryption?.observe(options?.signal);
            if (observed instanceof AbortedWait)
              return err(cancelledBy(operation, observed));
            const willReconcile =
              operation === "procedure_callers" ||
              operation === "analyze_function" ||
              (operation === "procedure_references" &&
                parameters.direction === "incoming");
            const callOptions = {
              ...(willReconcile
                ? reconciliationChildOptions(options)
                : options),
              operation,
            };
            // The client validates each reply against its method contract.
            const call = <M extends HopperReplyMethod>(method: M) =>
              client.callTool(method, parameters, callOptions);
            if (operation === "list_names") {
              const names = await call("list_names");
              if (!names.ok) return names;
              const inventory = projectHopperNameInventory(names.value);
              return ok(
                projectExecution(
                  operation,
                  inventory.result,
                  inventory.changed ? names.value : null,
                ),
              );
            }
            if (operation === "address_to_file_offset") {
              const offset = await call("address_to_file_offset");
              if (!offset.ok) return offset;
              const mapped = await mapHopperFileOffset(target, offset.value, {
                ...(options?.signal === undefined
                  ? {}
                  : { signal: options.signal }),
                retainFailedClose: retainSourceDescriptor,
                onCleanupMarker: (marker) => {
                  if (!(marker.cause instanceof RegularFileCleanupFailure))
                    return;
                  sourceLeases
                    .get(marker.cause.owner)
                    ?.bindCleanupError(marker);
                },
              });
              if (!mapped.ok) return mapped;
              return ok(
                projectExecution(operation, mapped.value, offset.value),
              );
            }
            if (willReconcile) {
              const native =
                operation === "procedure_callers"
                  ? await call("rea_caller_base")
                  : operation === "analyze_function"
                    ? await call("analyze_function")
                    : await call("procedure_references");
              // A reply outside its contract keeps its raw reply as partial
              // reconciliation Evidence; other failures return directly.
              // An address outside every procedure has no forward callers to
              // reconcile: Hopper's recorded references are the observation.
              if (
                native.ok &&
                "target_kind" in native.value &&
                native.value.target_kind === "address"
              )
                return ok(
                  projectExecution(
                    operation,
                    projectHopperAddressReferences(native.value),
                    // Retain the target identity and completeness facts.
                    hopperReplyJson(native.value),
                    hopperAddressReferencesReason(native.value),
                  ),
                );
              let nativeReply: Result<
                HopperCallerNativeReply,
                HopperReplyContractError
              >;
              if (native.ok) nativeReply = native;
              else if (native.error instanceof HopperReplyContractError)
                nativeReply = err(native.error);
              else
                return operation === "procedure_callers"
                  ? err(
                      analysisClientFailureForOperation(
                        native.error,
                        "hopper",
                        operation,
                      ),
                    )
                  : native;
              const reconciled = await reconcileHopperCallers(
                client,
                operation,
                parameters,
                nativeReply,
                options,
                this.config.hopperCallerScanBudget,
              );
              if (!reconciled.ok) return reconciled;
              return ok(
                projectExecution(
                  operation,
                  reconciled.value.result,
                  reconciled.value.rawResult,
                  reconciled.value.reason,
                ),
              );
            }
            const result =
              (operation === "search_strings" ||
                operation === "search_procedures") &&
              parameters.mode === "regex"
                ? await regexSearch.execute(operation, parameters, options)
                : await call(hopperBridgeMethod(operation));
            if (!result.ok) return result;
            return ok(
              projectExecution(operation, hopperReplyJson(result.value)),
            );
          });
        } catch (cause: unknown) {
          if (!(cause instanceof ArtifactReaderFailure)) throw cause;
          // A read that left its descriptor open reports its own outcome,
          // such as the caller's cancellation, with that cleanup; a cancelled
          // read keeps the caller's own reason as its cause.
          if (cause.cleanup !== undefined || cause.reason === "cancelled")
            return err(
              classifyProviderFailure(cause, {
                providerId: HOPPER_PROVIDER_IDENTITY.id,
                operation,
                readCleanup: (read, primary) =>
                  sourceReadCleanupFailure(
                    HOPPER_PROVIDER_IDENTITY.id,
                    read,
                    primary,
                    operation,
                  ),
                unclassified: () =>
                  providerSourceCleanupError(
                    HOPPER_PROVIDER_IDENTITY.id,
                    cause,
                    operation,
                  ),
              }),
            );
          return err(
            providerSourceCleanupError(
              HOPPER_PROVIDER_IDENTITY.id,
              cause,
              operation,
            ),
          );
        }
      },
      executeIfReady: async (operation, parameters, options) => {
        // A result before the first execute would lack the encryption state.
        if (
          (operation !== "list_documents" && operation !== "list_procedures") ||
          (encryption !== undefined && encryption.limitations === undefined)
        )
          return undefined;
        const result = await client.callToolIfReady(
          operation,
          parameters,
          options?.signal === undefined ? {} : { signal: options.signal },
        );
        if (result === undefined || !result.ok) return result;
        return ok(projectExecution(operation, result.value));
      },
      runtimeLineageSnapshots: () => {
        const observation = client.runtimeLineage();
        return observation === null
          ? []
          : [{ provider: executionProvider, observation }];
      },
      requestActivitySnapshots: () => {
        const activity = client.requestActivity();
        return [
          {
            provider: executionProvider,
            active:
              activity === null
                ? null
                : {
                    requestId: activity.requestId,
                    operation: activity.operation,
                    elapsedMs: activity.elapsedMs,
                    callerState: activity.callerState,
                  },
            queuedRequests: activity?.queuedRequests ?? 0,
          },
        ];
      },
      operationHealthSnapshot: () => client.operationHealth(),
      close: async (options) => {
        await regexSearch.close();
        let descriptors: AnalysisError | undefined;
        for (const scope of [sourceReads, encryptionReads])
          try {
            await scope.retryCleanup();
          } catch (cause: unknown) {
            if (!(cause instanceof ArtifactReaderFailure)) throw cause;
            const failure = providerSourceCleanupError(
              HOPPER_PROVIDER_IDENTITY.id,
              cause,
              "close_binary",
            );
            descriptors =
              descriptors === undefined
                ? failure
                : analysisErrorWithCleanupDependencies(
                    descriptors,
                    failure,
                    "close_binary",
                  );
          }
        const closed = await client.close(options);
        if (descriptors === undefined) return closed;
        return closed.ok
          ? err(descriptors)
          : err(
              analysisErrorWithCleanupDependencies(
                closed.error,
                descriptors,
                "close_binary",
              ),
            );
      },
    };
  }
}

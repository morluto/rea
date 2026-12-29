import { z } from "zod";
import type { InvestigationStatistics } from "../../domain/investigationLifecycle.js";
import { artifactTargetRefusal } from "../../domain/apple/artifactTargetApplicability.js";
import { targetApplicabilityRefusal } from "../../domain/targetApplicability.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { ResolvedAppBundleResourceRoot } from "../../domain/apple/bundleResourceRoot.js";
import { binaryTargetSummary } from "./BinaryTargetSummary.js";
import {
  ownedJsonObjectSchema,
  type JsonValue,
} from "../../domain/jsonValue.js";
import type { ProviderOperationHealth } from "../../domain/providerOperationHealth.js";
import type {
  CapabilityDescriptor,
  ProviderIdentity,
  ProviderCommandCleanup,
  ProviderRequestActivitySnapshot,
  ProviderRuntimeLineageSnapshot,
} from "../../ports/AnalysisProvider.js";
import {
  PROVIDER_EFFECT_NAMES,
  providerCapabilitySet,
  analysisProviderCandidate,
  analysisProviderCandidateSummary,
  type ProviderCapabilitySet,
} from "../../contracts/toolOutputSchemaPrimitives.js";
import type {
  SessionProviderRoute,
  SessionProviderRouter,
} from "./SessionProviderRouter.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import type {
  BinarySessionDetail,
  ProviderSessionReset,
} from "../../contracts/sessionStatusContract.js";
import type { AnalysisCleanupRetry } from "../../domain/analysisErrorRecovery.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import type { ProviderSelectionRejection } from "../../domain/providerSelectionError.js";

export interface BinarySessionStatusOptions {
  readonly detail?: BinarySessionDetail;
  readonly signal?: AbortSignal;
  readonly refreshCandidates?: boolean;
}

interface BinarySessionStatusInput extends BinarySessionStatusOptions {
  readonly investigation: InvestigationStatistics;
  readonly target: BinaryTarget | undefined;
  readonly bundleResourceRoot?: ResolvedAppBundleResourceRoot;
  readonly resourceCapabilities?: readonly CapabilityDescriptor[];
  readonly route: SessionProviderRoute;
  readonly router: Pick<SessionProviderRouter, "candidateStatuses">;
  readonly runtimeUnavailability: ReadonlyMap<
    string,
    { readonly reason: string }
  >;
  readonly runId: string | undefined;
  readonly sessionResets: readonly ProviderSessionReset[];
  readonly runtimeLineageSnapshots: readonly ProviderRuntimeLineageSnapshot[];
  readonly requestActivitySnapshots: readonly ProviderRequestActivitySnapshot[];
  readonly providerOperationHealth?: ProviderOperationHealth | null;
  readonly analysisStart?: {
    readonly state: "preparing" | "ready" | "failed";
    readonly providerId: string;
    readonly error?: AnalysisError;
  };
  readonly cleanup: BinarySessionCleanup | undefined;
}

export type BinarySessionCleanup =
  | {
      readonly kind: "retained";
      readonly retry: AnalysisCleanupRetry | undefined;
    }
  | {
      readonly kind: "active_commands";
      readonly providers: readonly ProviderCommandCleanup[];
      readonly canOfferClose: boolean;
    };

const cleanupStatus = (cleanup: BinarySessionCleanup | undefined) => {
  if (cleanup === undefined) return { cleanup_pending: false };
  if (cleanup.kind === "retained")
    return {
      cleanup_pending: true,
      ...(cleanup.retry === undefined
        ? {}
        : { cleanup_retry: { ...cleanup.retry } }),
    };
  return {
    cleanup_pending: true,
    active_command_cleanup: {
      providers: cleanup.providers
        .map(({ providerId, unconfirmedStops }) => ({
          provider_id: providerId,
          unconfirmed_stops: unconfirmedStops,
        }))
        .sort((left, right) =>
          compareUnicodeCodePoints(left.provider_id, right.provider_id),
        ),
      ...(cleanup.canOfferClose ? { close_operation: "close_binary" } : {}),
    },
  };
};

export const currentRouteCapability = (
  descriptor: CapabilityDescriptor,
  target: BinaryTarget | undefined,
  runtimeUnavailability: ReadonlyMap<string, { readonly reason: string }>,
) => {
  const targetRefusal =
    target === undefined
      ? undefined
      : descriptor.targetApplicability === undefined
        ? artifactTargetRefusal(descriptor.operation, target)
        : targetApplicabilityRefusal(descriptor.targetApplicability, target);
  if (targetRefusal !== undefined && descriptor.available)
    return {
      ...descriptor,
      available: false as const,
      availabilityCode: targetRefusal.code,
      reason: targetRefusal.reason,
    };
  const unavailable = runtimeUnavailability.get(descriptor.operation);
  return unavailable === undefined
    ? descriptor
    : runtimeUnavailable(descriptor, unavailable);
};

export const binarySessionStatus = async ({
  investigation,
  target,
  bundleResourceRoot,
  resourceCapabilities = [],
  route,
  router,
  runtimeUnavailability,
  runId,
  sessionResets,
  runtimeLineageSnapshots,
  requestActivitySnapshots,
  providerOperationHealth,
  analysisStart,
  cleanup,
  detail = "complete",
  signal,
  refreshCandidates = false,
}: BinarySessionStatusInput): Promise<JsonValue> => {
  const routeCapabilities = (
    bundleResourceRoot === undefined
      ? [...route.capabilities.values()]
      : [...resourceCapabilities]
  )
    .filter(({ operation }) => operation !== "inventory_artifact")
    .sort((left, right) =>
      compareUnicodeCodePoints(left.operation, right.operation),
    )
    .map((descriptor) =>
      currentRouteCapability(descriptor, target, runtimeUnavailability),
    );
  const capabilities = providerCapabilitySets(routeCapabilities);
  const analysisProviderBinding =
    bundleResourceRoot !== undefined
      ? null
      : route.binding === null
        ? null
        : {
            provider: providerSummary(route.binding.identity),
            selection_source: route.binding.selectionSource,
            analysis_profile: structuredClone(route.binding.profile),
            ...(route.binding.releaseVerification === undefined
              ? {}
              : {
                  release_verification: structuredClone(
                    route.binding.releaseVerification,
                  ),
                }),
          };
  const analysisProviderCandidates =
    bundleResourceRoot !== undefined
      ? []
      : (
          await router.candidateStatuses(route, {
            ...(signal === undefined ? {} : { signal }),
            ...(target === undefined ? {} : { target }),
            refresh: refreshCandidates,
          })
        ).map((candidate) =>
          detail === "summary"
            ? {
                provider: providerSummary(candidate.provider),
                availability: providerStateSummary(candidate.availability),
                target_support: providerStateSummary(candidate.targetSupport),
                selected: candidate.selected,
                selection_source: candidate.selectionSource,
                rejections: candidate.rejections.map(rejectionSummary),
              }
            : {
                provider: providerSummary(candidate.provider),
                availability: structuredClone(candidate.availability),
                target_support: structuredClone(candidate.targetSupport),
                selected: candidate.selected,
                selection_source: candidate.selectionSource,
                rejections: candidate.rejections.map(selectionRejection),
                capabilities: providerCapabilitySets(
                  candidate.capabilities
                    .slice()
                    .filter(
                      ({ operation }) => operation !== "inventory_artifact",
                    )
                    .sort((left, right) =>
                      compareUnicodeCodePoints(left.operation, right.operation),
                    ),
                ),
              },
        );
  const common = {
    investigation,
    ...cleanupStatus(cleanup),
    capabilities,
    analysis_provider_binding: analysisProviderBinding,
    analysis_provider_candidates: analysisProviderCandidates,
    analysis_provider_candidates_observed:
      bundleResourceRoot !== undefined
        ? "not_applicable"
        : route.selection === undefined || refreshCandidates
          ? "status_request"
          : "target_selection",
    analysis_run:
      runId === undefined
        ? null
        : {
            run_id: runId,
            ...(sessionResets.length === 0
              ? {}
              : { provider_session_resets: [...sessionResets] }),
            process_lineage: processLineageStatus(runtimeLineageSnapshots),
          },
    analysis_activity: requestActivityStatus(requestActivitySnapshots),
    provider_operation_health: providerOperationHealthStatus(
      providerOperationHealth,
    ),
    ...(analysisStart === undefined
      ? {}
      : {
          analysis_start: {
            state: analysisStart.state,
            provider_id: analysisStart.providerId,
            ...(analysisStart.error === undefined
              ? {}
              : {
                  error: {
                    code: projectAnalysisError(analysisStart.error).code,
                    message: projectAnalysisError(analysisStart.error).message,
                  },
                }),
          },
        }),
  };
  return target === undefined
    ? bundleResourceRoot === undefined
      ? { open: false, ...common }
      : {
          open: true,
          ...common,
          session_kind: "bundle_resources",
          resource_root: {
            caller_path: bundleResourceRoot.callerPath,
            canonical_path: bundleResourceRoot.canonicalPath,
            info_plist_path: bundleResourceRoot.infoPlistPath,
            layout: bundleResourceRoot.layout,
            executable_sha256: bundleResourceRoot.executableSha256,
          },
        }
    : {
        open: true,
        ...common,
        ...binaryTargetSummary(target),
      };
};

const runtimeUnavailable = (
  descriptor: CapabilityDescriptor,
  observation: { readonly reason: string; readonly remediation?: string },
): CapabilityDescriptor & { readonly runtimeUnavailable?: true } => {
  const { reason, remediation } = observation;
  if (descriptor.available) {
    const { availabilityCode: _available, ...declared } = descriptor;
    return {
      ...declared,
      available: false,
      reason,
      ...(remediation === undefined ? {} : { remediation }),
      runtimeUnavailable: true,
    };
  }
  const { remediation: _superseded, ...declared } = descriptor;
  return {
    ...declared,
    reason,
    ...(remediation === undefined ? {} : { remediation }),
  };
};

const advertisedCapabilitySurfaces = z.object({
  capabilities: z.array(providerCapabilitySet),
  analysis_provider_candidates: z.array(
    z.union([analysisProviderCandidate, analysisProviderCandidateSummary]),
  ),
});

export const restrictAdvertisedCapabilities = (
  status: unknown,
  isOperationAdvertised: (operation: string) => boolean,
): Readonly<Record<string, JsonValue>> => {
  const object = ownedJsonObjectSchema.parse(status);
  const { capabilities, analysis_provider_candidates } =
    advertisedCapabilitySurfaces.parse(object);
  return {
    ...object,
    capabilities: restrictCapabilitySets(
      capabilities,
      isOperationAdvertised,
    ) as unknown as JsonValue,
    analysis_provider_candidates: analysis_provider_candidates.map(
      (candidate) => ({
        ...candidate,
        ...("capabilities" in candidate
          ? {
              capabilities: restrictCapabilitySets(
                candidate.capabilities,
                isOperationAdvertised,
              ),
            }
          : {}),
      }),
    ) as unknown as JsonValue,
  };
};

const restrictCapabilitySets = (
  sets: readonly ProviderCapabilitySet[],
  isOperationAdvertised: (operation: string) => boolean,
): ProviderCapabilitySet[] =>
  sets.flatMap((set) => {
    const groups = set.groups.flatMap((group) => {
      const operations = group.operations.filter(isOperationAdvertised);
      return operations.length === 0 ? [] : [{ ...group, operations }];
    });
    return groups.length === 0 ? [] : [{ ...set, groups }];
  });

const requestActivityStatus = (
  snapshots: readonly ProviderRequestActivitySnapshot[],
) => {
  const providers = snapshots
    .slice()
    .sort((left, right) =>
      compareUnicodeCodePoints(left.provider.id, right.provider.id),
    )
    .map(({ provider, active, queuedRequests }) => ({
      provider: providerSummary(provider),
      active:
        active === null
          ? null
          : {
              request_id: active.requestId,
              operation: active.operation,
              elapsed_ms: active.elapsedMs,
              caller_state: active.callerState,
            },
      queued_requests: queuedRequests,
    }));
  const active = snapshots.flatMap((snapshot) =>
    snapshot.active === null ? [] : [snapshot.active],
  );
  return {
    status:
      snapshots.length === 0
        ? "not_observed"
        : active.length > 0
          ? "busy"
          : "idle",
    providers,
  };
};

const providerStateSummary = <
  State extends {
    readonly status: string;
    readonly code: string | null;
    readonly reason: string | null;
  },
>({
  status,
  code,
  reason,
}: State) => ({ status, code, reason });

const providerSummary = ({
  id,
  name,
  version,
}: {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
}) => ({ id, name, version });

const selectionRejection = ({
  providerId,
  origin,
  code,
  reason,
  remediation,
  diagnostics,
}: ProviderSelectionRejection) => ({
  provider_id: providerId,
  origin,
  code,
  reason,
  ...(remediation === undefined ? {} : { remediation }),
  diagnostics: structuredClone(diagnostics),
});

const rejectionSummary = ({
  providerId,
  origin,
  code,
  reason,
}: ProviderSelectionRejection) => ({
  provider_id: providerId,
  origin,
  code,
  reason,
});

const processLineageStatus = (
  snapshots: readonly ProviderRuntimeLineageSnapshot[],
) =>
  snapshots.length === 0
    ? { status: "not_observed" }
    : {
        status: "snapshots",
        snapshots: snapshots
          .slice()
          .sort((left, right) =>
            compareUnicodeCodePoints(left.provider.id, right.provider.id),
          )
          .map(({ provider, observation }) => ({
            provider: providerSummary(provider),
            observation:
              observation.status === "unavailable"
                ? {
                    status: observation.status,
                    observed_at: observation.observedAt,
                    launcher_pid: observation.launcherPid,
                    process_group_id: observation.processGroupId,
                    reason: observation.reason,
                  }
                : {
                    status: observation.status,
                    observed_at: observation.observedAt,
                    launcher_pid: observation.lineage.launcherPid,
                    launcher_parent_pid: observation.lineage.launcherParentPid,
                    process_group_id: observation.lineage.processGroupId,
                    descendants: observation.lineage.descendants.map(
                      ({ pid, parentPid, processGroupId }) => ({
                        pid,
                        parent_pid: parentPid,
                        process_group_id: processGroupId,
                      }),
                    ),
                  },
          })),
      };

type CapabilityEffectName = (typeof PROVIDER_EFFECT_NAMES)[number];
type CapabilityAvailabilityCode = Exclude<
  CapabilityDescriptor["availabilityCode"],
  undefined
>;
type CapabilityProjection = Omit<
  CapabilityDescriptor,
  "operation" | "available" | "reason"
> & { readonly operation: string; readonly runtimeUnavailable?: true } & (
    | { readonly available: true; readonly reason: null }
    | {
        readonly available: false;
        readonly reason: string;
        readonly remediation?: string;
      }
  );
type ProviderCapabilityGroup = ProviderCapabilitySet["groups"][number];

export const providerCapabilitySets = (
  descriptors: readonly CapabilityProjection[],
): ProviderCapabilitySet[] => {
  const providers = new Map<
    string,
    {
      readonly identity: ProviderIdentity;
      readonly descriptors: CapabilityProjection[];
    }
  >();
  for (const descriptor of descriptors) {
    const key = JSON.stringify([
      descriptor.provider.id,
      descriptor.provider.name,
      descriptor.provider.version,
    ]);
    const provider = providers.get(key);
    if (provider === undefined)
      providers.set(key, {
        identity: descriptor.provider,
        descriptors: [descriptor],
      });
    else provider.descriptors.push(descriptor);
  }
  return [...providers.values()].map(({ identity, descriptors: owned }) => {
    const sharedLimitations = commonLimitationsPrefix(owned);
    const groups = new Map<string, ProviderCapabilityGroup>();
    for (const descriptor of owned) {
      const effects = enabledCapabilityEffects(descriptor);
      const limitations = descriptor.limitations.slice(
        sharedLimitations.length,
      );
      const availabilityCode: CapabilityAvailabilityCode | null =
        descriptor.availabilityCode ?? null;
      const status = descriptor.available
        ? {
            available: true as const,
            reason: null,
            availability_code: null,
          }
        : {
            available: false as const,
            reason: descriptor.reason,
            availability_code: availabilityCode,
            ...(descriptor.runtimeUnavailable === true
              ? { runtime_unavailable: true as const }
              : {}),
            ...(descriptor.remediation === undefined
              ? {}
              : { remediation: descriptor.remediation }),
          };
      const key = JSON.stringify([
        effects,
        limitations,
        descriptor.nativeValueFlow ?? null,
        descriptor.independentDecompile ?? null,
        descriptor.callDestinationDecompile ?? null,
        status.available,
        status.reason,
        status.availability_code,
        status.available ? null : (status.runtime_unavailable ?? null),
        status.available ? null : (status.remediation ?? null),
      ]);
      const group = groups.get(key);
      if (group === undefined)
        groups.set(key, {
          operations: [descriptor.operation],
          effects,
          limitations,
          ...(descriptor.nativeValueFlow === undefined
            ? {}
            : { native_value_flow: descriptor.nativeValueFlow }),
          ...(descriptor.independentDecompile === undefined
            ? {}
            : { independent_decompile: descriptor.independentDecompile }),
          ...(descriptor.callDestinationDecompile === undefined
            ? {}
            : {
                call_destination_decompile: descriptor.callDestinationDecompile,
              }),
          ...status,
        });
      else group.operations.push(descriptor.operation);
    }
    return {
      provider: providerSummary(identity),
      shared_limitations: sharedLimitations,
      groups: [...groups.values()],
    };
  });
};

const commonLimitationsPrefix = (
  descriptors: readonly CapabilityProjection[],
): string[] => {
  const first = descriptors[0]?.limitations;
  if (first === undefined) return [];
  let length = first.length;
  for (const descriptor of descriptors.slice(1)) {
    length = Math.min(length, descriptor.limitations.length);
    let index = 0;
    while (index < length && first[index] === descriptor.limitations[index])
      index++;
    length = index;
  }
  return first.slice(0, length);
};

const enabledCapabilityEffects = (
  descriptor: CapabilityProjection,
): CapabilityEffectName[] => {
  const effectValues = {
    mutates_artifact: descriptor.effects.mutatesArtifact,
    launches_process: descriptor.effects.launchesProcess,
    may_show_ui: descriptor.effects.mayShowUi,
    may_access_network: descriptor.effects.mayAccessNetwork,
    may_write_filesystem: descriptor.effects.mayWriteFilesystem,
    changes_permissions: descriptor.effects.changesPermissions,
    requires_root: descriptor.effects.requiresRoot,
  } satisfies Record<CapabilityEffectName, boolean>;
  return PROVIDER_EFFECT_NAMES.filter((name) => effectValues[name]);
};

const providerOperationHealthStatus = (
  health: ProviderOperationHealth | null | undefined,
): JsonValue => {
  if (health === undefined || health === null) return null;
  return {
    state: health.state,
    stage: health.stage,
    retry_action: health.retryAction,
    exit_code: health.exitCode,
    requests: health.requests.map((request) => ({
      request_id: request.requestId,
      operation: request.operation,
      stage: request.stage,
    })),
  };
};

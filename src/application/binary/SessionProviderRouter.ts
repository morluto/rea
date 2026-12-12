import type { AnalysisProviderSelector } from "../../domain/providerSelection.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import { ProviderSelectionError } from "../../domain/providerSelectionError.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../../domain/result.js";
import type {
  AnalysisClient,
  AnalysisClientContext,
  AnalysisProvider,
  CapabilityDescriptor,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import {
  BINARY_OVERVIEW_SOURCES,
  supportsBinaryOverview,
} from "../BinaryOverviewSources.js";
import {
  AnalysisProviderRegistry,
  type AnalysisProviderBinding,
  type AnalysisProviderCandidateStatus,
  type AnalysisProviderSelection,
} from "./AnalysisProviderRegistry.js";
import { CompositeProvider } from "./CompositeProvider.js";
import {
  alternativeProviderFor,
  type ProviderAlternative,
} from "../OperationAlternatives.js";

/** Immutable operation routes and binding metadata for one target transition. */
export interface SessionProviderRoute {
  readonly identity: ProviderIdentity;
  readonly capabilities: ReadonlyMap<string, CapabilityDescriptor>;
  readonly profile: AnalysisProfileCommitment | null;
  readonly refreshAfterRetirement?: true;
  readonly binding: AnalysisProviderBinding | null;
  readonly selection: AnalysisProviderSelection | undefined;
  createClient(
    target: BinaryTarget,
    context: AnalysisClientContext,
  ): AnalysisClient;
}

/** Resolve one registry-selected deep provider and disjoint auxiliary families. */
export class SessionProviderRouter {
  private constructor(
    private readonly registry: AnalysisProviderRegistry,
    private readonly auxiliaryProviders: readonly AnalysisProvider[],
    private readonly route: SessionProviderRoute,
  ) {}

  /** Create selection-aware routing while keeping auxiliary families disjoint. */
  static selectable(
    registry: AnalysisProviderRegistry,
    auxiliaryProviders: readonly AnalysisProvider[],
  ): SessionProviderRouter {
    const identities = [
      ...registry.identities(),
      ...auxiliaryProviders.map((provider) => provider.identity()),
    ];
    assertUniqueProviderIds(identities);
    const auxiliaryOperations = assertDisjoint(auxiliaryProviders);
    for (const operation of registry.declaredOperations())
      if (auxiliaryOperations.has(operation))
        throw new TypeError(
          `Deep and auxiliary providers both declare operation ${operation}`,
        );
    const initialRoute = selectableRoute(auxiliaryProviders, undefined);
    return new SessionProviderRouter(
      registry,
      [...auxiliaryProviders],
      initialRoute,
    );
  }

  /** Target-free routes and discovery metadata. */
  initialRoute(): SessionProviderRoute {
    return this.route;
  }

  /** Auxiliary-only router for target-selected operations that do not select a deep provider. */
  auxiliaryOnly(): SessionProviderRouter {
    return new SessionProviderRouter(
      new AnalysisProviderRegistry([]),
      this.auxiliaryProviders,
      this.route,
    );
  }

  /** Close provider owners not represented by the currently bound client. */
  closeOwnedResources() {
    return this.registry.closeOwnedResources();
  }

  /** Report retained candidate cleanup without performing cleanup work. */
  hasPendingOwnedResources(): boolean {
    return this.registry.hasPendingOwnedResources();
  }

  /** Resolve target routes before any provider client is created. */
  async resolve(
    target: BinaryTarget,
    providerId?: AnalysisProviderSelector,
    signal?: AbortSignal,
  ): Promise<Result<SessionProviderRoute, AnalysisError>> {
    const resolutionOptions = signal === undefined ? undefined : { signal };
    const selected = await this.registry.select(
      target,
      providerId,
      resolutionOptions,
    );
    return selected.ok
      ? ok(selectableRoute(this.auxiliaryProviders, selected.value))
      : selected;
  }

  /** Refresh only provider selections whose state can be published by close. */
  async refreshAfterRetirement(
    route: SessionProviderRoute,
    target: BinaryTarget,
    signal?: AbortSignal,
  ): Promise<Result<SessionProviderRoute, AnalysisError>> {
    if (route.refreshAfterRetirement !== true || route.binding === null)
      return ok(route);
    const refreshed = await this.registry.select(
      target,
      route.binding.identity.id,
      signal === undefined ? {} : { signal },
    );
    if (!refreshed.ok) return refreshed;
    return ok(
      selectableRoute(this.auxiliaryProviders, {
        ...refreshed.value,
        requestedProviderId:
          route.selection?.requestedProviderId ??
          refreshed.value.requestedProviderId,
        binding:
          refreshed.value.binding === null
            ? null
            : {
                ...refreshed.value.binding,
                selectionSource: route.binding.selectionSource,
              },
      }),
    );
  }

  /** Preserve selection observations unless a caller requests a fresh inspection. */
  async candidateStatuses(
    route: SessionProviderRoute,
    options: {
      readonly signal?: AbortSignal;
      readonly target?: BinaryTarget;
      readonly refresh?: boolean;
    } = {},
  ): Promise<readonly AnalysisProviderCandidateStatus[]> {
    const { signal, target, refresh = false } = options;
    const candidates =
      refresh && route.selection !== undefined
        ? await this.registry.candidates(
            target,
            signal === undefined ? {} : { signal },
          )
        : (route.selection?.candidates ??
          (await this.registry.candidates(
            undefined,
            signal === undefined ? {} : { signal },
          )));
    const binding = route.binding;
    if (binding === null) return candidates;
    return candidates.map((candidate) => {
      const selected = candidate.provider.id === binding.identity.id;
      return {
        ...candidate,
        selected,
        selectionSource: selected ? binding.selectionSource : null,
      };
    });
  }

  /**
   * A configured, available provider other than the selected one that offers
   * `operation` for the current target, or undefined. Reads the selection's
   * observed candidates so a refusal names no unverified sibling.
   */
  alternativeProviderFor(
    route: SessionProviderRoute,
    operation: string,
  ): ProviderAlternative | undefined {
    const binding = route.binding;
    if (binding === null) return undefined;
    return alternativeProviderFor(
      operation,
      (route.selection?.candidates ?? [])
        .filter((candidate) => candidate.provider.id !== binding.identity.id)
        .map((candidate) => ({
          provider: candidate.provider,
          available: candidate.availability.status === "available",
          targetSupported: candidate.targetSupport.status === "supported",
          operations: candidate.capabilities,
        })),
    );
  }

  /** Produce exact candidate rejections for an intentionally unbound route. */
  unboundOperationError(
    operation: string,
    route: SessionProviderRoute,
  ): ProviderSelectionError | undefined {
    if (route.binding !== null || route.selection === undefined)
      return undefined;
    // The private aggregate probe is the first read of the public overview.
    // A pending provider choice must cover the full workflow.
    if (
      operation === BINARY_OVERVIEW_SOURCES.aggregate &&
      route.selection.selectionState === "selection_required"
    ) {
      const hasRouteSource = (source: string) =>
        route.capabilities.get(source)?.available === true;
      if (supportsBinaryOverview(hasRouteSource)) return undefined;
      return this.registry.unboundOperationError(
        "binary_overview",
        route.selection,
        (hasCandidateSource) =>
          supportsBinaryOverview(
            (source) => hasRouteSource(source) || hasCandidateSource(source),
          ),
      );
    }
    if (!this.registry.declaredOperations().includes(operation))
      return undefined;
    return this.registry.unboundOperationError(operation, route.selection);
  }
}

const selectableRoute = (
  auxiliaryProviders: readonly AnalysisProvider[],
  selection: AnalysisProviderSelection | undefined,
): SessionProviderRoute => {
  const binding = selection?.binding ?? null;
  const providers = [
    ...auxiliaryProviders,
    ...(binding === null ? [] : [binding.provider]),
  ];
  const provider =
    binding === null && providers.length === 1
      ? providers[0]
      : providers.length === 0
        ? undefined
        : new CompositeProvider(
            providers,
            binding?.createClient === undefined
              ? new Map()
              : new Map([[binding.identity.id, binding.createClient]]),
          );
  const identity = provider?.identity() ?? emptyProviderIdentity();
  // The binding attributes deep-provider capabilities to the resolved version.
  const capabilities = capabilityMap([
    ...auxiliaryProviders.flatMap((auxiliary) => auxiliary.capabilities()),
    ...(binding?.capabilities ?? []),
  ]);
  return {
    identity,
    capabilities,
    profile: binding?.profile ?? null,
    ...(binding?.refreshAfterRetirement === undefined
      ? {}
      : { refreshAfterRetirement: binding.refreshAfterRetirement }),
    binding,
    selection,
    createClient: (target, context) =>
      provider?.createClient(target, binding?.profile, context) ??
      emptyClient(identity),
  };
};

const emptyClient = (identity: ProviderIdentity): AnalysisClient => ({
  execute: (operation) =>
    operation === "health"
      ? Promise.resolve(
          ok({
            result: null,
            rawResult: null,
            provider: identity,
            limitations: [],
            locations: [],
            subject: null,
          }),
        )
      : Promise.resolve(
          err(
            new AnalysisCapabilityUnavailableError(
              identity.id,
              operation,
              "operation is not declared by this provider set",
            ),
          ),
        ),
  close: () => Promise.resolve(ok(null)),
});

const emptyProviderIdentity = (): ProviderIdentity => ({
  id: "composite:none",
  name: "REA composite analysis provider",
  version: null,
});

const capabilityMap = (
  capabilities: readonly CapabilityDescriptor[],
): ReadonlyMap<string, CapabilityDescriptor> =>
  new Map(capabilities.map((descriptor) => [descriptor.operation, descriptor]));

const assertDisjoint = (
  providers: readonly AnalysisProvider[],
): ReadonlySet<string> => {
  const routes = new Set<string>();
  for (const provider of providers)
    for (const { operation } of provider.capabilities()) {
      if (routes.has(operation))
        throw new TypeError(
          `Multiple auxiliary providers declare operation ${operation}`,
        );
      routes.add(operation);
    }
  return routes;
};

const assertUniqueProviderIds = (
  identities: readonly ProviderIdentity[],
): void => {
  const ids = new Set<string>();
  for (const identity of identities) {
    if (ids.has(identity.id))
      throw new TypeError(`Duplicate configured provider ID: ${identity.id}`);
    ids.add(identity.id);
  }
};

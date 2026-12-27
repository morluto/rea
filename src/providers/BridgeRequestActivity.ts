import type {
  ProviderIdentity,
  ProviderRequestActivitySnapshot,
} from "../ports/AnalysisProvider.js";

export type BridgeRequestActivity = NonNullable<
  ProviderRequestActivitySnapshot["active"]
> &
  Pick<ProviderRequestActivitySnapshot, "queuedRequests">;

export const bridgeRequestActivitySnapshots = (
  provider: ProviderIdentity,
  activity: BridgeRequestActivity | null | undefined,
): readonly ProviderRequestActivitySnapshot[] => {
  if (activity === undefined) return [];
  if (activity === null) return [{ provider, active: null, queuedRequests: 0 }];
  const { queuedRequests, ...active } = activity;
  return [{ provider, active, queuedRequests }];
};

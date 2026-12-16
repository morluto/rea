export interface ToolEffects {
  readonly mutatesTarget: boolean;
  readonly mutatesSession: boolean;
  readonly writesFilesystem: boolean;
  readonly launchesProcess: boolean;
  readonly accessesNetwork: boolean;
  readonly changesUiState: boolean;
  readonly mayDiscardData: boolean;
  readonly executesForeignCode: boolean;
  readonly mutatesDevice: boolean;
  readonly idempotent: boolean;
}

export interface DerivedToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export const toolEffects = (
  overrides: Partial<ToolEffects> = {},
): ToolEffects => ({
  mutatesTarget: false,
  mutatesSession: false,
  writesFilesystem: false,
  launchesProcess: false,
  accessesNetwork: false,
  changesUiState: false,
  mayDiscardData: false,
  executesForeignCode: false,
  mutatesDevice: false,
  idempotent: true,
  ...overrides,
});

export const evidenceEffects = toolEffects({ mutatesSession: true });
export const nativeEvidenceEffects = toolEffects({
  mutatesSession: true,
  launchesProcess: true,
});
export const artifactInspectionEffects = toolEffects({
  mutatesSession: true,
  launchesProcess: true,
  writesFilesystem: true,
});
export const browserEvidenceEffects = toolEffects({
  mutatesSession: true,
  accessesNetwork: true,
});

export type EffectAudit =
  | ToolEffects
  | { readonly session: ToolEffects; readonly global: Partial<ToolEffects> };

export const providerEffects = (
  session: ToolEffects,
  global: Partial<ToolEffects>,
): EffectAudit => ({ session, global });

export const providerRemoteEffects = {
  launchesProcess: true,
  writesFilesystem: true,
  accessesNetwork: true,
};
export const providerNetworkEvidenceEffects = providerEffects(
  evidenceEffects,
  providerRemoteEffects,
);
export const providerUiNetworkEvidenceEffects = providerEffects(
  evidenceEffects,
  {
    ...providerRemoteEffects,
    changesUiState: true,
  },
);

export const annotationsFromEffects = (
  value: ToolEffects,
): DerivedToolAnnotations => ({
  readOnlyHint: !(
    value.mutatesTarget ||
    value.mutatesSession ||
    value.writesFilesystem ||
    value.launchesProcess ||
    value.accessesNetwork ||
    value.changesUiState ||
    value.mayDiscardData ||
    value.executesForeignCode ||
    value.mutatesDevice
  ),
  destructiveHint:
    value.mayDiscardData || value.executesForeignCode || value.mutatesDevice,
  idempotentHint: value.idempotent,
  openWorldHint: value.launchesProcess || value.accessesNetwork,
});

const TARGET_CONTENT_FREE_TOOLS: ReadonlySet<string> = new Set([
  "inspect_analysis_settings",
  "update_analysis_settings",
  "export_evidence_bundle",
  "search_guidance",
  "read_guidance_section",
  "guided_workflows",
  "record_unknown",
]);

export const toolReturnsTargetContent = (name: string): boolean =>
  !TARGET_CONTENT_FREE_TOOLS.has(name);

export const toolContractMetadata = (name: string, audit: EffectAudit) => {
  const sessionEffects = "session" in audit ? audit.session : audit;
  const effects =
    "session" in audit
      ? toolEffects({ ...audit.session, ...audit.global })
      : audit;
  return {
    title: name
      .split("_")
      .map((word) => word[0]?.toUpperCase() + word.slice(1))
      .join(" "),
    effects,
    sessionEffects,
    annotations: annotationsFromEffects(effects),
    returnsTargetContent: toolReturnsTargetContent(name),
  };
};

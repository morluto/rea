/** Possible effects across a tool's supported inputs, including temporary work. */
export interface ToolEffects {
  readonly mutatesTarget: boolean;
  /**
   * Changes REA session state the caller observes beyond retaining Evidence:
   * the active target or engine, navigation, analysis settings, tracked
   * unknowns, live debugger or instrumentation sessions, or discarded records.
   */
  readonly mutatesSession: boolean;
  /**
   * Retains additive Evidence in REA's own session. Retained Evidence stays
   * retrievable and changes nothing outside REA, so it is not an environment
   * change and leaves the tool read-only when no other effect applies.
   */
  readonly recordsEvidence: boolean;
  readonly writesFilesystem: boolean;
  readonly launchesProcess: boolean;
  readonly accessesNetwork: boolean;
  readonly changesUiState: boolean;
  /** Can overwrite, clear, or drop state that the caller cannot recover from REA. */
  readonly mayDiscardData: boolean;
  /**
   * Runs or drives code REA does not own on the host: the analysis target, a
   * caller-selected executable, or the application loaded into one. Running
   * REA's own pinned helpers or operator-configured analysis engines does not
   * count.
   */
  readonly executesForeignCode: boolean;
  /** Changes an attached Android device: packages, files, or running apps. */
  readonly mutatesDevice: boolean;
  readonly idempotent: boolean;
}

/** MCP execution hints derived only from canonical effects. */
export interface DerivedToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

/** Effects with every possibility off except idempotence, plus the overrides. */
export const toolEffects = (
  overrides: Partial<ToolEffects> = {},
): ToolEffects => ({
  mutatesTarget: false,
  mutatesSession: false,
  recordsEvidence: false,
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

/** Records Evidence in the session and nothing else. */
export const evidenceEffects = toolEffects({ recordsEvidence: true });
/** Records Evidence and launches a pinned native helper. */
export const nativeEvidenceEffects = toolEffects({
  recordsEvidence: true,
  launchesProcess: true,
});
/** Records Evidence and may launch pinned helpers or write temporary files (e.g. DMG mount). */
export const artifactInspectionEffects = toolEffects({
  recordsEvidence: true,
  launchesProcess: true,
  writesFilesystem: true,
});
/** Records Evidence and reaches the network through a browser. */
export const browserEvidenceEffects = toolEffects({
  recordsEvidence: true,
  accessesNetwork: true,
});

/** Reads a REA-owned debugger session's retained state without commanding it. */
export const debuggerSessionStatusEffects = toolEffects();
/**
 * Closes a REA-owned debugger session. Close can detach, and so resume, the
 * inferior; a repeated close of the same session ID is refused, not repeated.
 */
export const debuggerSessionCloseEffects = toolEffects({
  mutatesTarget: true,
  mutatesSession: true,
  launchesProcess: true,
  accessesNetwork: true,
  executesForeignCode: true,
  idempotent: false,
});

/**
 * A tool's audited effects: one set, or the effects the tool owns in a session
 * plus the additions possible across every supported provider profile.
 */
export type EffectAudit =
  | ToolEffects
  | { readonly session: ToolEffects; readonly global: Partial<ToolEffects> };

/** Keep provider-neutral effects with the additions possible across profiles. */
export const providerEffects = (
  session: ToolEffects,
  global: Partial<ToolEffects>,
): EffectAudit => ({ session, global });

/** Global possibility across supported provider paths; sessions compose their selected descriptor. */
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

/**
 * Derive MCP annotations without tool-name or tool-family heuristics.
 * `recordsEvidence` is deliberately absent from `readOnlyHint`: MCP defines
 * read-only against the tool's environment, and retaining retrievable
 * Evidence in REA's own session does not change it.
 */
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
  // MCP defines destructive as possibly non-additive changes to the
  // environment. Running foreign code or changing a device cannot be bounded
  // to additive effects, so either one is destructive even without data loss.
  destructiveHint:
    value.mayDiscardData || value.executesForeignCode || value.mutatesDevice,
  idempotentHint: value.idempotent,
  openWorldHint: value.launchesProcess || value.accessesNetwork,
});

/**
 * Tools whose results, successful or failed, carry only REA-authored session
 * state or caller-supplied values, never text originating from an analysis
 * target, a provider, a launcher or a device. Every other tool can return
 * such text (strings, symbols, code, page text, scripts, captures, logs, file
 * listings, provider diagnostics or captured process output), so a newly
 * added tool is marked untrusted until it is audited into this set. A tool
 * stays out when any error path can project external process output, as
 * close_binary (provider cleanup diagnostics), binary_session (provider
 * failure reasons and availability diagnostics) and the adb and apktool
 * client probes (version output and stderr excerpts) can.
 */
const TARGET_CONTENT_FREE_TOOLS: ReadonlySet<string> = new Set([
  "inspect_analysis_settings",
  "update_analysis_settings",
  "export_evidence_bundle",
  "search_guidance",
  "read_guidance_section",
  "guided_workflows",
  "record_unknown",
]);

/**
 * Whether results of the named tool, successful or failed, can carry text that
 * originates from the analysis target. Unknown names are treated as target
 * content so an unaudited path never loses the untrusted marker.
 */
export const toolReturnsTargetContent = (name: string): boolean =>
  !TARGET_CONTENT_FREE_TOOLS.has(name);

/**
 * Resolve the metadata for one public tool from the effect audit its contract
 * declares. `effects` covers every supported provider profile; `sessionEffects`
 * are the effects the tool owns before composing the selected provider.
 */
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

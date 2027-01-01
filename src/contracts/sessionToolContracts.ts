import { requireOutputSchema } from "./toolOutputSchemaPrimitives.js";
import { matchNativeFunctionsInputSchema } from "./native/functionMatchingContracts.js";
import { z } from "zod";

import { artifactFamilyClusteringInputSchema } from "./artifactFamilyClusteringContracts.js";
import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import {
  callPathRequestSchema,
  staticRuntimeCorrelationRequestSchema,
} from "./investigationInputContracts.js";
import { changedBehaviorInputSchema } from "../domain/changedBehavior.js";
import { functionComparisonInputSchema } from "../domain/functionComparisonSchemas.js";
import { processScenarioSchema } from "../domain/process/processScenario.js";
import {
  recordUnknownInputSchema,
  updateUnknownInputSchema,
} from "../domain/residualUnknown.js";
import { reconstructionVerificationInputSchema } from "../domain/reconstructionVerificationSchemas.js";
import { sessionOutputSchemas } from "./toolOutputSchemaGroups.js";
import {
  closeBinaryInputSchema,
  resetInvestigationInputSchema,
  openBundleResourcesInputSchema,
} from "./sessionLifecycleInputs.js";
import { OPEN_BINARY_TOOL_CONTRACT } from "./openBinaryToolContract.js";
import { binarySessionInputSchema } from "./sessionStatusContract.js";
import { processComparisonInputSchema } from "./processComparisonContracts.js";
import { artifactComparisonInputSchema } from "./artifactComparisonContracts.js";
import {
  addressContextInputSchema,
  bundleComparisonMcpInputSchema,
  importEvidenceBundleInputSchema,
  listUnknownsInputSchema,
  navigationContextInputSchema,
  evidenceProcedureFilterGuidance,
  getEvidenceBundleInputSchema,
  verifyUnknownResolutionInputSchema,
} from "./sessionToolSchemas.js";
import { examplesFor } from "./toolContractHelpers.js";
import type { ToolContract } from "./toolContractTypes.js";
import type { EffectAudit } from "./toolEffects.js";
import {
  toolContractMetadata,
  artifactInspectionEffects,
  evidenceEffects,
  providerEffects,
  providerRemoteEffects,
  toolEffects,
} from "./toolEffects.js";

const SESSION_CLI_CONTRACTS: ReadonlySet<string> = new Set([
  "compare_process_captures",
  "compare_artifacts",
  "cluster_artifacts",
  "match_native_functions",
]);

const session = <
  Name extends keyof typeof sessionOutputSchemas,
  Schema extends z.ZodObject,
>(
  name: Name,
  audit: EffectAudit,
  description: string,
  inputSchema: Schema,
) =>
  ({
    name,
    ...toolContractMetadata(name, audit),
    description,
    kind: "session",
    ...(SESSION_CLI_CONTRACTS.has(name) ? { cli: true as const } : {}),
    inputSchema,
    outputSchema: requireOutputSchema(sessionOutputSchemas, name),
    examples: examplesFor(name, inputSchema),
  }) satisfies ToolContract<Name, Schema>;

export const exportEvidenceBundleInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute local filesystem path for the exported evidence bundle; relative paths are rejected.",
  ),
  overwrite: z.boolean().default(false),
});

export { OPEN_BINARY_TOOL_CONTRACT };

export const SESSION_TOOL_CONTRACTS = [
  OPEN_BINARY_TOOL_CONTRACT,
  session(
    "open_bundle_resources",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      accessesNetwork: true,
      mayDiscardData: true,
    }),
    "Switch to read-only local app resources (plist, Interface Builder, asset catalogs, keyed archives). No executable identity or analysis until switching target.",
    openBundleResourcesInputSchema,
  ),
  session(
    "close_binary",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      accessesNetwork: true,
      mayDiscardData: true,
      idempotent: false,
    }),
    "Release engine and owned resources after draining prior work. Later calls queue. Keep Evidence and Unknown history in memory only. Use export_evidence_bundle to save or reset_investigation to clear. On cleanup failure, keep this connection and retry close_binary without snapshot_path once the cause resolves. snapshot_path saves first, requiring target binding (no resource-only sessions), overwrite for existing files and recreation after metadata edits. Save failure keeps the engine open. Ghidra checkpoint close saves metadata. Failure retains the Program for retry. If another session published first, next close drops edits (checkpoint.status discarded).",
    closeBinaryInputSchema,
  ),
  session(
    "reset_investigation",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      accessesNetwork: true,
      mayDiscardData: true,
      idempotent: false,
    }),
    "Clear Evidence, replay/source bindings and Unknown history. Drain work and queue later calls. Keep a healthy engine open. save_path syncs and atomically publishes a bundle first. Without it, records are lost. import_evidence_bundle restores IDs/history. Cancellation or save/cleanup failure retains records and reports any published checkpoint. See binary_session for budget. No autosave or eviction.",
    resetInvestigationInputSchema,
  ),
  session(
    "binary_session",
    toolEffects({ launchesProcess: true }),
    'Check target, capabilities, analysis and server identity without starting analysis. After open_binary analysis_mode=background, analysis_start reports preparing, ready or failed for the session-owned Ghidra startup attempt. See capabilities[].shared_limitations for Ghidra checkpoint/ephemeral mode and omitted_fields for omissions. detail=complete adds diagnostics, candidate capabilities and tool flags. refresh_candidates=true rechecks readiness in place. analysis_provider_candidates_observed shows when readiness was checked. Omit provider_id in open_binary to reuse routing and avoid losing edits. release_verification checks version evidence, never authenticity. With output schemas off, reuse unchanged capabilities and tool_availability via _meta["rea.tools/known-metadata"].',
    binarySessionInputSchema,
  ),
  session(
    "export_evidence_bundle",
    toolEffects({
      writesFilesystem: true,
      mayDiscardData: true,
    }),
    "Atomically export all records as a canonical byte-stable bundle. Existing files need overwrite=true. One unsupported target selection can block older readers. Export first.",
    exportEvidenceBundleInputSchema,
  ),
  session(
    "import_evidence_bundle",
    toolEffects({ mutatesSession: true }),
    "Validate and atomically merge a bundle. For history without a target, snapshot=true validates the full snapshot and merges past Evidence and Unknown revisions. Only registry entries restore tracked questions. Embedded questions stay in Evidence.",
    importEvidenceBundleInputSchema,
  ),
  session(
    "capture_process_scenario",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
      accessesNetwork: true,
      executesForeignCode: true,
      idempotent: false,
    }),
    "Run a PTY command for process Evidence and unknowns. Runs as the user without a sandbox. Can change files and use the network. dry_run validates and returns rea.process-scenario-plan without launching. Names use inherited PATH. Inherit cwd and extend the environment with overrides. Opt in via filesystem_observation_paths. Every resize requires columns × (rows + scrollback) <= 1,000,000 without clamping or override. Keys exclude = and NUL. REA_PROCESS_RUN_ID is reserved. Positive finalization_ms on timeout/idle sends identity-checked SIGTERM, observes for that interval, then sends SIGKILL once. exit.finalization reports attempts and observed exit. Cancellation is immediate.",
    processScenarioSchema,
  ),
  session(
    "compare_process_captures",
    evidenceEffects,
    'Compare compatible captures inline or by {kind:"retained-evidence",evidence_id} across terminal, interaction, lifecycle, process, filesystem, command-shim, HTTP and WebSocket. trace_spec checks partial order or finite traces including timing. Observer timing alone cannot prove change. Timestamps and sorting cannot prove concurrency. Missing, journal-free or partial data cannot prove equivalence.',
    processComparisonInputSchema,
  ),
  session(
    "compare_artifacts",
    artifactInspectionEffects,
    'Compare inventories by occurrence path, content, metadata and graph relations (including FIT and legacy uImage). Root . is the container. Use full Evidence, {kind:"retained-evidence",evidence_id} for inspect_artifact or nested inventories, {kind:"evidence-file",path} with optional evidence_id or {kind:"path",path} for files/directories. Paths must be absolute. Pass summaries whose complete parent is in this session or bundle. Page via inspect_analysis_view kind artifact-comparison, offset and limit. Gaps stay truncated or unknown.',
    artifactComparisonInputSchema,
  ),
  session(
    "cluster_artifacts",
    evidenceEffects,
    'Group at least two labelled inventory or inspection records by exact root bytes and shared content. Use inline or {kind:"retained-evidence",evidence_id}. Pass summaries whose parent is complete. Partial, conflicting or incompatible inventories stay unplaced. Singletons require proven absence elsewhere. Retain Evidence and sources. Bound work via max_members, max_index_nodes and max_working_bytes. offset/limit page families only.',
    artifactFamilyClusteringInputSchema,
  ),
  session(
    "match_native_functions",
    evidenceEffects,
    "Pair retained list_procedures inventories by unique exact symbol then unique identical observed bytes. Same-context name/body/byte/dossier Evidence adds static facts. CFG/call/string fingerprints and duplicates stay unresolved. only_left/right means unpaired within inputs. Default summary retains function-matches pages. complete returns all groups. Intersect byte-sources read_bytes IDs with function evidence_links. Use retained dossier pairs with compare_functions.",
    matchNativeFunctionsInputSchema,
  ),
  session(
    "compare_functions",
    evidenceEffects,
    "Compare two analyze_function records or retained references. Across files, calls and references can match by procedure name even when addresses differ. Check the linked records for addresses and compare bytes separately. Compare identity, exact provider text, calls, references, strings and address-normalized CFG. Identical authenticated Evidence or compatible same-artifact entry coordinates establish correspondence regardless of symbol origin. Separate metadata and text changes. Missing/incompatible facets stay truncated or unknown. include_normalized_views adds address-normalized pseudocode and assembly with masking rules. Conclusions cite both sources.",
    functionComparisonInputSchema,
  ),
  session(
    "compare_bundles",
    toolEffects({ mutatesSession: true }),
    "Compare canonical bundles at absolute local paths by exact membership, one-to-one observation pairs and full Unknown history. Absence means omission only. Returns digests and all changes inline. detail=summary gives status, counts, digests and parent_evidence_id. Page via inspect_analysis_view kind bundle-comparison, offset and limit.",
    bundleComparisonMcpInputSchema,
  ),
  session(
    "find_changed_behavior",
    evidenceEffects,
    "Combine validated process, artifact and function comparisons with authenticated source closure. Use full records or session references, never summaries. Separate runtime facts and static candidates. Gaps stay unresolved. Return every finding inline without inferring cause.",
    changedBehaviorInputSchema,
  ),
  session(
    "build_call_path",
    evidenceEffects,
    "Find shortest direct-callee paths by exact canonical address in full analyze_function Evidence. Reuse a summary's parent by ID. Always include the first path. Record only explicit max_paths (default 64). Further paths must fit the 2 MiB serialized paths field. total_shortest_paths is a lower bound if total_shortest_paths_capped. paths_truncated marks a prefix, paths_limited_by_bytes a byte cutoff. Mixed providers or missing dossiers leave unknowns. Nodes and edges cite Evidence.",
    callPathRequestSchema,
  ),
  session(
    "correlate_static_and_runtime",
    evidenceEffects,
    "Check each explicit hypothesis across static and runtime comparisons. No automatic name/path matching. Cochange cannot establish cause. Unknown or truncated inputs stay unresolved. Return all correlations and full Evidence closure inline.",
    staticRuntimeCorrelationRequestSchema,
  ),
  session(
    "verify_reconstruction",
    evidenceEffects,
    "Check finite typed behavioral, structural and visual claims against a canonical bundle. Pass needs complete comparable authority per claim. Global equivalence stays unproven. Changes fail. Missing, limited or unresolved evidence stays unknown.",
    reconstructionVerificationInputSchema,
  ),
  session(
    "list_unknowns",
    toolEffects(),
    "List current tracked questions by ID. Exact filters cover status, severity and domain. All matches by default. Page with offset/limit. total counts matches. next_offset=null ends paging. Unresolved, contradicted and non-truth states differ. Check Evidence or its view for untracked questions.",
    listUnknownsInputSchema,
  ),
  session(
    "record_unknown",
    toolEffects({ mutatesSession: true, idempotent: false }),
    "Create one deterministic Unknown with immutable mutation Evidence. Identity uses the active target digest or null, independent of supporting Evidence. Verify all references and reject duplicate IDs.",
    recordUnknownInputSchema,
  ),
  session(
    "update_unknown",
    toolEffects({ mutatesSession: true, idempotent: false }),
    "Append a full revision and immutable mutation Evidence. Requires exact expected_revision. Stale writes fail. Preserve scope. Mutation Evidence uses the current target digest or null. Subjects may differ.",
    updateUnknownInputSchema,
  ),
  session(
    "verify_unknown_resolution",
    toolEffects(),
    "Check resolution against bundled Evidence, required authority, confidence, environment and revision integrity. Withdrawn or out-of-scope decisions cannot prove truth.",
    verifyUnknownResolutionInputSchema,
  ),
  session(
    "get_evidence_bundle",
    toolEffects(),
    `Read Evidence and questions without reruns. Only complete is importable. summary lists metadata by Evidence ID. records pages full records and missing direct evidence_links. For a summary parent use detail=records and filters.evidence_id=normalized_result.parent_evidence_id. links lists edges. linked_evidence_id finds direct referrers. Page via offset, limit and page.next_offset. Counts span pages. With compact=true (summary/records/links), merge groups[row.group] into each row (zero-based) and drop group. Filter by source ID, operation, target SHA-256, profile digest or procedure address. ${evidenceProcedureFilterGuidance} Retention cannot prove coverage. For specifics use inspect_analysis_view with evidence_id if enabled.`,
    getEvidenceBundleInputSchema,
  ),
  {
    ...session(
      "get_navigation_context",
      toolEffects({ mutatesSession: true }),
      "Read selected document, current address and procedure across providers. Reads are sequential, so the cursor may move. Outside a procedure, procedure is null.",
      navigationContextInputSchema,
    ),
    availability: "active-target",
  },
  {
    ...session(
      "inspect_address_context",
      providerEffects(
        toolEffects({ mutatesSession: true }),
        providerRemoteEffects,
      ),
      "Read name, procedure, regular and inline comments and bookmarks at one address. Unsupported facets report typed unavailability. Input, Evidence integrity and resource errors retain recovery alongside results. Use xrefs, assembly or pseudocode for more.",
      addressContextInputSchema,
    ),
    availability: "active-target",
  },
] as const satisfies readonly ToolContract[];

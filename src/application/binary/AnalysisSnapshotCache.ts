import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { isImmutableJsonSnapshot } from "../../domain/immutableJson.js";
import type { EvidenceBundle } from "../../domain/evidenceBundle.js";
import {
  EvidenceIntegrityError,
  AnalysisSnapshotMismatchError,
} from "../../domain/evidenceErrors.js";
import { NoBinaryOpenError } from "../../domain/configurationErrors.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  evidenceSubject,
  evidenceSubjectDisplay,
  evidenceSubjectTarget,
  rebindEvidenceSubjectTargetPath,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import {
  sameTargetIdentity,
  unknownTarget,
} from "../../domain/targetIdentity.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  analysisQueryId,
  evidenceMatchesEntry,
  evidenceMatchesWorkflowEntry,
  createAnalysisSnapshotEntry,
  createAnalysisSnapshotWorkflowEntry,
  snapshotBinding,
  snapshotBindingMismatch,
  snapshotMatchesProfile,
  snapshotSubjectMatchesTarget,
  snapshotTarget,
  parseAnalysisSnapshot,
  immutableAnalysisSnapshot,
  type AnalysisSnapshot,
  type AnalysisSnapshotEntry,
  type AnalysisSnapshotWorkflowEntry,
  type AnalysisSnapshotBinding,
  type AnalysisSnapshotTarget,
  type SnapshotBindingMismatch,
} from "../../domain/analysisSnapshot.js";
import type {
  AnalysisExecution,
  AnalysisOperation,
  CapabilityDescriptor,
  ExecutionOptions,
} from "../../ports/AnalysisProvider.js";
import { OFFICIAL_TOOL_CONTRACTS } from "../../contracts/officialToolContracts.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";

import type { EvidenceMetadataReplacement } from "../investigation/EvidenceLedger.js";
import {
  snapshotReplayBinding,
  type SnapshotReplayBinding,
} from "./AnalysisSnapshotReplayBinding.js";
import { createInvestigationEvidenceClosureChecker } from "../investigation/InvestigationEvidence.js";

const RELATIONSHIP_OPERATIONS: ReadonlySet<AnalysisOperation> = new Set([
  "procedure_callers",
  "procedure_callees",
]);

const RESOURCE_SCOPED_OPERATIONS: ReadonlySet<AnalysisOperation> = new Set([
  "decode_interface_builder",
  "inspect_asset_catalog",
  "inspect_keyed_archive",
  "trace_dylib_resolution",
]);

const STATEFUL_OPERATIONS: ReadonlySet<AnalysisOperation> = new Set([
  "health",
  "current_address",
  "current_procedure",
  "current_document",
  "goto_address",
  "list_documents",
]);

const CURSOR_DEFAULT_OPERATIONS: ReadonlySet<AnalysisOperation> = new Set([
  "address_name",
  "comment",
  "inline_comment",
  "next_address",
  "prev_address",
  "xrefs",
]);

const DOCUMENT_SCOPED_OPERATIONS: ReadonlySet<string> = new Set(
  OFFICIAL_TOOL_CONTRACTS.map(({ name }) => name).filter(
    (name) => name !== "current_document" && name !== "list_documents",
  ),
);

const SNAPSHOT_CACHE_ENTRY_CEILING = 10_000;

const withoutDisplayName = ({
  name: _name,
  ...target
}: EvidenceSubjectTarget): EvidenceSubjectTarget => target;

const replayDocumentSelected = (
  operation: AnalysisOperation,
  parameters: Readonly<Record<string, JsonValue>>,
): boolean =>
  !DOCUMENT_SCOPED_OPERATIONS.has(operation) ||
  typeof parameters.document === "string";

const isSoleProgramRead = (
  descriptor: CapabilityDescriptor | undefined,
  context: ExecutionOptions["snapshotContext"],
): boolean => context !== undefined && descriptor?.provider.id === "ghidra";

const DOCUMENTLESS_SOURCE_EVIDENCE_OPERATIONS: ReadonlySet<AnalysisOperation> =
  new Set(["procedure_callers", "procedure_callees"]);

export const isSourceEvidenceRetainable = (
  operation: AnalysisOperation,
  descriptor: CapabilityDescriptor | undefined,
  parameters: Readonly<Record<string, JsonValue>>,
  options: {
    readonly snapshotContext?: ExecutionOptions["snapshotContext"];
    readonly requiresSourceEvidence?: boolean;
  } = {},
): descriptor is CapabilityDescriptor =>
  !STATEFUL_OPERATIONS.has(operation) &&
  !RESOURCE_SCOPED_OPERATIONS.has(operation) &&
  (!DOCUMENT_SCOPED_OPERATIONS.has(operation) ||
    typeof parameters.document === "string" ||
    DOCUMENTLESS_SOURCE_EVIDENCE_OPERATIONS.has(operation) ||
    options.requiresSourceEvidence === true ||
    isSoleProgramRead(descriptor, options.snapshotContext)) &&
  (!CURSOR_DEFAULT_OPERATIONS.has(operation) ||
    typeof parameters.address === "string") &&
  descriptor?.effects.mutatesArtifact === false &&
  (options.requiresSourceEvidence === true ||
    descriptor.cachePolicy === "snapshot" ||
    descriptor.effects.mayWriteFilesystem === false) &&
  descriptor.effects.changesPermissions === false;

export const replaysOnlyFromImportedSnapshot = (
  operation: AnalysisOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  context: ExecutionOptions["snapshotContext"],
): boolean =>
  context === "session-target" &&
  !replayDocumentSelected(operation, parameters);

export const requestsStandaloneDecompile = (
  operation: string,
  parameters: Readonly<Record<string, JsonValue>>,
): boolean =>
  operation === "procedure_pseudo_code" &&
  (parameters.analysis === "independent_fresh" ||
    parameters.analysis === "call_destination");

export const isSnapshotCacheable = (
  operation: AnalysisOperation,
  descriptor: CapabilityDescriptor | undefined,
  parameters: Readonly<Record<string, JsonValue>>,
  context?: ExecutionOptions["snapshotContext"],
): descriptor is CapabilityDescriptor =>
  !requestsStandaloneDecompile(operation, parameters) &&
  isSourceEvidenceRetainable(operation, descriptor, parameters, {
    snapshotContext: context,
  }) &&
  (replayDocumentSelected(operation, parameters) ||
    isSoleProgramRead(descriptor, context)) &&
  descriptor.cachePolicy !== "live";

export const oneShotSnapshotReplayRefusal = ({
  operation,
  descriptor,
  parameters,
  execution,
  profiled,
}: {
  readonly operation: AnalysisOperation;
  readonly descriptor: CapabilityDescriptor;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly execution: Pick<AnalysisExecution, "cachePolicy">;
  readonly profiled: boolean;
}): string | undefined => {
  const context = "one-shot-target" as const;
  if (
    profiled &&
    isSnapshotCacheable(operation, descriptor, parameters, context) &&
    execution.cachePolicy !== "live"
  )
    return undefined;
  const reason =
    descriptor.cachePolicy === "live" || execution.cachePolicy === "live"
      ? `${descriptor.provider.id} declares this result live, so it must be observed again`
      : requestsStandaloneDecompile(operation, parameters)
        ? "a standalone decompile always runs"
        : `${descriptor.provider.id} does not bind this read to the snapshot's target and profile`;
  return snapshotNotSavedLimitation(reason);
};

export const snapshotNotSavedLimitation = (reason: string): string =>
  `Not saved for snapshot replay: ${reason}. The snapshot records this Evidence, and repeating the call runs the provider again.`;

const executionReplayRefusal = (
  execution: AnalysisExecution,
): string | undefined =>
  execution.referencesTruncated === true ||
  execution.referenceClassifications !== undefined ||
  execution.referenceCoverageGaps !== undefined
    ? "the snapshot format cannot keep this result's reference truncation or classifications"
    : undefined;

const SNAPSHOT_REPLAY_LIMITATION =
  "Loaded from a local REA analysis snapshot; this call did not re-run the provider.";

export const requiresNativeSourceAdmissionBeforeReplay = (
  providerId: string | undefined,
): boolean => HOST_PLATFORM.platform === "win32" && providerId === "ghidra";

interface SnapshotRecordingInput {
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment;
  readonly operation: AnalysisOperation;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly execution: AnalysisExecution;
}

export class AnalysisSnapshotCache {
  readonly #entries = new Map<string, AnalysisSnapshotEntry>();
  readonly #replayBindings = new Map<
    string,
    SnapshotReplayBinding | { readonly pendingEvidenceId: string } | null
  >();
  readonly #workflowEntries = new Map<string, AnalysisSnapshotWorkflowEntry>();
  #target: AnalysisSnapshotTarget | undefined;
  #binding: AnalysisSnapshotBinding | undefined;
  #imported = false;

  get holdsImportedSnapshot(): boolean {
    return this.#imported;
  }

  matches(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | undefined,
  ): boolean {
    return this.mismatch(target, profile) === undefined;
  }

  mismatch(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | undefined,
  ): SnapshotBindingMismatch | undefined {
    if (this.#target === undefined && this.#binding === undefined)
      return undefined;
    if (this.#target === undefined || this.#binding === undefined)
      return { staged_binding: "incomplete" };
    return snapshotBindingMismatch(
      { target: this.#target, binding: this.#binding },
      target,
      profile,
    );
  }

  select(target: BinaryTarget, profile: AnalysisProfileCommitment): void {
    if (!this.matches(target, profile)) this.#clearEntries();
    this.#target = snapshotTarget(target);
    this.#binding = snapshotBinding(profile);
  }

  stage(snapshot: AnalysisSnapshot): number {
    snapshot = immutableAnalysisSnapshot(snapshot);
    if (
      (this.#target !== undefined &&
        !sameTargetIdentity(this.#target.identity, snapshot.target.identity)) ||
      (this.#binding !== undefined &&
        !snapshotMatchesProfile(
          this.#binding,
          snapshot.binding.analysis_profile,
        ))
    )
      this.#clearEntries();
    this.#target = structuredClone(snapshot.target);
    this.#binding = structuredClone(snapshot.binding);
    let imported = 0;
    const stagedQueryIds = new Set<string>();
    for (const entry of snapshot.entries) {
      const admission = this.#admission(entry.query_id);
      if (admission === "full") continue;
      if (admission === "new") imported += 1;
      this.#storeProvider(entry);
      stagedQueryIds.add(entry.query_id);
    }
    const evidenceByQuery = new Map<string, Evidence>();
    const records = new Map(
      snapshot.evidence_bundle.records.map((record) => [
        record.evidence_id,
        record,
      ]),
    );
    const lookup = (id: string) => records.get(id);
    const checkClosure = createInvestigationEvidenceClosureChecker({
      evidenceForAnalysis: lookup,
    });
    const ambiguous = new Set<string>();
    for (const evidence of snapshot.evidence_bundle.records) {
      const queryId = analysisQueryId(
        snapshot.target,
        snapshot.binding,
        evidence.operation,
        evidence.parameters,
      );
      if (!stagedQueryIds.has(queryId)) continue;
      const entry = this.#entries.get(queryId);
      if (
        entry === undefined ||
        !evidenceMatchesEntry(evidence, entry, snapshot)
      )
        continue;
      const previous = evidenceByQuery.get(queryId);
      if (
        previous !== undefined &&
        previous.evidence_id !== evidence.evidence_id
      )
        ambiguous.add(queryId);
      else evidenceByQuery.set(queryId, evidence);
    }
    for (const [queryId, evidence] of evidenceByQuery) {
      if (ambiguous.has(queryId)) {
        this.#replayBindings.set(queryId, null);
        continue;
      }
      this.#replayBindings.set(
        queryId,
        snapshotReplayBinding(evidence, lookup, checkClosure) ?? {
          pendingEvidenceId: evidence.evidence_id,
        },
      );
    }
    for (const entry of snapshot.workflow_entries) {
      const admission = this.#admission(entry.query_id);
      if (admission === "full") continue;
      if (admission === "new") imported += 1;
      this.#storeWorkflow(entry);
    }
    return imported;
  }

  refreshEvidenceMetadata(
    replacements: readonly EvidenceMetadataReplacement[],
  ): void {
    if (
      replacements.length === 0 ||
      this.#target === undefined ||
      this.#binding === undefined
    )
      return;
    const currentRecords = new Map(
      replacements.map(({ current }) => [current.evidence_id, current]),
    );
    for (const [queryId, binding] of this.#replayBindings) {
      if (
        binding === null ||
        "pendingEvidenceId" in binding ||
        binding.sourceEvidence === undefined
      )
        continue;
      const sources = binding.sourceEvidence;
      if (!sources.some((source) => currentRecords.has(source.evidence_id)))
        continue;
      this.#replayBindings.set(queryId, {
        evidenceId: binding.evidenceId,
        sourceEvidence: Object.freeze(
          sources.map(
            (source) => currentRecords.get(source.evidence_id) ?? source,
          ),
        ),
      });
    }
    const header = { target: this.#target, binding: this.#binding };
    for (const { previous, current } of replacements) {
      const display = evidenceSubjectDisplay(current);
      if (
        display === undefined ||
        evidenceSubjectDisplay(previous)?.local_path === display.local_path
      )
        continue;
      const queryId = analysisQueryId(
        header.target,
        header.binding,
        previous.operation,
        previous.parameters,
      );
      const entry = this.#entries.get(queryId);
      const entryIdentity = entry?.execution.subject.identity;
      if (
        entry !== undefined &&
        entryIdentity?.kind === "file" &&
        evidenceMatchesEntry(previous, entry, header)
      )
        this.#entries.set(queryId, {
          ...entry,
          execution: {
            ...entry.execution,
            subject: { identity: entryIdentity, ...display },
          },
        });
      const workflow = this.#workflowEntries.get(queryId);
      const workflowIdentity = workflow?.execution.subject.identity;
      if (
        workflow !== undefined &&
        workflowIdentity?.kind === "file" &&
        evidenceMatchesWorkflowEntry(previous, workflow, header)
      )
        this.#workflowEntries.set(queryId, {
          ...workflow,
          execution: {
            ...workflow.execution,
            subject: { identity: workflowIdentity, ...display },
          },
        });
    }
  }

  export(
    target: BinaryTarget | undefined,
    profile: AnalysisProfileCommitment | undefined,
    evidenceBundle: EvidenceBundle,
    ownership?: "immutable",
  ): Result<AnalysisSnapshot, AnalysisError> {
    if (target === undefined || profile === undefined)
      return err(new NoBinaryOpenError());
    try {
      const persistedTarget = snapshotTarget(target);
      const namesTarget = (subject: Evidence["subject"]): boolean =>
        snapshotSubjectMatchesTarget(subject, persistedTarget);
      const binding = snapshotBinding(profile);
      const entries = [...this.#entries.values()]
        .filter((entry) => namesTarget(entry.execution.subject))
        .sort((left, right) =>
          compareUnicodeCodePoints(left.query_id, right.query_id),
        );
      const workflows = [...this.#workflowEntries.values()]
        .filter((entry) => namesTarget(entry.execution.subject))
        .sort((left, right) =>
          compareUnicodeCodePoints(left.query_id, right.query_id),
        );
      const authenticate =
        ownership === "immutable"
          ? immutableAnalysisSnapshot
          : parseAnalysisSnapshot;
      return ok(
        authenticate({
          target: persistedTarget,
          binding,
          entries,
          workflow_entries: workflows,
          evidence_bundle: evidenceBundle,
        }),
      );
    } catch (cause: unknown) {
      return err(
        new EvidenceIntegrityError("Analysis snapshot validation failed", {
          cause,
        }),
      );
    }
  }

  import(
    snapshot: AnalysisSnapshot,
    active:
      | {
          readonly target: BinaryTarget;
          readonly profile: AnalysisProfileCommitment;
        }
      | undefined,
    mergeEvidence: (bundle: EvidenceBundle) => Result<number, AnalysisError>,
  ): Result<number, AnalysisError> {
    let validated: AnalysisSnapshot;
    try {
      validated = immutableAnalysisSnapshot(snapshot);
    } catch (cause: unknown) {
      return err(
        new EvidenceIntegrityError("Analysis snapshot validation failed", {
          cause,
        }),
      );
    }
    if (active !== undefined) {
      const mismatch = snapshotBindingMismatch(
        validated,
        active.target,
        active.profile,
      );
      if (mismatch !== undefined)
        return err(
          new AnalysisSnapshotMismatchError(
            "Analysis snapshot target, provider, or analysis profile does not match the active binary",
            mismatch,
          ),
        );
    }
    const importedEvidence = mergeEvidence(validated.evidence_bundle);
    if (!importedEvidence.ok) return importedEvidence;
    const staged = this.stage(validated);
    this.#imported = true;
    return ok(staged);
  }

  entries(): AnalysisSnapshotEntry[] {
    return [...this.#entries.values()]
      .sort((left, right) =>
        compareUnicodeCodePoints(left.query_id, right.query_id),
      )
      .map((entry) => structuredClone(entry));
  }

  workflowEntries(): AnalysisSnapshotWorkflowEntry[] {
    return [...this.#workflowEntries.values()]
      .sort((left, right) =>
        compareUnicodeCodePoints(left.query_id, right.query_id),
      )
      .map((entry) => structuredClone(entry));
  }

  recordWorkflow(input: {
    readonly target: BinaryTarget;
    readonly profile: AnalysisProfileCommitment;
    readonly operation: string;
    readonly parameters: Readonly<Record<string, JsonValue>>;
    readonly execution: {
      readonly result: JsonValue;
      readonly rawResult: JsonValue | null;
      readonly provider: AnalysisExecution["provider"];
      readonly analysisProfile: AnalysisProfileCommitment;
      readonly limitations: readonly string[];
      readonly relationshipCoverage?: AnalysisExecution["relationshipCoverage"];
      readonly locations: AnalysisExecution["locations"];
      readonly subject: Evidence["subject"];
    };
  }): void {
    this.select(input.target, input.profile);
    const resolvedTarget = this.#target ?? snapshotTarget(input.target);
    const resolvedBinding = this.#binding ?? snapshotBinding(input.profile);
    const queryId = analysisQueryId(
      resolvedTarget,
      resolvedBinding,
      input.operation,
      input.parameters,
    );
    if (this.#admission(queryId) === "full") return;
    const entry = createAnalysisSnapshotWorkflowEntry({
      target: resolvedTarget,
      binding: resolvedBinding,
      operation: input.operation,
      parameters: input.parameters,
      execution: input.execution,
    });
    this.#storeWorkflow(entry);
  }

  lookup(
    target: BinaryTarget,
    profile: AnalysisProfileCommitment,
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    lookup?: (id: string) => Evidence | undefined,
  ): AnalysisExecution | undefined {
    const queryId = analysisQueryId(
      snapshotTarget(target),
      snapshotBinding(profile),
      operation,
      parameters,
    );
    const cached = this.#entries.get(queryId);
    if (cached === undefined) return undefined;
    let binding = this.#replayBindings.get(queryId);
    if (binding === null) return undefined;
    if (binding !== undefined && "pendingEvidenceId" in binding) {
      const parent = lookup?.(binding.pendingEvidenceId);
      if (parent === undefined || lookup === undefined) return undefined;
      const restored = snapshotReplayBinding(parent, lookup);
      if (restored === null) return undefined;
      this.#replayBindings.set(queryId, restored);
      binding = restored;
    }
    const cachedTarget = evidenceSubjectTarget(cached.execution.subject);
    const subject =
      cachedTarget === undefined
        ? null
        : rebindEvidenceSubjectTargetPath(
            withoutDisplayName(cachedTarget),
            target,
          );
    const resultPayload = isImmutableJsonSnapshot(cached.execution.result)
      ? cached.execution.result
      : structuredClone(cached.execution.result);
    const rawPayload = isImmutableJsonSnapshot(cached.execution.raw_result)
      ? cached.execution.raw_result
      : structuredClone(cached.execution.raw_result);
    const execution: AnalysisExecution = {
      ...(binding === undefined ? {} : { evidenceId: binding.evidenceId }),
      result: resultPayload,
      rawResult: rawPayload,
      provider: structuredClone(cached.execution.provider),
      analysisProfile: structuredClone(profile),
      limitations: [
        ...cached.execution.limitations,
        SNAPSHOT_REPLAY_LIMITATION,
      ],
      ...(cached.execution.relationship_coverage === null &&
      RELATIONSHIP_OPERATIONS.has(operation)
        ? {
            relationshipCoverage: {
              status: "unknown" as const,
              reason: "Snapshot entry does not report relationship coverage.",
              limited_directions:
                operation === "procedure_callers"
                  ? (["callers"] as ["callers"])
                  : operation === "procedure_callees"
                    ? (["callees"] as ["callees"])
                    : (["callers", "callees"] as ["callers", "callees"]),
            },
          }
        : cached.execution.relationship_coverage === null
          ? {}
          : {
              relationshipCoverage: structuredClone(
                cached.execution.relationship_coverage,
              ),
            }),
      locations: structuredClone(cached.execution.locations),
      subject: subject === null ? null : structuredClone(subject),
    };
    return binding?.sourceEvidence === undefined
      ? execution
      : { ...execution, sourceEvidence: binding.sourceEvidence };
  }

  record(
    input: SnapshotRecordingInput & { readonly evidence?: Evidence },
    lookup?: (id: string) => Evidence | undefined,
  ): void {
    const { target, profile, operation, parameters, execution } = input;
    this.select(target, profile);
    if (executionReplayRefusal(execution) !== undefined) return;
    let sourceBinding: SnapshotReplayBinding | undefined;
    if ((execution.sourceEvidence?.length ?? 0) > 0) {
      if (execution.evidenceId === undefined || lookup === undefined) return;
      const parent = lookup(execution.evidenceId);
      if (parent === undefined) return;
      const closed = snapshotReplayBinding(parent, lookup);
      if (closed === null) return;
      sourceBinding = closed;
    }
    const resolvedTarget = this.#target ?? snapshotTarget(target);
    const resolvedBinding = this.#binding ?? snapshotBinding(profile);
    const queryId = analysisQueryId(
      resolvedTarget,
      resolvedBinding,
      operation,
      parameters,
    );
    if (this.#admission(queryId) === "full") return;
    const entry = createAnalysisSnapshotEntry({
      target: resolvedTarget,
      binding: resolvedBinding,
      operation,
      parameters,
      execution: {
        ...execution,
        subject: evidenceSubject(
          execution.subject === undefined
            ? target
            : (execution.subject ?? unknownTarget("not-observed")),
        ),
      },
    });
    this.#storeProvider(entry);
    if (execution.evidenceId !== undefined)
      this.#replayBindings.set(
        entry.query_id,
        sourceBinding ?? {
          evidenceId: execution.evidenceId,
          ...(input.evidence === undefined
            ? {}
            : { sourceEvidence: Object.freeze([input.evidence]) }),
        },
      );
  }

  recordingRefusal(input: SnapshotRecordingInput): string | undefined {
    const refused = executionReplayRefusal(input.execution);
    if (refused !== undefined) return refused;
    if (this.#hasCapacity() || !this.matches(input.target, input.profile))
      return undefined;
    const queryId = analysisQueryId(
      this.#target ?? snapshotTarget(input.target),
      this.#binding ?? snapshotBinding(input.profile),
      input.operation,
      input.parameters,
    );
    return this.#admission(queryId) !== "full"
      ? undefined
      : `the snapshot already holds its ${String(SNAPSHOT_CACHE_ENTRY_CEILING)}-entry maximum`;
  }

  clear(): void {
    this.#clearEntries();
    this.#target = undefined;
    this.#binding = undefined;
  }

  #clearEntries(): void {
    this.#entries.clear();
    this.#replayBindings.clear();
    this.#workflowEntries.clear();
    this.#imported = false;
  }

  #admission(queryId: string): "new" | "replacement" | "full" {
    if (this.#entries.has(queryId) || this.#workflowEntries.has(queryId))
      return "replacement";
    return this.#hasCapacity() ? "new" : "full";
  }

  #storeProvider(entry: AnalysisSnapshotEntry): void {
    this.#workflowEntries.delete(entry.query_id);
    this.#replayBindings.delete(entry.query_id);
    this.#entries.set(entry.query_id, entry);
  }

  #storeWorkflow(entry: AnalysisSnapshotWorkflowEntry): void {
    this.#entries.delete(entry.query_id);
    this.#replayBindings.delete(entry.query_id);
    this.#workflowEntries.set(entry.query_id, entry);
  }

  #hasCapacity(): boolean {
    return (
      this.#entries.size + this.#workflowEntries.size <
      SNAPSHOT_CACHE_ENTRY_CEILING
    );
  }
}

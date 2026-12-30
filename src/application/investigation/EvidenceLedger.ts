import { appendToMapList } from "../../domain/appendToMapList.js";
import {
  compareUtf16Strings,
  sortRowsSteps,
} from "../../domain/canonicalOrdering.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import type {
  EvidenceInspectionRecords,
  EvidenceMembershipSnapshot,
  EvidenceOperationInspection,
} from "../../domain/evidenceRecordSummary.js";
import { InvalidResidualUnknownGraphError } from "../../domain/residualUnknownGraphError.js";
import { z } from "zod";
import { Budget } from "../../domain/budget.js";
import { invariantViolation } from "../../domain/internalInvariant.js";

import {
  createEvidenceBundle,
  createImmutableEvidenceBundle,
  createImmutableEvidenceBundleSteps,
  isImmutableEvidenceBundle,
  safeParseImmutableEvidenceBundle,
  singleEvidenceRecordIssue,
  validateResidualUnknownAddition,
  type EvidenceBundle,
} from "../../domain/evidenceBundle.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  cancelledBy,
  isAborted,
  type AnalysisCancelledError,
} from "../../domain/analysisErrorCore.js";
import { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import { UnknownRegistryError } from "../../domain/unknownRegistryError.js";
import {
  isImmutableEvidence,
  adoptEvidenceDisplayMetadata,
  evidenceDisplayMetadataAgree,
  evidenceFileTarget,
  indexEvidenceById,
  type Evidence,
} from "../../domain/evidence.js";
import {
  freezeJsonSnapshot,
  freezeOwnedJsonSnapshotSteps,
} from "../../domain/immutableJson.js";
import { safeParseImmutableEvidence } from "../../domain/evidenceValidation.js";
import {
  createResidualUnknown,
  updateResidualUnknown,
  type RecordUnknownInput,
  type ResidualUnknown,
  type UpdateUnknownInput,
} from "../../domain/residualUnknown.js";
import { err, ok, type Result } from "../../domain/result.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import type {
  InvestigationStatistics,
  UnknownPage,
  UnknownQuery,
  UnknownRegistryPort,
} from "./InvestigationRecordPort.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  admitInvestigationAuthentication,
  investigationRetentionRefusal,
  investigationMaximumRepresentationBytes,
  investigationValueBytes,
  type InvestigationRetentionPolicy,
} from "./InvestigationRetention.js";

type RecordResult = Result<"added" | "duplicate", AnalysisError>;

export interface EvidenceMetadataReplacement {
  readonly kind: "metadata";
  readonly previous: Evidence;
  readonly current: Evidence;
}

export interface EvidenceImportDelta {
  readonly recordsAdded: number;
  readonly unknownsAdded: number;
  readonly changed: boolean;
  readonly replacements: readonly EvidenceMetadataReplacement[];
}

export interface EvidenceRecordDelta {
  readonly disposition: "added" | "duplicate";
  readonly replacements: readonly EvidenceMetadataReplacement[];
}

type ImportResult = Result<EvidenceImportDelta, AnalysisError>;
interface RetentionChanges {
  readonly deltaBytes: number;
  readonly recordBytes: ReadonlyMap<string, number>;
}

interface EvidenceOperationIndex {
  readonly groups: Map<string, readonly Evidence[]>;
  readonly ids: ReadonlySet<string>;
}

interface UnknownHeadPages {
  sorted?: readonly ResidualUnknown[];
  filtered?: {
    readonly status: UnknownQuery["status"];
    readonly severity: UnknownQuery["severity"];
    readonly domain: UnknownQuery["domain"];
    readonly rows: readonly ResidualUnknown[];
  };
}

const compareUnknownIds = (
  left: ResidualUnknown,
  right: ResidualUnknown,
): number => compareUnicodeCodePoints(left.unknown_id, right.unknown_id);

const UNKNOWN_READ_BATCH_ROWS = 512;
const IMPORT_BATCH_ROWS = 128;

function* sortUnknownHeads(
  rows: ResidualUnknown[],
  cooperative: boolean,
): Generator<void, ResidualUnknown[]> {
  if (!cooperative || rows.length <= UNKNOWN_READ_BATCH_ROWS)
    return rows.sort(compareUnknownIds);

  const length = rows.length;
  for (let start = 0; start < length; start += UNKNOWN_READ_BATCH_ROWS) {
    const run = rows
      .slice(start, start + UNKNOWN_READ_BATCH_ROWS)
      .sort(compareUnknownIds);
    for (const [index, head] of run.entries()) rows[start + index] = head;
    yield;
  }

  let ordered = rows;
  let merged = new Array<ResidualUnknown>(length);
  for (let width = UNKNOWN_READ_BATCH_ROWS; width < length; width *= 2) {
    for (let start = 0; start < length; start += width * 2) {
      const middle = Math.min(start + width, length);
      const end = Math.min(middle + width, length);
      let left = start;
      let right = middle;
      for (let index = start; index < end; index += 1) {
        merged[index] =
          right === end ||
          (left < middle &&
            compareUnknownIds(ordered[left]!, ordered[right]!) <= 0)
            ? ordered[left++]!
            : ordered[right++]!;
        if ((index + 1) % UNKNOWN_READ_BATCH_ROWS === 0) yield;
      }
    }
    [ordered, merged] = [merged, ordered];
  }
  return ordered;
}

const finishLedgerSteps = <Value>(steps: Generator<void, Value>): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

const finishUnknownRequestSteps = async <Value>(
  steps: Generator<void, Value>,
  signal: AbortSignal,
): Promise<Value | undefined> => {
  try {
    while (!isAborted(signal)) {
      const step = steps.next();
      if (step.done) return step.value;
      await dispatchQueuedInterrupts();
    }
    return undefined;
  } finally {
    steps.return(undefined as never);
  }
};

export class EvidenceLedger {
  #records = new Map<string, Evidence>();
  #unknownRevisions = new Map<string, ResidualUnknown>();
  #unknownHeads = new Map<string, ResidualUnknown>();
  #unknownHeadPages: UnknownHeadPages | undefined;
  #recordBytes = new Map<string, number>();
  #cachedImmutableBundle: EvidenceBundle | undefined;
  #bundleRevision = 0;
  #cachedInspectionRecords: EvidenceInspectionRecords | undefined;
  #recordsByOperation: EvidenceOperationIndex | undefined;
  readonly #retained: Budget;
  constructor(
    private readonly retentionPolicy: InvestigationRetentionPolicy = {},
  ) {
    this.#retained = new Budget(
      investigationMaximumRepresentationBytes(retentionPolicy),
    );
  }

  statistics(): InvestigationStatistics {
    return {
      evidenceRecords: this.#records.size,
      unknownRevisions: this.#unknownRevisions.size,
      unknownHeads: this.#unknownHeads.size,
      retainedRepresentationBytes: this.#retained.used,
      maximumRepresentationBytes: this.#retained.maximum,
    };
  }

  record(input: Evidence): RecordResult {
    const authenticated = this.#readEvidence(
      input,
      "Evidence record validation failed",
    );
    if (!authenticated.ok) return authenticated;
    const evidence = authenticated.value;
    const existing = this.#records.get(evidence.evidence_id);
    if (existing !== undefined) {
      return ok("duplicate");
    }
    const admitted = this.#admitChanges(
      "record_evidence",
      new Map([[evidence.evidence_id, evidence]]),
    );
    if (!admitted.ok)
      return err(this.#exposeRefusedEvidence(admitted.error, evidence));
    this.#records.set(evidence.evidence_id, evidence);
    this.#commitAccounting(admitted.value);
    return ok("added");
  }

  recordWithMetadata(
    input: Evidence,
  ): Result<EvidenceRecordDelta, AnalysisError> {
    const authenticated = this.#readEvidence(
      input,
      "Evidence record validation failed",
    );
    if (!authenticated.ok) return authenticated;
    const incoming = authenticated.value;
    const previous = this.#records.get(incoming.evidence_id);
    if (previous === undefined) {
      const recorded = this.record(incoming);
      return recorded.ok
        ? ok({ disposition: recorded.value, replacements: [] })
        : recorded;
    }
    if (incoming.provider_selection === undefined)
      return ok({ disposition: "duplicate", replacements: [] });
    const current = adoptEvidenceDisplayMetadata(previous, incoming);
    if (current === previous)
      return ok({ disposition: "duplicate", replacements: [] });
    const admitted = this.#admitChanges(
      "record_evidence",
      new Map([[current.evidence_id, current]]),
    );
    if (!admitted.ok)
      return err(this.#exposeRefusedEvidence(admitted.error, previous));
    this.#records.set(current.evidence_id, current);
    this.#commitAccounting(admitted.value);
    return ok({
      disposition: "duplicate",
      replacements: [{ kind: "metadata", previous, current }],
    });
  }

  import(input: unknown): ImportResult {
    return finishLedgerSteps(this.#importSteps(input, false, "commit"));
  }

  checkImport(input: EvidenceBundle): Result<null, AnalysisError> {
    const checked = finishLedgerSteps(this.#importSteps(input, false, "check"));
    return checked.ok ? ok(null) : checked;
  }

  *importSteps(input: unknown): Generator<void, ImportResult> {
    for (;;) {
      const revision = this.#bundleRevision;
      const attempt = this.#importSteps(input, true, "commit");
      try {
        while (revision === this.#bundleRevision) {
          const step = attempt.next();
          if (step.done) return step.value;
          yield;
        }
      } finally {
        attempt.return(undefined as never);
      }
    }
  }

  *#importSteps(
    input: unknown,
    cooperative: boolean,
    mode: "check" | "commit",
  ): Generator<void, ImportResult> {
    if (!isImmutableEvidenceBundle(input)) {
      const headroom = admitInvestigationAuthentication(
        input,
        "import_evidence_bundle",
        this.retentionPolicy,
      );
      if (!headroom.ok) return headroom;
    }
    const parsed = safeParseImmutableEvidenceBundle(input);
    if (!parsed.ok) {
      const { kind, message, cause } = parsed.error;
      if (kind === "single-record")
        return err(
          new AnalysisInputError(
            "import_evidence_bundle",
            { cause, userMessage: message },
            [singleEvidenceRecordIssue([], message)],
          ),
        );
      return err(
        new EvidenceIntegrityError("Evidence bundle validation failed", {
          cause,
          userMessage: message,
        }),
      );
    }
    const bundle = parsed.value;
    let examined = 0;
    const checkpoint = cooperative
      ? () => ++examined % IMPORT_BATCH_ROWS === 0
      : undefined;
    const recordChanges = new Map<string, Evidence>();
    let recordsAdded = 0;
    const replacements: EvidenceMetadataReplacement[] = [];
    for (const evidence of bundle.records) {
      if (checkpoint?.()) yield;
      const existing = this.#records.get(evidence.evidence_id);
      if (existing === undefined) {
        recordChanges.set(evidence.evidence_id, evidence);
        recordsAdded += 1;
        continue;
      }
      if (existing === evidence) continue;
      if (!evidenceDisplayMetadataAgree(existing, evidence)) {
        recordChanges.set(evidence.evidence_id, evidence);
        replacements.push({
          kind: "metadata",
          previous: existing,
          current: evidence,
        });
      }
    }
    if (bundle.unknowns.length === 0) {
      if (recordChanges.size > 0) {
        const admitted = yield* this.#admitChangesSteps(
          "import_evidence_bundle",
          recordChanges,
          [],
          checkpoint,
        );
        if (!admitted.ok) return admitted;
        if (cooperative) yield;
        if (mode === "commit") {
          for (const evidence of recordChanges.values())
            this.#records.set(evidence.evidence_id, evidence);
          this.#commitAccounting(admitted.value);
        }
      }
      return ok({
        recordsAdded,
        unknownsAdded: 0,
        changed: recordChanges.size > 0,
        replacements,
      });
    }
    const unknownChanges = new Map<string, ResidualUnknown>();
    let unknownsAdded = 0;
    for (const unknown of bundle.unknowns) {
      if (checkpoint?.()) yield;
      const key = unknownRevisionKey(unknown);
      const existing = this.#unknownRevisions.get(key);
      if (
        existing !== undefined &&
        existing.revision_digest !== unknown.revision_digest
      )
        return err(
          new EvidenceIntegrityError("Conflicting unknown revision", {
            userMessage:
              "The incoming residual-unknown history conflicts with a revision retained in this session. Inspect each history in a separate session; importing the unchanged bundle into this session cannot reconcile them.",
            diagnostics: {
              unknown_id: unknown.unknown_id,
              revision: unknown.revision,
            },
          }),
        );
      if (existing === undefined) {
        unknownChanges.set(key, unknown);
        unknownsAdded += 1;
      }
    }
    if (recordChanges.size === 0 && unknownChanges.size === 0)
      return ok({
        recordsAdded: 0,
        unknownsAdded: 0,
        changed: false,
        replacements: [],
      });
    const admitted = yield* this.#admitChangesSteps(
      "import_evidence_bundle",
      recordChanges,
      [...unknownChanges.values()],
      checkpoint,
    );
    if (!admitted.ok) return admitted;
    const checked =
      this.#records.size === 0 && this.#unknownRevisions.size === 0
        ? ok(bundle)
        : yield* this.#validateImportCandidateSteps(
            recordChanges,
            unknownChanges,
            cooperative,
          );
    if (!checked.ok) {
      if (!(checked.error instanceof UnknownRegistryError)) return checked;
      return err(
        new EvidenceIntegrityError("Evidence bundle unknown registry failed", {
          cause: checked.error,
        }),
      );
    }
    if (cooperative) yield;
    if (mode === "commit") {
      this.#commit(checked.value);
      this.#commitAccounting(admitted.value, checked.value);
    }
    return ok({
      recordsAdded,
      unknownsAdded,
      changed: recordChanges.size > 0 || unknownsAdded > 0,
      replacements,
    });
  }

  export(): EvidenceBundle {
    return structuredClone(
      createEvidenceBundle(
        [...this.#records.values()],
        [...this.#unknownRevisions.values()],
      ),
    );
  }

  immutableBundle(): EvidenceBundle {
    this.#cachedImmutableBundle ??= createImmutableEvidenceBundle(
      [...this.#records.values()],
      [...this.#unknownRevisions.values()],
    );
    return this.#cachedImmutableBundle;
  }

  async snapshotBundle(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<EvidenceBundle, AnalysisCancelledError>> {
    if (signal === undefined) return ok(this.immutableBundle());
    if (signal.aborted) return err(cancelledBy(operation, signal));
    if (this.#cachedImmutableBundle !== undefined)
      return ok(this.#cachedImmutableBundle);

    const revision = this.#bundleRevision;
    const steps = createImmutableEvidenceBundleSteps(
      [...this.#records.values()],
      [...this.#unknownRevisions.values()],
    );
    try {
      while (!signal.aborted) {
        const step = steps.next();
        if (step.done) {
          if (signal.aborted) break;
          if (revision !== this.#bundleRevision) return ok(step.value);
          this.#cachedImmutableBundle ??= step.value;
          return ok(this.#cachedImmutableBundle);
        }
        await dispatchQueuedInterrupts();
      }
      return err(cancelledBy(operation, signal));
    } finally {
      steps.return(undefined as never);
    }
  }

  recordsForAnalysis(): readonly Evidence[] {
    return [...this.#records.values()];
  }

  evidenceInspectionRecords(operation?: string): EvidenceInspectionRecords {
    const step =
      operation === undefined
        ? this.evidenceInspectionRecordsSteps().next()
        : this.evidenceOperationInspectionSteps(operation).next();
    if (!step.done)
      throw invariantViolation("Synchronous Evidence inspection yielded");
    if (operation === undefined) return step.value;
    const { records, unknownRevisions } = step.value;
    return Object.freeze({ records, unknownRevisions });
  }

  *evidenceInspectionRecordsSteps(
    checkpoint?: () => boolean,
  ): Generator<void, EvidenceInspectionRecords> {
    if (this.#cachedInspectionRecords !== undefined)
      return this.#cachedInspectionRecords;
    const revision = this.#bundleRevision;
    const unknownRevisions = this.#unknownRevisions.size;
    const records = yield* sortRowsSteps(
      [...this.#records.values()],
      (left, right) => compareUtf16Strings(left.evidence_id, right.evidence_id),
      checkpoint,
    );
    const snapshot = Object.freeze({
      records: Object.freeze(records),
      unknownRevisions,
    });
    return revision === this.#bundleRevision
      ? (this.#cachedInspectionRecords ??= snapshot)
      : snapshot;
  }

  ownsEvidenceMembership(records: readonly Evidence[]): boolean {
    return this.#cachedInspectionRecords?.records === records;
  }

  *evidenceOperationInspectionSteps(
    operation: string,
    checkpoint?: () => boolean,
  ): Generator<void, EvidenceOperationInspection> {
    const revision = this.#bundleRevision;
    const unknownRevisions = this.#unknownRevisions.size;
    const index =
      this.#recordsByOperation ??
      (yield* indexEvidenceOperations(
        checkpoint === undefined
          ? this.#records.values()
          : this.recordsForAnalysis(),
        checkpoint,
      ));
    const selected = index.groups.get(operation);
    const records =
      selected !== undefined && Object.isFrozen(selected)
        ? selected
        : Object.freeze(
            yield* sortRowsSteps(
              [...(selected ?? [])],
              (left, right) =>
                compareUtf16Strings(left.evidence_id, right.evidence_id),
              checkpoint,
            ),
          );
    if (revision === this.#bundleRevision) {
      const current = (this.#recordsByOperation ??= index);
      const cached = current.groups.get(operation);
      if (cached !== undefined && !Object.isFrozen(cached))
        current.groups.set(operation, records);
    }
    return {
      records,
      total: index.ids.size,
      unknownRevisions,
      hasEvidence: (id) => index.ids.has(id),
    };
  }

  has(evidenceId: string): boolean {
    return this.#records.has(evidenceId);
  }

  captureEvidenceMembership(): EvidenceMembershipSnapshot {
    const records = this.#records;
    const count = records.size;
    function* retainedIds(): Generator<string> {
      let remaining = count;
      for (const id of records.keys()) {
        if (remaining-- === 0) return;
        yield id;
      }
    }
    return () => (records.size === count ? records : retainedIds());
  }

  get(evidenceId: string): Evidence | undefined {
    const evidence = this.#records.get(evidenceId);
    return evidence === undefined ? undefined : structuredClone(evidence);
  }

  forAnalysis(evidenceId: string): Evidence | undefined {
    return this.#records.get(evidenceId);
  }

  recordUnknown(
    input: RecordUnknownInput,
    mutationEvidence: Evidence,
  ): Result<ResidualUnknown, AnalysisError> {
    const headroom = admitInvestigationAuthentication(
      input,
      "record_unknown",
      this.retentionPolicy,
    );
    if (!headroom.ok) return headroom;
    const authenticated = this.#readEvidence(
      mutationEvidence,
      "Unknown mutation evidence is invalid",
      "record_unknown",
    );
    if (!authenticated.ok) return authenticated;
    const parsedMutation = authenticated.value;
    let unknown: ResidualUnknown;
    try {
      unknown = createResidualUnknown(
        input,
        parsedMutation.evidence_id,
        evidenceFileTarget(parsedMutation)?.sha256 ?? null,
      );
    } catch (cause: unknown) {
      if (!(cause instanceof z.ZodError)) throw cause;
      return err(
        analysisInputErrorFromIssues("record_unknown", cause.issues, input, {
          cause,
        }),
      );
    }
    const existing = this.#unknownHeads.get(unknown.unknown_id);
    if (existing !== undefined)
      return err(
        new UnknownRegistryError("already-exists", {
          existingUnknownId: unknown.unknown_id,
          currentRevision: existing.revision,
        }),
      );
    return this.#appendUnknown(unknown, parsedMutation);
  }

  recordWithUnknown(
    evidenceInput: Evidence,
    input: RecordUnknownInput,
    mutationInput: Evidence,
  ): Result<ResidualUnknown | null, AnalysisError> {
    const headroom = admitInvestigationAuthentication(
      input,
      "record_unknown",
      this.retentionPolicy,
    );
    if (!headroom.ok) return headroom;
    const authenticatedEvidence = this.#readEvidence(
      evidenceInput,
      "Atomic Evidence validation failed",
    );
    if (!authenticatedEvidence.ok) return authenticatedEvidence;
    const authenticatedMutation = this.#readEvidence(
      mutationInput,
      "Atomic Evidence validation failed",
      "record_unknown",
    );
    if (!authenticatedMutation.ok) return authenticatedMutation;
    const evidence = authenticatedEvidence.value;
    const mutation = authenticatedMutation.value;
    let unknown: ResidualUnknown;
    try {
      unknown = createResidualUnknown(
        input,
        mutation.evidence_id,
        evidenceFileTarget(mutation)?.sha256 ?? null,
      );
    } catch (cause: unknown) {
      if (!(cause instanceof z.ZodError)) throw cause;
      return err(new UnknownRegistryError("invalid-transition", { cause }));
    }
    const creationUnknown = this.#unknownRevisions.get(
      unknownRevisionKey(unknown),
    );
    if (creationUnknown !== undefined) {
      if (creationUnknown.revision_digest !== unknown.revision_digest)
        return err(
          new UnknownRegistryError("already-exists", {
            existingUnknownId: unknown.unknown_id,
            currentRevision: this.#unknownHeads.get(unknown.unknown_id)!
              .revision,
          }),
        );
      const checked = this.#appendIncremental([evidence]);
      if (!checked.ok)
        return err(this.#exposeRefusedEvidence(checked.error, evidence));
      return ok(null);
    }
    const checked = this.#appendIncremental([evidence, mutation], unknown);
    if (!checked.ok)
      return err(this.#exposeRefusedEvidence(checked.error, evidence));
    return ok(structuredClone(unknown));
  }

  #exposeRefusedEvidence(
    error: AnalysisError,
    evidence: Evidence,
  ): AnalysisError {
    if (
      !(error instanceof AnalysisResourceConstraintError) ||
      error.resource !== "capacity"
    )
      return error;
    return error.retainPartialObservation(
      freezeJsonSnapshot(
        this.#records.has(evidence.evidence_id)
          ? {
              kind: "retained-evidence" as const,
              evidence_id: evidence.evidence_id,
            }
          : { kind: "unretained-evidence" as const, evidence },
      ),
    );
  }

  updateUnknown(
    input: UpdateUnknownInput,
    mutationEvidence: Evidence,
  ): Result<ResidualUnknown, AnalysisError> {
    const current = this.#unknownHeads.get(input.unknown_id);
    if (current === undefined)
      return err(new UnknownRegistryError("not-found"));
    if (current.revision !== input.expected_revision)
      return err(
        new UnknownRegistryError("revision-conflict", {
          currentRevision: current.revision,
        }),
      );
    const headroom = admitInvestigationAuthentication(
      input,
      "update_unknown",
      this.retentionPolicy,
    );
    if (!headroom.ok) return headroom;
    let unknown: ResidualUnknown;
    try {
      unknown = updateResidualUnknown(
        current,
        input,
        mutationEvidence.evidence_id,
      );
    } catch (cause: unknown) {
      if (!(cause instanceof z.ZodError)) throw cause;
      return err(
        analysisInputErrorFromIssues("update_unknown", cause.issues, input, {
          cause,
        }),
      );
    }
    const authenticated = this.#readEvidence(
      mutationEvidence,
      "Unknown mutation evidence is invalid",
      "update_unknown",
    );
    if (!authenticated.ok) return authenticated;
    return this.#appendUnknown(unknown, authenticated.value);
  }

  listUnknowns(
    filters: Parameters<UnknownRegistryPort["listUnknowns"]>[0] = {},
  ): ResidualUnknown[] {
    return this.listUnknownsPage(filters).items;
  }

  *#unknownHeadsForQuery(
    query: UnknownQuery,
    cooperative: boolean,
  ): Generator<void, readonly ResidualUnknown[]> {
    const pages = (this.#unknownHeadPages ??= {});
    const { status, severity, domain } = query;
    const unfiltered =
      status === undefined && severity === undefined && domain === undefined;
    const cached = pages.filtered;
    if (unfiltered && pages.sorted !== undefined) return pages.sorted;
    if (
      !unfiltered &&
      cached !== undefined &&
      status === cached.status &&
      severity === cached.severity &&
      domain === cached.domain
    )
      return cached.rows;

    const headCount = this.#unknownHeads.size;
    if (unfiltered) {
      const sorted = yield* sortUnknownHeads(
        [...this.#unknownHeads.values()],
        cooperative,
      );
      if (this.#unknownHeadPages === pages) pages.sorted = sorted;
      return sorted;
    }

    let ordered = pages.sorted;
    if (ordered === undefined && cached !== undefined)
      ordered = yield* sortUnknownHeads(
        [...this.#unknownHeads.values()],
        cooperative,
      );
    const source =
      ordered ??
      (cooperative
        ? [...this.#unknownHeads.values()]
        : this.#unknownHeads.values());
    let rows: ResidualUnknown[] = [];
    let scanned = 0;
    for (const unknown of source) {
      if (
        (status === undefined || unknown.status === status) &&
        (severity === undefined || unknown.severity === severity) &&
        (domain === undefined || unknown.domain === domain)
      )
        rows.push(unknown);
      scanned += 1;
      if (cooperative && scanned % UNKNOWN_READ_BATCH_ROWS === 0) yield;
    }
    if (ordered === undefined)
      rows = yield* sortUnknownHeads(rows, cooperative);
    if (this.#unknownHeadPages === pages) {
      const sorted = ordered ?? (rows.length === headCount ? rows : undefined);
      if (sorted !== undefined) pages.sorted = sorted;
      pages.filtered = { status, severity, domain, rows };
    }
    return rows;
  }

  *#unknownPage(
    query: UnknownQuery,
    cooperative: boolean,
  ): Generator<void, UnknownPage> {
    const offset = query.offset ?? 0;
    const heads = yield* this.#unknownHeadsForQuery(query, cooperative);
    const items: ResidualUnknown[] = [];
    const start = Math.max(0, offset);
    const limit = Math.max(0, query.limit ?? heads.length);
    const end = Math.min(heads.length, start + limit);
    for (let index = start; index < end; index += 1) {
      items.push(structuredClone(heads[index]!));
      if (cooperative && items.length % UNKNOWN_READ_BATCH_ROWS === 0) yield;
    }
    const page = {
      items,
      total: heads.length,
      offset,
      next_offset:
        offset + items.length < heads.length ? offset + items.length : null,
    };
    return cooperative ? yield* freezeOwnedJsonSnapshotSteps(page) : page;
  }

  listUnknownsPage(query: UnknownQuery = {}): UnknownPage {
    return finishLedgerSteps(this.#unknownPage(query, false));
  }

  async listUnknownsPageForRequest(
    query: UnknownQuery,
    signal: AbortSignal,
  ): Promise<Result<UnknownPage, AnalysisError>> {
    const page = await finishUnknownRequestSteps(
      this.#unknownPage(query, true),
      signal,
    );
    return page === undefined
      ? err(cancelledBy("list_unknowns", signal))
      : ok(page);
  }

  *#unresolvedUnknownIds(
    prefix: string,
    cooperative: boolean,
  ): Generator<void, string[]> {
    const exact = this.#unknownHeads.get(prefix);
    if (exact !== undefined)
      return exact.status === "resolved" ? [] : [exact.unknown_id];

    const heads = yield* this.#unknownHeadsForQuery({}, cooperative);
    const ids: string[] = [];
    for (const [index, head] of heads.entries()) {
      if (head.status !== "resolved" && head.unknown_id.startsWith(prefix))
        ids.push(head.unknown_id);
      if (cooperative && (index + 1) % UNKNOWN_READ_BATCH_ROWS === 0) yield;
    }
    return ids;
  }

  async listUnresolvedUnknownIds(
    prefix: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const steps = this.#unresolvedUnknownIds(prefix, signal !== undefined);
    return signal === undefined
      ? finishLedgerSteps(steps)
      : ((await finishUnknownRequestSteps(steps, signal)) ?? []);
  }

  verifyUnknownResolution(
    unknownId: string,
  ): ReturnType<UnknownRegistryPort["verifyUnknownResolution"]> {
    const unknown = this.#unknownHeads.get(unknownId);
    if (unknown === undefined)
      return err(new UnknownRegistryError("not-found"));
    return ok({
      valid: unknown.status === "resolved",
      truthVerified: unknown.resolution?.disposition === "verified",
      unknown: structuredClone(unknown),
    });
  }

  clear(): void {
    this.#records = new Map();
    this.#unknownRevisions.clear();
    this.#bundleRevision += 1;
    this.#cachedImmutableBundle = undefined;
    this.#cachedInspectionRecords = undefined;
    this.#recordsByOperation = undefined;
    this.#unknownHeads.clear();
    this.#unknownHeadPages = undefined;
    this.#retained.restore(0);
    this.#recordBytes.clear();
  }

  #appendUnknown(
    unknown: ResidualUnknown,
    mutationEvidence: Evidence,
  ): Result<ResidualUnknown, AnalysisError> {
    const checked = this.#appendIncremental([mutationEvidence], unknown);
    if (!checked.ok) return checked;
    return ok(structuredClone(unknown));
  }

  #appendIncremental(
    records: readonly Evidence[],
    unknown?: ResidualUnknown,
  ): Result<void, AnalysisError> {
    const additions = new Map<string, Evidence>();
    for (const evidence of records) {
      const existing =
        additions.get(evidence.evidence_id) ??
        this.#records.get(evidence.evidence_id);
      if (existing !== undefined) {
        continue;
      }
      additions.set(evidence.evidence_id, evidence);
    }
    const unknownKey =
      unknown === undefined ? undefined : unknownRevisionKey(unknown);
    if (unknownKey !== undefined && this.#unknownRevisions.has(unknownKey))
      return err(new UnknownRegistryError("integrity"));
    if (unknown !== undefined)
      try {
        validateResidualUnknownAddition(
          unknown,
          {
            get: (id) => additions.get(id) ?? this.#records.get(id),
            has: (id) => additions.has(id) || this.#records.has(id),
          },
          this.#unknownHeads,
        );
      } catch (cause: unknown) {
        if (!(cause instanceof InvalidResidualUnknownGraphError)) throw cause;
        return err(new UnknownRegistryError(cause.constraint, { cause }));
      }
    const admitted = this.#admitChanges(
      unknown === undefined ? "record_evidence" : mutationOperation(unknown),
      additions,
      unknown === undefined ? [] : [unknown],
    );
    if (!admitted.ok) return admitted;
    for (const [id, evidence] of additions) this.#records.set(id, evidence);
    if (unknown !== undefined && unknownKey !== undefined) {
      this.#unknownRevisions.set(unknownKey, unknown);
      this.#unknownHeads.set(unknown.unknown_id, unknown);
      this.#unknownHeadPages = undefined;
    }
    this.#commitAccounting(admitted.value);
    return ok(undefined);
  }

  *#validateImportCandidateSteps(
    recordChanges: ReadonlyMap<string, Evidence>,
    unknownChanges: ReadonlyMap<string, ResidualUnknown>,
    cooperative: boolean,
  ): Generator<void, Result<EvidenceBundle, AnalysisError>> {
    const pending = new Map(this.#records);
    for (const evidence of recordChanges.values())
      pending.set(evidence.evidence_id, evidence);
    const pendingUnknowns = new Map(this.#unknownRevisions);
    for (const [key, unknown] of unknownChanges)
      pendingUnknowns.set(key, unknown);
    const revisions = [...pendingUnknowns.values()];
    const headroom = admitInvestigationAuthentication(
      revisions,
      "import_evidence_bundle",
      this.retentionPolicy,
    );
    if (!headroom.ok) return headroom;
    try {
      return ok(
        yield* createImmutableEvidenceBundleSteps(
          [...pending.values()],
          revisions,
          cooperative,
        ),
      );
    } catch (cause: unknown) {
      if (
        !(cause instanceof z.ZodError) &&
        !(cause instanceof InvalidResidualUnknownGraphError)
      )
        throw cause;
      return err(
        new UnknownRegistryError(
          cause instanceof InvalidResidualUnknownGraphError
            ? cause.constraint
            : "integrity",
          { cause },
        ),
      );
    }
  }

  #commit(bundle: EvidenceBundle): void {
    const records = indexEvidenceById(bundle.records);
    const unknownRevisions = new Map(
      bundle.unknowns.map((unknown) => [unknownRevisionKey(unknown), unknown]),
    );
    const unknownHeads = new Map<string, ResidualUnknown>();
    for (const unknown of bundle.unknowns) {
      const head = unknownHeads.get(unknown.unknown_id);
      if (head === undefined || head.revision < unknown.revision)
        unknownHeads.set(unknown.unknown_id, unknown);
    }
    this.#records = records;
    this.#unknownRevisions = unknownRevisions;
    this.#unknownHeads = unknownHeads;
    this.#unknownHeadPages = undefined;
  }

  #readEvidence(
    input: Evidence,
    message: string,
    operation = "record_evidence",
  ): Result<Evidence, AnalysisError> {
    if (!isImmutableEvidence(input)) {
      const headroom = admitInvestigationAuthentication(
        input,
        operation,
        this.retentionPolicy,
      );
      if (!headroom.ok) return headroom;
    }
    return readLedgerEvidence(input, message);
  }

  #admitChanges(
    operation: string,
    records: ReadonlyMap<string, Evidence>,
    unknowns: readonly ResidualUnknown[] = [],
  ): Result<RetentionChanges, AnalysisError> {
    return finishLedgerSteps(
      this.#admitChangesSteps(operation, records, unknowns),
    );
  }

  *#admitChangesSteps(
    operation: string,
    records: ReadonlyMap<string, Evidence>,
    unknowns: readonly ResidualUnknown[],
    checkpoint?: () => boolean,
  ): Generator<void, Result<RetentionChanges, AnalysisError>> {
    const changes = yield* measureRetentionChangesSteps(
      records,
      unknowns,
      {
        remainingBytes: this.#retained.remaining,
        previousRecordBytes: (id) => this.#recordBytes.get(id),
        hasUnknownHead: (id) => this.#unknownHeads.has(id),
      },
      checkpoint,
    );
    if (changes.fits)
      return ok({
        deltaBytes: changes.deltaBytes,
        recordBytes: changes.recordBytes,
      });
    return err(
      investigationRetentionRefusal(operation, {
        retainedBytes: this.#retained.used,
        deltaBytes: changes.deltaBytes,
        maximumBytes: this.#retained.maximum,
        fitsEmptyInvestigation:
          this.#retained.used > 0 &&
          (yield* measureRetentionChangesSteps(
            records,
            unknowns,
            {
              remainingBytes: this.#retained.maximum,
              previousRecordBytes: () => undefined,
              hasUnknownHead: () => false,
            },
            checkpoint,
          )).fits,
      }),
    );
  }

  #commitAccounting(changes: RetentionChanges, bundle?: EvidenceBundle): void {
    this.#bundleRevision += 1;
    this.#cachedImmutableBundle = bundle;
    this.#cachedInspectionRecords = undefined;
    this.#recordsByOperation = undefined;
    for (const [id, bytes] of changes.recordBytes)
      this.#recordBytes.set(id, bytes);
    // #admitChanges admitted the delta against the same, unchanged allowance.
    if (changes.deltaBytes < 0) this.#retained.refund(-changes.deltaBytes);
    else
      this.#retained.charge(changes.deltaBytes, () =>
        invariantViolation("Admitted investigation retention no longer fits"),
      );
  }
}

function* indexEvidenceOperations(
  records: Iterable<Evidence>,
  checkpoint?: () => boolean,
): Generator<void, EvidenceOperationIndex> {
  const groups = new Map<string, Evidence[]>();
  const ids = new Set<string>();
  for (const record of records) {
    appendToMapList(groups, record.operation, record);
    ids.add(record.evidence_id);
    if (checkpoint?.()) yield;
  }
  return { groups, ids };
}

const LEDGER_ENTRY_BYTES = 256;

interface RetentionBaseline {
  readonly remainingBytes: number;
  readonly previousRecordBytes: (id: string) => number | undefined;
  readonly hasUnknownHead: (id: string) => boolean;
}

type MeasuredRetentionChanges =
  | (RetentionChanges & { readonly fits: true })
  | { readonly fits: false; readonly deltaBytes: number };

function* measureRetentionChangesSteps(
  records: ReadonlyMap<string, Evidence>,
  unknowns: readonly ResidualUnknown[],
  baseline: RetentionBaseline,
  checkpoint?: () => boolean,
): Generator<void, MeasuredRetentionChanges> {
  let delta = 0;
  const recordBytes = new Map<string, number>();
  for (const id of records.keys()) {
    if (checkpoint?.()) yield;
    const previousBytes = baseline.previousRecordBytes(id);
    if (previousBytes !== undefined)
      delta -= LEDGER_ENTRY_BYTES + previousBytes;
  }
  for (const record of records.values()) {
    if (checkpoint?.()) yield;
    const bytes = investigationValueBytes(
      record,
      baseline.remainingBytes - delta - LEDGER_ENTRY_BYTES,
    );
    delta += LEDGER_ENTRY_BYTES + bytes;
    if (delta > baseline.remainingBytes)
      return { fits: false, deltaBytes: delta };
    recordBytes.set(record.evidence_id, bytes);
  }
  const newHeads = new Set<string>();
  for (const unknown of unknowns) {
    if (checkpoint?.()) yield;
    const key = unknownRevisionKey(unknown);
    const indexBytes = LEDGER_ENTRY_BYTES + 64 + key.length * 2;
    const headBytes =
      baseline.hasUnknownHead(unknown.unknown_id) ||
      newHeads.has(unknown.unknown_id)
        ? 0
        : LEDGER_ENTRY_BYTES;
    newHeads.add(unknown.unknown_id);
    delta +=
      indexBytes +
      headBytes +
      investigationValueBytes(
        unknown,
        baseline.remainingBytes - delta - indexBytes - headBytes,
      );
    if (delta > baseline.remainingBytes)
      return { fits: false, deltaBytes: delta };
  }
  return { fits: true, deltaBytes: delta, recordBytes };
}

const mutationOperation = (unknown: ResidualUnknown): string =>
  unknown.revision === 1 ? "record_unknown" : "update_unknown";

const readLedgerEvidence = (
  input: unknown,
  message: string,
): Result<Evidence, EvidenceIntegrityError> => {
  const checked = safeParseImmutableEvidence(input);
  return checked.ok
    ? checked
    : err(
        new EvidenceIntegrityError(message, {
          cause: checked.error,
        }),
      );
};

const unknownRevisionKey = (unknown: ResidualUnknown): string =>
  `${unknown.unknown_id}:${String(unknown.revision)}`;

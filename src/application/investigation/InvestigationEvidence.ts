import { resolveEvidenceInput } from "../EvidenceInputResolver.js";
import type { EvidenceReader } from "./InvestigationRecordPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { uniqueSorted } from "../../domain/canonicalOrdering.js";
import type { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import { indexEvidenceById, type Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";

type Lookup = (id: string) => Evidence | undefined;

interface ClosureFrame {
  readonly ids: readonly string[];
  next: number;
}

type ClosureCache = Map<string, true | EvidenceIntegrityError>;

interface ClosureOptions {
  readonly cache?: ClosureCache;
  readonly collect?: (record: Evidence) => void;
  readonly cooperative?: boolean;
}

const CLOSURE_BATCH_SIZE = 256;

const rememberBrokenPath = (
  cache: ClosureCache,
  pending: readonly ClosureFrame[],
  error: EvidenceIntegrityError,
): void => {
  for (const { ids, next } of pending) {
    const id = ids[next];
    if (id !== undefined) cache.set(id, error);
  }
};

function* visitClosureSteps(
  lookup: Lookup,
  seedIds: readonly string[],
  { cache, collect, cooperative = false }: ClosureOptions = {},
): Generator<void, Result<Set<string>, EvidenceIntegrityError>> {
  const visited = new Set<string>();
  let failure: EvidenceIntegrityError | undefined;
  const pending: ClosureFrame[] = [{ ids: seedIds, next: seedIds.length }];
  let steps = 0;
  while (pending.length > 0) {
    if (cooperative && ++steps % CLOSURE_BATCH_SIZE === 0) yield;
    const frame = pending[pending.length - 1]!;
    if (frame.next === 0) {
      pending.pop();
      continue;
    }
    const evidenceId = frame.ids[--frame.next];
    if (evidenceId === undefined || visited.has(evidenceId)) continue;
    const known = cache?.get(evidenceId);
    if (known === true) continue;
    const evidence =
      known === undefined
        ? resolveEvidenceInput(
            { kind: "retained-evidence", evidence_id: evidenceId },
            lookup,
            "retained-closure",
          )
        : err(known);
    if (!evidence.ok) {
      if (cache !== undefined)
        rememberBrokenPath(cache, pending, evidence.error);
      if (collect === undefined) return evidence;
      failure ??= evidence.error;
      visited.add(evidenceId);
      continue;
    }
    visited.add(evidenceId);
    collect?.(evidence.value);
    const ids = evidence.value.evidence_links;
    if (ids.length > 0) pending.push({ ids, next: ids.length });
  }
  return failure === undefined ? ok(visited) : err(failure);
}

const visitClosure = (...args: Parameters<typeof visitClosureSteps>) => {
  const steps = visitClosureSteps(...args);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

const lookupClosureSource = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
  sources: readonly Evidence[],
): Lookup => {
  const supplied = indexEvidenceById(sources);
  return (id) => supplied.get(id) ?? reader.evidenceForAnalysis(id);
};

const orderedClosure = (
  visited: Result<Set<string>, EvidenceIntegrityError>,
): Result<string[], EvidenceIntegrityError> =>
  visited.ok ? ok(uniqueSorted([...visited.value])) : visited;

export const resolveInvestigationEvidenceClosureForRequest = async (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
  seedIds: readonly string[],
  sources: readonly Evidence[],
  {
    operation,
    signal,
  }: { readonly operation: string; readonly signal: AbortSignal },
): Promise<Result<string[], AnalysisError>> => {
  const cancelled = () => err(cancelledBy(operation, signal));
  if (signal.aborted) return cancelled();
  const steps = visitClosureSteps(
    lookupClosureSource(reader, sources),
    seedIds,
    {
      cooperative: true,
    },
  );
  let step = steps.next();
  while (!step.done) {
    await dispatchQueuedInterrupts();
    if (signal.aborted) return cancelled();
    step = steps.next();
  }
  return step.value.ok && signal.aborted
    ? cancelled()
    : orderedClosure(step.value);
};

export const collectInvestigationEvidenceClosure = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
  seedIds: readonly string[],
): {
  readonly records: Evidence[];
  readonly result: Result<null, EvidenceIntegrityError>;
} => {
  const records: Evidence[] = [];
  const visited = visitClosure(
    (id) => reader.evidenceForAnalysis(id),
    seedIds,
    {
      collect: (record) => records.push(record),
    },
  );
  return { records, result: visited.ok ? ok(null) : visited };
};

export const resolveInvestigationEvidenceClosure = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
  seedIds: readonly string[],
  sources: readonly Evidence[] = [],
): Result<string[], EvidenceIntegrityError> =>
  orderedClosure(visitClosure(lookupClosureSource(reader, sources), seedIds));

export const createInvestigationEvidenceClosureChecker = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
): ((seedIds: readonly string[]) => boolean) => {
  const cache: ClosureCache = new Map();
  return (seedIds) => {
    const visited = visitClosure(
      (id) => reader.evidenceForAnalysis(id),
      seedIds,
      {
        cache,
      },
    );
    if (!visited.ok) return false;
    for (const id of visited.value) cache.set(id, true);
    return true;
  };
};

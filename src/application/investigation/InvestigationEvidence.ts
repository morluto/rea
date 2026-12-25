import { resolveEvidenceInput } from "../EvidenceInputResolver.js";
import type { EvidenceReader } from "./InvestigationRecordPort.js";
import { uniqueSorted } from "../../domain/canonicalOrdering.js";
import type { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import { indexEvidenceById, type Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";

type Lookup = (id: string) => Evidence | undefined;

interface ClosureFrame {
  readonly ids: readonly string[];
  next: number;
}

type ClosureCache = Map<string, true | EvidenceIntegrityError>;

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

const visitClosure = (
  lookup: Lookup,
  seedIds: readonly string[],
  cache?: ClosureCache,
  collect?: (record: Evidence) => void,
): Result<Set<string>, EvidenceIntegrityError> => {
  const visited = new Set<string>();
  let failure: EvidenceIntegrityError | undefined;
  const pending: ClosureFrame[] = [{ ids: seedIds, next: seedIds.length }];
  while (pending.length > 0) {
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
    undefined,
    (record) => records.push(record),
  );
  return { records, result: visited.ok ? ok(null) : visited };
};

export const resolveInvestigationEvidenceClosure = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
  seedIds: readonly string[],
  sources: readonly Evidence[] = [],
): Result<string[], EvidenceIntegrityError> => {
  const supplied = indexEvidenceById(sources);
  const visited = visitClosure(
    (id) => supplied.get(id) ?? reader.evidenceForAnalysis(id),
    seedIds,
  );
  return visited.ok ? ok(uniqueSorted([...visited.value])) : visited;
};

export const createInvestigationEvidenceClosureChecker = (
  reader: Pick<EvidenceReader, "evidenceForAnalysis">,
): ((seedIds: readonly string[]) => boolean) => {
  const cache: ClosureCache = new Map();
  return (seedIds) => {
    const visited = visitClosure(
      (id) => reader.evidenceForAnalysis(id),
      seedIds,
      cache,
    );
    if (!visited.ok) return false;
    for (const id of visited.value) cache.set(id, true);
    return true;
  };
};

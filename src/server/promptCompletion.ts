import { isAborted } from "../domain/analysisErrorCore.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { z } from "zod";

import { uniqueSorted } from "../domain/canonicalOrdering.js";
import type { Evidence } from "../domain/evidence.js";
import { isImmutableJsonSnapshot } from "../domain/immutableJson.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type {
  AnalysisOperationPort,
  AnalysisExecution,
} from "../ports/AnalysisProvider.js";
import {
  matchesProcessCaptureWorkflow,
  parseProcessCaptureEvidence,
} from "../application/process/ProcessEvidence.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { PromptCompletionKind } from "../contracts/promptContracts.js";
import { listProceduresFact } from "../domain/native/nativeOperationFacts.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import { currentMcpRequestSignal } from "./ErrorEvidenceTransport.js";
import { parseArtifactInventoryEvidenceSteps } from "../domain/artifactInventoryEvidence.js";
import { EvidenceIntegrityError } from "../domain/evidenceErrors.js";

const providerStatusSchema = z.object({
  analysis_provider_candidates: z.array(
    z.object({ provider: z.object({ id: z.string().min(1) }) }),
  ),
});
const COMPLETION_SCAN_BATCH_SIZE = 1_024;

interface CompletionContext {
  readonly arguments?: Readonly<Record<string, string>>;
}

export interface PromptCompletionSource {
  complete(
    kind: PromptCompletionKind,
    value: string,
    context?: CompletionContext,
  ): Promise<readonly string[]>;
}

export const createPromptCompletionSource = (
  analysis: AnalysisOperationPort,
  session?: BinarySessionPort,
): PromptCompletionSource => ({
  async complete(kind, value, context) {
    const prefix = value === "" ? "" : normalize(value);
    if (kind !== "document" && kind !== "procedure" && kind !== "provider") {
      const signal = currentMcpRequestSignal();
      if (session === undefined || isAborted(signal)) return [];
      const result = await session.withAdmittedAnalysis<readonly string[]>(
        "completion/complete",
        signal,
        () => {
          if (kind === "unknown")
            return session.listUnresolvedUnknownIds(prefix, signal);
          if (kind === "evidence" || kind === "capture")
            return evidenceIdCandidates(kind, session, prefix, signal);
          return inventoryCandidates(kind, session, prefix, signal);
        },
      );
      return result.ok && !isAborted(signal) ? result.value : [];
    }
    const prefixIsAscii = isAscii(prefix);
    const matchesPrefix = (candidate: string) =>
      candidate.length > 0 &&
      matchesCompletionPrefix(candidate, prefix, prefixIsAscii);
    if (kind === "procedure" || kind === "document")
      return inventoryMatches(
        analysis,
        session,
        { kind, document: context?.arguments?.document },
        matchesPrefix,
      );
    const candidates = await providerCandidates(session);
    return uniqueSorted(candidates.filter(matchesPrefix));
  },
});

const inventoryMatches = async (
  analysis: AnalysisOperationPort,
  session: BinarySessionPort | undefined,
  {
    kind,
    document,
  }: {
    readonly kind: "document" | "procedure";
    readonly document: string | undefined;
  },
  matchesPrefix: (candidate: string) => boolean,
): Promise<readonly string[]> => {
  const signal = currentMcpRequestSignal();
  if (isAborted(signal)) return [];
  const [operation, match] =
    kind === "document"
      ? (["list_documents", documentMatches] as const)
      : (["list_procedures", procedureMatches] as const);
  const input: Readonly<Record<string, JsonValue>> =
    kind === "procedure" && document !== undefined && document.length > 0
      ? { document }
      : {};
  const options = signal === undefined ? {} : { signal };
  const project = async (
    execution: AnalysisExecution,
    activeSignal: AbortSignal | undefined,
  ) => {
    const rows = execution.result;
    if (isAborted(activeSignal) || !Array.isArray(rows)) return [];
    return match(rows, matchesPrefix, activeSignal);
  };
  if (session !== undefined) {
    const result = await session.withReadyProviderResult(
      operation,
      input,
      project,
      options,
    );
    return result?.ok ? result.value : [];
  }
  const result = await analysis.execute(operation, input, options);
  return result.ok ? project(result.value, signal) : [];
};
const documentMatches = async (
  rows: readonly unknown[],
  matchesPrefix: (candidate: string) => boolean,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> => {
  const matches: string[] = [];
  let scanned = 0;
  for (const document of rows) {
    if (signal !== undefined && ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (isAborted(signal)) return [];
    }
    if (typeof document !== "string" || document.length === 0) return [];
    if (matchesPrefix(document)) matches.push(document);
  }
  return isAborted(signal) ? [] : uniqueSorted(matches);
};

const procedureMatches = async (
  rows: readonly unknown[],
  matchesPrefix: (candidate: string) => boolean,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> => {
  const addresses = new Set<string>();
  const addressByName = new Map<string, string | null>();
  const matches: string[] = [];
  let scanned = 0;
  for (const row of rows) {
    if (signal !== undefined && ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (isAborted(signal)) return [];
    }
    const parsed = listProceduresFact.schema.element.safeParse(row);
    if (!parsed.success) return [];
    const { address, value: name } = parsed.data;
    if (!addresses.has(address) && matchesPrefix(address))
      matches.push(address);
    addresses.add(address);
    if (name.length === 0) continue;
    const previous = addressByName.get(name);
    addressByName.set(
      name,
      previous === undefined || previous === address ? address : null,
    );
  }
  for (const [name, address] of addressByName) {
    if (signal !== undefined && ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (isAborted(signal)) return [];
    }
    if (address !== null && matchesPrefix(name)) matches.push(name);
  }
  return uniqueSorted(matches);
};

const providerCandidates = async (
  session: BinarySessionPort | undefined,
): Promise<readonly string[]> => {
  if (session === undefined) return [];
  const signal = currentMcpRequestSignal();
  const parsed = providerStatusSchema.safeParse(
    await session.status({
      detail: "summary",
      ...(signal === undefined ? {} : { signal }),
    }),
  );
  if (!parsed.success) return [];
  const candidates = parsed.data.analysis_provider_candidates.map(
    ({ provider }) => provider.id,
  );
  return ["auto", ...candidates];
};

const completedCaptureValidity = new WeakMap<Evidence, boolean>();

const isValidCapture = (record: Evidence): boolean => {
  const cached = completedCaptureValidity.get(record);
  if (cached !== undefined) return cached;
  const valid = parseProcessCaptureEvidence(record).ok;
  if (isImmutableJsonSnapshot(record))
    completedCaptureValidity.set(record, valid);
  return valid;
};

const evidenceIdCandidates = async (
  kind: "evidence" | "capture",
  session: BinarySessionPort,
  prefix: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> => {
  const exact = session.evidenceForAnalysis(prefix);
  const records = exact === undefined ? session.recordsForAnalysis() : [exact];
  const matches: string[] = [];
  let scanned = 0;
  for (const record of records) {
    if (signal !== undefined && ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (isAborted(signal)) return [];
    }
    if (!record.evidence_id.startsWith(prefix)) continue;
    if (kind === "capture") {
      if (!matchesProcessCaptureWorkflow(record)) continue;
      if (signal !== undefined && !completedCaptureValidity.has(record)) {
        await dispatchQueuedInterrupts();
        if (isAborted(signal)) return [];
      }
      if (!isValidCapture(record)) continue;
    }
    matches.push(record.evidence_id);
  }
  return matches.sort();
};

const inventoryCandidates = async (
  kind: "manifest" | "occurrence",
  session: BinarySessionPort,
  prefix: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> => {
  const matches = new Set<string>();
  let scanned = 0;
  for (const evidence of session.recordsForAnalysis()) {
    if (signal !== undefined && ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (isAborted(signal)) return [];
    }
    if (
      evidence.operation !== "inventory_artifact" &&
      evidence.operation !== "inspect_artifact"
    )
      continue;
    const ids = await readInventoryIds(evidence, signal);
    if (isAborted(signal)) return [];
    if (ids === false) continue;
    for (const id of kind === "manifest" ? [ids.manifest] : ids.occurrences) {
      if (
        signal !== undefined &&
        ++scanned % COMPLETION_SCAN_BATCH_SIZE === 0
      ) {
        await yieldToEventLoop();
        if (isAborted(signal)) return [];
      }
      if (id.startsWith(prefix)) matches.add(id);
    }
  }
  return [...matches].sort();
};

interface InventoryCompletionIds {
  readonly manifest: string;
  readonly occurrences: readonly string[];
}

type InventoryIndex = InventoryCompletionIds | false;
const completedInventoryIds = new WeakMap<Evidence, InventoryIndex>();
const pendingInventoryIds = new WeakMap<
  Evidence,
  SharedStartupAttempt<InventoryIndex>
>();

const readInventoryIds = async (
  evidence: Evidence,
  signal: AbortSignal | undefined,
): Promise<InventoryIndex> => {
  if (isAborted(signal)) return false;
  const cached = completedInventoryIds.get(evidence);
  if (cached !== undefined) return cached;
  if (!isImmutableJsonSnapshot(evidence)) return collectInventoryIds(evidence);
  let pending = pendingInventoryIds.get(evidence);
  if (pending === undefined || pending.signal.aborted) {
    pending = new SharedStartupAttempt((shared) =>
      collectInventoryIds(evidence, shared),
    );
    pendingInventoryIds.set(evidence, pending);
  }
  try {
    const result = await pending.wait(signal);
    if (result.status !== "completed") return false;
    if (pendingInventoryIds.get(evidence) === pending)
      completedInventoryIds.set(evidence, result.value);
    return result.value;
  } finally {
    if (pending.settled && pendingInventoryIds.get(evidence) === pending)
      pendingInventoryIds.delete(evidence);
  }
};

const collectInventoryIds = async (
  evidence: Evidence,
  signal?: AbortSignal,
): Promise<InventoryIndex> => {
  const steps = parseArtifactInventoryEvidenceSteps(evidence);
  try {
    let step = steps.next();
    while (!step.done) {
      if (signal !== undefined) {
        await yieldToEventLoop();
        if (isAborted(signal)) return false;
      }
      step = steps.next();
    }
    if (isAborted(signal)) return false;
    const inventory = step.value.inventory;
    const occurrences: string[] = [];
    for (const { occurrence_id } of inventory.occurrences) {
      occurrences.push(occurrence_id);
      if (
        signal !== undefined &&
        occurrences.length % COMPLETION_SCAN_BATCH_SIZE === 0
      ) {
        await yieldToEventLoop();
        if (isAborted(signal)) return false;
      }
    }
    return { manifest: inventory.manifest.manifest_id, occurrences };
  } catch (cause: unknown) {
    if (!(cause instanceof EvidenceIntegrityError)) throw cause;
    return false;
  } finally {
    steps.return(undefined as never);
  }
};

const asciiPrefixMatches = (candidate: string, prefix: string): boolean => {
  if (prefix.length > candidate.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    let code = candidate.charCodeAt(index);
    if (code >= 0x41 && code <= 0x5a) code += 0x20;
    if (code !== prefix.charCodeAt(index)) return false;
  }
  return true;
};

const isAscii = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1)
    if (value.charCodeAt(index) > 0x7f) return false;
  return true;
};

const matchesCompletionPrefix = (
  candidate: string,
  prefix: string,
  prefixIsAscii: boolean,
): boolean => {
  if (prefix === "") return true;
  return prefixIsAscii && isAscii(candidate)
    ? asciiPrefixMatches(candidate, prefix)
    : normalize(candidate).startsWith(prefix);
};

const normalize = (value: string): string =>
  value.normalize("NFKC").toLowerCase();

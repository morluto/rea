import { isAborted } from "../domain/analysisErrorCore.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { z } from "zod";

import { uniqueSorted } from "../domain/canonicalOrdering.js";
import type { Evidence } from "../domain/evidence.js";
import { cachedImmutableJsonIndex } from "../domain/immutableJson.js";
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
import { currentMcpRequestSignal } from "./ErrorEvidenceTransport.js";
import { parseArtifactInventoryEvidence } from "../domain/artifactInventoryEvidence.js";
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
    if (kind === "evidence" || kind === "capture")
      return evidenceIdCandidates(kind, session, prefix);
    if (kind === "unknown")
      return (
        session?.listUnresolvedUnknownIds(prefix, currentMcpRequestSignal()) ??
        []
      );
    if (kind === "manifest" || kind === "occurrence")
      return inventoryCandidates(kind, session, prefix);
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

const retainedCompletion = <Value>(read: (record: Evidence) => Value) => {
  const cached = cachedImmutableJsonIndex(read);
  return (record: Evidence) => cached(record) ?? read(record);
};

const isValidCapture = retainedCompletion(
  (record) => parseProcessCaptureEvidence(record).ok,
);

const evidenceIdCandidates = (
  kind: "evidence" | "capture",
  session: BinarySessionPort | undefined,
  prefix: string,
): readonly string[] => {
  if (session === undefined) return [];
  const exact = session.evidenceForAnalysis(prefix);
  const records = exact === undefined ? session.recordsForAnalysis() : [exact];
  const matches: string[] = [];
  for (const record of records) {
    if (kind === "capture" && !matchesProcessCaptureWorkflow(record)) continue;
    if (
      record.evidence_id.startsWith(prefix) &&
      (kind === "evidence" || isValidCapture(record))
    )
      matches.push(record.evidence_id);
  }
  return matches.sort();
};

const inventoryCandidates = async (
  kind: "manifest" | "occurrence",
  session: BinarySessionPort | undefined,
  prefix: string,
): Promise<readonly string[]> => {
  const signal = currentMcpRequestSignal();
  if (session === undefined || isAborted(signal)) return [];
  const matches = new Set<string>();
  const readIds = inventoryIds[kind];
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
    for (const id of readIds(evidence)) {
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

const inventoryIdReader = (kind: "manifest" | "occurrence") => {
  const read = (evidence: Evidence): readonly string[] => {
    try {
      const { inventory } = parseArtifactInventoryEvidence(evidence);
      return kind === "manifest"
        ? [inventory.manifest.manifest_id]
        : inventory.occurrences.map(({ occurrence_id: id }) => id);
    } catch (cause: unknown) {
      if (cause instanceof EvidenceIntegrityError) return [];
      throw cause;
    }
  };
  return retainedCompletion(read);
};

const inventoryIds = {
  manifest: inventoryIdReader("manifest"),
  occurrence: inventoryIdReader("occurrence"),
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

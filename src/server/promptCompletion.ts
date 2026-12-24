import { isAborted } from "../domain/analysisErrorCore.js";
import { z } from "zod";

import { uniqueSorted } from "../domain/canonicalOrdering.js";
import type { Evidence } from "../domain/evidence.js";
import { cachedImmutableJsonIndex } from "../domain/immutableJson.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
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

const documentListSchema = z.array(z.string().min(1));
const providerStatusSchema = z.object({
  analysis_provider_candidates: z.array(
    z.object({ provider: z.object({ id: z.string().min(1) }) }),
  ),
});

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
      return session?.listUnresolvedUnknownIds(prefix) ?? [];
    if (kind === "manifest" || kind === "occurrence")
      return inventoryCandidates(kind, session, prefix);
    const candidates = await completionCandidates(
      kind,
      analysis,
      session,
      context,
    );
    const prefixIsAscii = isAscii(prefix);
    const matches = candidates.filter(
      (candidate) =>
        candidate.length > 0 &&
        matchesCompletionPrefix(candidate, prefix, prefixIsAscii),
    );
    return uniqueSorted(matches);
  },
});

const completionCandidates = async (
  kind: "document" | "procedure" | "provider",
  analysis: AnalysisOperationPort,
  session: BinarySessionPort | undefined,
  context: CompletionContext | undefined,
): Promise<readonly string[]> => {
  switch (kind) {
    case "document":
      return documentCandidates(analysis, session);
    case "procedure":
      return procedureCandidates(
        analysis,
        session,
        context?.arguments?.document,
      );
    case "provider":
      return providerCandidates(session);
  }
};

const documentCandidates = async (
  analysis: AnalysisOperationPort,
  session: BinarySessionPort | undefined,
): Promise<readonly string[]> => {
  const result = await completionInventoryLookup(
    analysis,
    session,
    "list_documents",
    {},
  );
  if (result === undefined) return [];
  if (!result.ok) return [];
  const parsed = documentListSchema.safeParse(result.value.result);
  return parsed.success ? parsed.data : [];
};

const procedureCandidates = async (
  analysis: AnalysisOperationPort,
  session: BinarySessionPort | undefined,
  document: string | undefined,
): Promise<readonly string[]> => {
  const addresses = new Set<string>();
  const addressByName = new Map<string, string | null>();
  const input =
    document === undefined || document.length === 0 ? {} : { document };
  const result = await completionInventoryLookup(
    analysis,
    session,
    "list_procedures",
    input,
  );
  if (result === undefined) return [];
  if (result.ok) {
    const parsed = listProceduresFact.schema.safeParse(result.value.result);
    if (parsed.success)
      for (const { address, value: name } of parsed.data) {
        addresses.add(address);
        if (name.length === 0) continue;
        const previous = addressByName.get(name);
        addressByName.set(
          name,
          previous === undefined || previous === address ? address : null,
        );
      }
  }

  const candidates = [...addresses];
  for (const [name, address] of addressByName)
    if (address !== null) candidates.push(name);
  return candidates;
};

const completionInventoryLookup = async (
  analysis: AnalysisOperationPort,
  session: BinarySessionPort | undefined,
  operation: "list_documents" | "list_procedures",
  parameters: Readonly<Record<string, JsonValue>>,
) => {
  const signal = currentMcpRequestSignal();
  const options = signal === undefined ? {} : { signal };
  const result =
    session === undefined
      ? await analysis.execute(operation, parameters, options)
      : await session.executeIfProviderReady(operation, parameters, options);
  return isAborted(signal) ? undefined : result;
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

const inventoryCandidates = (
  kind: "manifest" | "occurrence",
  session: BinarySessionPort | undefined,
  prefix: string,
): readonly string[] => {
  if (session === undefined) return [];
  const matches = new Set<string>();
  const readIds = inventoryIds[kind];
  for (const evidence of session.recordsForAnalysis()) {
    if (
      evidence.operation !== "inventory_artifact" &&
      evidence.operation !== "inspect_artifact"
    )
      continue;
    for (const id of readIds(evidence))
      if (id.startsWith(prefix)) matches.add(id);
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

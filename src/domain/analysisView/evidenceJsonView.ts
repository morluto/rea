import {
  isHighSurrogate,
  isLowSurrogate,
} from "../../kernel/hasUnpairedSurrogate.js";
import { jsonStringCharacterByteLength } from "../jsonStringByteLength.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import type { Evidence } from "../evidence.js";
import { Budget } from "../budget.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { AGENT_RESULT_BUDGET_SETTING } from "../agentResultBudget.js";
import { jsonParts } from "../jsonSerialization.js";
import { ok } from "../result.js";
import { pageViewCoverage } from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

export const MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS = 1_048_576;

export const evidenceJsonViewRequestSchema = z.strictObject({
  kind: z
    .literal("evidence-json")
    .describe(
      "Page the exact JSON serialization of the complete parent Evidence. Concatenating every page's text in offset order reproduces it; JSON.parse restores the retained record.",
    ),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe("UTF-16 code unit offset; follow coverage.next_offset."),
  limit: z
    .int()
    .positive()
    .max(MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS)
    .optional()
    .describe(
      `UTF-16 code units in this page. Omit for the largest page that, with its view Evidence, fits the agent result budget (${AGENT_RESULT_BUDGET_SETTING}). A surrogate pair is never split: a page that would end inside one ends before it, or after it when the pair alone exceeds the limit.`,
    ),
});

type EvidenceJsonViewRequest = z.output<typeof evidenceJsonViewRequestSchema>;

interface SerializedEvidenceJson {
  readonly chunks: readonly string[];
  readonly starts: readonly number[];
  readonly totalLength: number;
}

export const EVIDENCE_JSON_CACHE_CODE_UNITS = 16 * 1024 * 1024;

const WINDOW_MARGIN_CODE_UNITS = 2;
const SCAN_YIELD_CODE_UNITS = 64 * 1024;

function* scanSerializedChunks(
  evidence: Evidence,
  wholeLimit: number,
  from: number,
  to: number,
): Generator<void, SerializedEvidenceJson & { readonly whole: boolean }> {
  let chunks: string[] = [];
  let starts: number[] = [];
  let whole = true;
  let totalLength = 0;
  let nextYield = SCAN_YIELD_CODE_UNITS;
  for (const part of jsonParts(evidence)) {
    if (part.length === 0) continue;
    const start = totalLength;
    totalLength += part.length;
    if (whole && totalLength > wholeLimit) {
      whole = false;
      const kept = chunks.flatMap((chunk, index) =>
        starts[index]! + chunk.length > from && starts[index]! < to
          ? [[chunk, starts[index]!] as const]
          : [],
      );
      chunks = kept.map(([chunk]) => chunk);
      starts = kept.map(([, at]) => at);
    }
    if (whole || (totalLength > from && start < to)) {
      starts.push(start);
      chunks.push(part);
    }
    if (totalLength >= nextYield) {
      nextYield = totalLength + SCAN_YIELD_CODE_UNITS;
      yield;
    }
  }
  return { chunks, starts, totalLength, whole };
}

interface CacheEntry {
  readonly record: WeakRef<object>;
  readonly codeUnits: number;
}

interface EvidenceJsonCursor {
  readonly parts: Generator<string>;
  position: number;
  from: number;
  chunks: readonly string[];
  starts: readonly number[];
}

const evidenceJsonCursor = (evidence: Evidence): EvidenceJsonCursor => ({
  parts: jsonParts(evidence),
  position: 0,
  from: 0,
  chunks: [],
  starts: [],
});

class EvidenceJsonWindow {
  #cursor: EvidenceJsonCursor | undefined;

  constructor(
    evidence: Evidence,
    private readonly initial: {
      readonly from: number;
      readonly to: number;
      readonly document: SerializedEvidenceJson;
    },
  ) {
    this.#cursor = evidenceJsonCursor(evidence);
  }

  *readSteps(
    evidence: Evidence,
    from: number,
    to: number,
  ): Generator<void, SerializedEvidenceJson> {
    const initial = this.initial;
    if (from >= initial.from && to <= initial.to) return initial.document;
    const { totalLength } = initial.document;
    let cursor = this.#cursor;
    this.#cursor = undefined;
    if (cursor === undefined || from < cursor.from) {
      cursor?.parts.return(undefined);
      cursor = evidenceJsonCursor(evidence);
    }
    let saved = false;
    try {
      const chunks: string[] = [];
      const starts: number[] = [];
      for (let index = 0; index < cursor.chunks.length; index += 1) {
        const chunk = cursor.chunks[index]!;
        const start = cursor.starts[index]!;
        if (start + chunk.length > from) {
          chunks.push(chunk);
          starts.push(start);
        }
      }
      const end = Math.min(to, totalLength);
      let nextYield = cursor.position + SCAN_YIELD_CODE_UNITS;
      while (cursor.position < end) {
        const part = cursor.parts.next();
        if (part.done) break;
        const start = cursor.position;
        cursor.position += part.value.length;
        if (cursor.position > from) {
          chunks.push(part.value);
          starts.push(start);
        }
        if (cursor.position >= nextYield) {
          nextYield = cursor.position + SCAN_YIELD_CODE_UNITS;
          yield;
        }
      }
      if (this.#cursor === undefined) {
        cursor.from = from;
        cursor.chunks = chunks;
        cursor.starts = starts;
        this.#cursor = cursor;
        saved = true;
      }
      return { chunks, starts, totalLength };
    } finally {
      if (!saved) cursor.parts.return(undefined);
    }
  }
}

export class EvidenceJsonSerializationCache {
  readonly #documents = new WeakMap<
    object,
    { readonly document: SerializedEvidenceJson; readonly entry: CacheEntry }
  >();
  readonly #order = new Set<CacheEntry>();
  readonly #windows = new WeakMap<object, EvidenceJsonWindow>();
  #windowOwner?: WeakRef<object>;
  readonly #collected = new FinalizationRegistry<CacheEntry>((entry) => {
    if (this.#order.delete(entry)) this.#budget.refund(entry.codeUnits);
  });
  readonly #budget: Budget;

  constructor(readonly maximumCodeUnits = EVIDENCE_JSON_CACHE_CODE_UNITS) {
    this.#budget = new Budget(maximumCodeUnits);
  }

  get cachedCodeUnits(): number {
    return this.#budget.used;
  }

  holds(record: object): boolean {
    return this.#documents.has(record);
  }

  serialize(
    evidence: Evidence,
    offset: number,
    window: number,
  ): SerializedEvidenceJson {
    const steps = this.serializeSteps(evidence, offset, window);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  *serializeSteps(
    evidence: Evidence,
    offset: number,
    window: number,
  ): Generator<void, SerializedEvidenceJson> {
    const cacheable = isImmutableJsonSnapshot(evidence);
    if (cacheable) {
      const known = this.#documents.get(evidence);
      if (known !== undefined) {
        this.#order.delete(known.entry);
        this.#order.add(known.entry);
        return known.document;
      }
    }
    const from = Math.max(0, offset - WINDOW_MARGIN_CODE_UNITS);
    const to = offset + window + WINDOW_MARGIN_CODE_UNITS;
    const activeWindow = this.#windows.get(evidence);
    if (activeWindow !== undefined)
      return yield* activeWindow.readSteps(evidence, from, to);

    const document = yield* scanSerializedChunks(
      evidence,
      cacheable ? this.maximumCodeUnits : 0,
      from,
      to,
    );
    if (
      !cacheable ||
      this.#documents.has(evidence) ||
      this.#windows.has(evidence)
    )
      return document;
    if (document.whole) this.#remember(evidence, document);
    else {
      const previous = this.#windowOwner?.deref();
      if (previous !== undefined) this.#windows.delete(previous);
      this.#windows.set(
        evidence,
        new EvidenceJsonWindow(evidence, { from, to, document }),
      );
      this.#windowOwner = new WeakRef(evidence);
    }
    return document;
  }

  #remember(record: object, document: SerializedEvidenceJson): void {
    const charged = this.#budget.chargeEvicting(document.totalLength, () => {
      const oldest = this.#order.values().next().value;
      if (oldest === undefined) return undefined;
      this.#order.delete(oldest);
      this.#collected.unregister(oldest);
      const evicted = oldest.record.deref();
      if (evicted !== undefined) this.#documents.delete(evicted);
      return oldest.codeUnits;
    });
    if (!charged) return;
    const entry: CacheEntry = {
      record: new WeakRef(record),
      codeUnits: document.totalLength,
    };
    this.#documents.set(record, { document, entry });
    this.#order.add(entry);
    this.#collected.register(record, entry, entry);
  }
}

const sharedSerializations = new EvidenceJsonSerializationCache();

const locateChunk = (doc: SerializedEvidenceJson, index: number): number => {
  let low = 0;
  let high = doc.chunks.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (doc.starts[mid]! <= index) low = mid;
    else high = mid - 1;
  }
  return low;
};

const codeUnitAt = (doc: SerializedEvidenceJson, index: number): number => {
  const chunkIndex = locateChunk(doc, index);
  return doc.chunks[chunkIndex]!.charCodeAt(index - doc.starts[chunkIndex]!);
};

const sliceChunks = (
  doc: SerializedEvidenceJson,
  start: number,
  end: number,
): string => {
  if (end <= start) return "";
  const first = locateChunk(doc, start);
  const last = locateChunk(doc, end - 1);
  if (first === last) {
    const base = doc.starts[first]!;
    return doc.chunks[first]!.slice(start - base, end - base);
  }
  const parts: string[] = [];
  for (let index = first; index <= last; index += 1) {
    const chunk = doc.chunks[index]!;
    const base = doc.starts[index]!;
    const from = index === first ? start - base : 0;
    const to = index === last ? end - base : chunk.length;
    parts.push(chunk.slice(from, to));
  }
  return parts.join("");
};

const splitsPair = (doc: SerializedEvidenceJson, boundary: number): boolean =>
  boundary > 0 &&
  boundary < doc.totalLength &&
  isHighSurrogate(codeUnitAt(doc, boundary - 1)) &&
  isLowSurrogate(codeUnitAt(doc, boundary));

const budgetedPageEnd = (
  doc: SerializedEvidenceJson,
  offset: number,
  pageBytes: number,
): number => {
  const last = Math.min(
    doc.totalLength,
    offset + MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS,
  );
  if (offset === last) return offset;
  let end = offset;
  let remaining = pageBytes;
  let chunkIndex = locateChunk(doc, offset);
  let inChunk = offset - doc.starts[chunkIndex]!;
  while (end < last) {
    const chunk = doc.chunks[chunkIndex]!;
    const units = chunk.length - inChunk;
    if (units <= remaining && units <= last - end) {
      const text = inChunk === 0 ? chunk : chunk.slice(inChunk);
      const bytes = Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
      if (bytes <= remaining) {
        end += units;
        remaining -= bytes;
        chunkIndex += 1;
        inChunk = 0;
        continue;
      }
    }
    const chunkLimit = Math.min(chunk.length, inChunk + last - end);
    while (inChunk < chunkLimit) {
      const bytes = jsonStringCharacterByteLength(chunk, inChunk);
      const width = bytes === 4 ? 2 : 1;
      if (end + width > last || (bytes > remaining && end > offset)) return end;
      remaining -= bytes;
      end += width;
      inChunk += width;
    }
    chunkIndex += 1;
    inChunk = 0;
  }
  return end;
};

const pageEnd = (
  doc: SerializedEvidenceJson,
  offset: number,
  limit: number | undefined,
  pageBytes: number,
): number => {
  if (limit === undefined) return budgetedPageEnd(doc, offset, pageBytes);
  const end = Math.min(doc.totalLength, offset + limit);
  if (!splitsPair(doc, end)) return end;
  return end - 1 > offset ? end - 1 : end + 1;
};

const pageWindow = (view: EvidenceJsonViewRequest, pageBytes: number) =>
  view.limit ?? Math.min(pageBytes, MAXIMUM_EVIDENCE_JSON_PAGE_CODE_UNITS);

export const projectEvidenceJsonView = (
  parent: AnalysisViewParent,
  view: EvidenceJsonViewRequest,
  pageBytes: number,
  serializations: EvidenceJsonSerializationCache = sharedSerializations,
) => {
  if (parent.evidence === undefined)
    return invalidAnalysisView(
      "evidence-json pages a complete Evidence record; select a retained, inline or file Evidence source.",
      "kind",
    );
  const doc = serializations.serialize(
    parent.evidence,
    view.offset,
    pageWindow(view, pageBytes),
  );
  return projectEvidenceJsonDocument(parent, view, pageBytes, doc);
};

export function* prepareEvidenceJsonProjector(
  evidence: Evidence,
  view: EvidenceJsonViewRequest,
  pageBytes: number,
) {
  const doc = yield* sharedSerializations.serializeSteps(
    evidence,
    view.offset,
    pageWindow(view, pageBytes),
  );
  return (parent: AnalysisViewParent, bytes: number) =>
    projectEvidenceJsonDocument(parent, view, bytes, doc);
}

const projectEvidenceJsonDocument = (
  parent: AnalysisViewParent,
  view: EvidenceJsonViewRequest,
  pageBytes: number,
  doc: SerializedEvidenceJson,
) => {
  const start = Math.min(view.offset, doc.totalLength);
  if (splitsPair(doc, start))
    return invalidAnalysisView(
      "Evidence JSON offset splits a UTF-16 surrogate pair.",
      "offset",
    );
  const end = pageEnd(doc, start, view.limit, pageBytes);
  return ok({
    kind: "evidence-json" as const,
    view,
    ...viewParentIdentity(parent, parent.operation),
    artifact: parent.artifact ?? null,
    text: sliceChunks(doc, start, end),
    coverage: pageViewCoverage(view.offset, end - start, doc.totalLength),
    limitations: [
      "Pages are UTF-16 code unit ranges of the parent Evidence JSON text, not parsed records; join every page in offset order before parsing. Prefer the producer's own views to select facts.",
    ],
    unknowns: [] as string[],
  });
};

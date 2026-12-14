import { sha256Hex } from "../../kernel/sha256Hex.js";
import { ellipsisExcerpt } from "../../domain/excerpt.js";
import {
  NATIVE_BUILD_PROVENANCE_FINDINGS,
  MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS,
  type NativeBuildProvenanceFinding,
  type NativeBuildProvenanceSource,
  type NativeBuildProvenanceSourceStatus,
} from "../../domain/native/nativeBuildProvenance.js";

export type ProvenanceFinding = NativeBuildProvenanceFinding;
export type ProvenanceStatus = NativeBuildProvenanceSourceStatus;
/** Half-open file range [start, end). */
export type FileRange = readonly [number, number];

/** Long observed text keeps its start; "…" (counted in the limit) marks the cut. */
const clip = (text: string): string =>
  text.length <= MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS
    ? text
    : ellipsisExcerpt(text, MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS - 1);

/**
 * Identity of the full observed text. Two long values that share a clipped
 * prefix stay distinct; the key stays bounded however long the text is.
 */
const identity = (text: string): string =>
  text.length <= MAX_NATIVE_BUILD_PROVENANCE_VALUE_CHARS
    ? `=${text}`
    : `#${sha256Hex(text, "latin1")}`;

/**
 * Counts identical findings instead of repeating them and keeps the first
 * location. Retained state is bounded by the collection bound: only kept rows
 * are indexed, and findings past the bound are counted, not remembered.
 */
export class ProvenanceFindingSink {
  constructor(
    readonly maxFindings: number = NATIVE_BUILD_PROVENANCE_FINDINGS.default_value,
  ) {}

  readonly rows: ProvenanceFinding[] = [];
  omitted = 0;
  readonly #index = new Map<string, ProvenanceFinding>();

  add(finding: Omit<ProvenanceFinding, "occurrences">): void {
    const key = JSON.stringify([
      finding.kind,
      finding.source,
      finding.name,
      finding.version === null ? null : identity(finding.version),
      identity(finding.value),
      finding.basis,
    ]);
    const existing = this.#index.get(key);
    if (existing !== undefined) {
      existing.occurrences += 1;
      return;
    }
    if (this.rows.length >= this.maxFindings) {
      this.omitted += 1;
      return;
    }
    const row: ProvenanceFinding = {
      ...finding,
      version: finding.version === null ? null : clip(finding.version),
      value: clip(finding.value),
      occurrences: 1,
    };
    this.#index.set(key, row);
    this.rows.push(row);
  }
}

export const provenanceStatus = (
  source: NativeBuildProvenanceSource,
  status: ProvenanceStatus["status"],
  note: string | null = null,
): ProvenanceStatus => ({ source, status, note });

export const latin1Bytes = (text: string): number =>
  Buffer.byteLength(text, "latin1");

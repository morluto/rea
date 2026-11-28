import { ellipsisExcerpt } from "../../domain/excerpt.js";
import {
  MAX_NATIVE_BUILD_PROVENANCE_FINDINGS,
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

/** Counts identical findings instead of repeating them; keeps the first location. */
export class ProvenanceFindingSink {
  readonly rows: ProvenanceFinding[] = [];
  omitted = 0;
  readonly #index = new Map<string, ProvenanceFinding>();
  readonly #omittedKeys = new Set<string>();

  add(finding: Omit<ProvenanceFinding, "occurrences">): void {
    const value = clip(finding.value);
    const key = JSON.stringify([
      finding.kind,
      finding.source,
      finding.name,
      finding.version,
      value,
      finding.basis,
    ]);
    const existing = this.#index.get(key);
    if (existing !== undefined) {
      existing.occurrences += 1;
      return;
    }
    if (this.rows.length >= MAX_NATIVE_BUILD_PROVENANCE_FINDINGS) {
      if (!this.#omittedKeys.has(key)) {
        this.#omittedKeys.add(key);
        this.omitted += 1;
      }
      return;
    }
    const row: ProvenanceFinding = { ...finding, value, occurrences: 1 };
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

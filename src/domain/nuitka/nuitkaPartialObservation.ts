/** Closed Nuitka partial observation retained when parsing or extraction
 * verification stops before completion.
 *
 * The variant keeps confirmed prefix facts explicit instead of downgrading
 * Nuitka evidence to arbitrary JSON; rows are entry-scoped because the
 * producing reader resolves member identity, not occurrence identity.
 */
import type { ParseFailureKind } from "../parseFailure.js";
import type { NuitkaMemberCheckFact } from "./nuitkaFacts.js";

export interface NuitkaPartialMemberFact {
  readonly entry_index: number;
  readonly source_name: string;
  readonly source_name_hex: string;
  readonly encoding: "utf-8" | "windows-utf16le" | "unknown";
  readonly executable: boolean | null;
  readonly symlink: boolean | null;
  readonly link_target: string | null;
  readonly declared_size: number;
  readonly checksum_declared: boolean;
  readonly crc32: number | null;
  readonly content_origin:
    | "toc-body"
    | "kax-stream"
    | "kay-stream"
    | "kay-per-file";
  readonly relative_offset: number | null;
}

export interface NuitkaPartialObservation {
  readonly kind: "nuitka-partial-observation";
  readonly phase: "inventory" | "extraction";
  readonly layout_family: "kax-kay-stream" | "toc" | null;
  readonly confirmed_range: {
    readonly offset: number;
    readonly length: number;
  } | null;
  readonly parsed_member_count: number;
  /** Bounded member facts; past the bound only the count, range and a
   * truncation limitation remain. */
  readonly member_facts: readonly NuitkaPartialMemberFact[];
  /** Extraction phase only: selected members that finished matched/not-declared. */
  readonly completed_member_checks: readonly NuitkaMemberCheckFact[];
  /** Extraction phase only: members whose CRC expectation disagreed. */
  readonly mismatches: readonly {
    readonly occurrence_id: string;
    readonly expected_crc32: string;
    readonly observed_crc32: string;
  }[];
  readonly stopped_at: {
    readonly entry_index: number | null;
    readonly offset: number | null;
    readonly reason: ParseFailureKind | "integrity" | "cancelled";
  };
  readonly coverage: "unknown";
  readonly limitations: readonly string[];
}

import { setImmediate } from "node:timers/promises";

import {
  assertArtifactReadActive,
  readAdmittedRange,
  type StableArtifactHandle,
} from "../../resources/index.js";
import type { FileMappingIndex } from "../../domain/binaryContainer.js";
import type {
  InspectPeUnwindRangesInput,
  PeUnwindEntry,
} from "../../domain/native/peUnwindRanges.js";

const READ_WINDOW_BYTES = 65536;
const YIELD_EVERY = 4096;
const RVA_SPACE_BYTES = 2 ** 32;

export const KIND_PRIMARY = 0;
export const KIND_CHAINED = 1;
export const KIND_UNKNOWN = 2;
const KINDS = ["primary", "chained", "unknown"] as const;

type Issue = PeUnwindEntry["issues"][number];

const ISSUES = [
  "empty_range",
  "unsorted",
  "overlaps_previous",
  "unwind_unmapped",
  "unwind_version_unknown",
  "unwind_codes_unmapped",
  "chain_parent_missing",
  "chain_parent_mismatch",
  "chain_cycle",
  "unwind_form_unknown",
  "range_overflow",
] as const satisfies readonly Issue[];

export const issueBit = (issue: Issue): number => 1 << ISSUES.indexOf(issue);

export interface UnwindSource {
  readonly base: bigint;
  readonly lookup: FileMappingIndex;
  readonly read: (offset: number, length: number) => Promise<Buffer | null>;
}

export const unwindFileOffset = (
  { base, lookup }: Pick<UnwindSource, "base" | "lookup">,
  rva: number,
  bytes: number,
): number | undefined =>
  rva === 0 ? undefined : lookup.tryOffset(base + BigInt(rva), bytes);

export interface UnwindEntries {
  readonly count: number;
  readonly kind: Uint8Array;
  readonly issues: Uint16Array;
  readonly entryAt: (index: number) => PeUnwindEntry;
}

export const windowedReader = (
  handle: StableArtifactHandle,
): UnwindSource["read"] => {
  let windowStart = -1;
  let window: Buffer = Buffer.alloc(0);
  return async (offset, length) => {
    if (offset < 0 || offset + length > handle.size) return null;
    if (
      windowStart < 0 ||
      offset < windowStart ||
      offset + length > windowStart + window.length
    ) {
      window = await readAdmittedRange(
        "PE unwind",
        handle,
        offset,
        Math.min(Math.max(READ_WINDOW_BYTES, length), handle.size - offset),
      );
      windowStart = offset;
    }
    return window.subarray(offset - windowStart, offset - windowStart + length);
  };
};

export const yieldBetweenEntries = async (
  index: number,
  signal: AbortSignal | undefined,
): Promise<void> => {
  if (index % YIELD_EVERY !== 0 || index === 0) return;
  await setImmediate();
  assertArtifactReadActive(signal);
};

export const rangeIssues = (
  { begin, end }: { readonly begin: number; readonly end: number },
  previous: { readonly begin: number; readonly end: number } | undefined,
): number => {
  let issues = end <= begin ? issueBit("empty_range") : 0;
  if (end > RVA_SPACE_BYTES) issues |= issueBit("range_overflow");
  if (previous === undefined) return issues;
  if (begin < previous.begin) issues |= issueBit("unsorted");
  if (begin < previous.end && end > previous.begin)
    issues |= issueBit("overlaps_previous");
  return issues;
};

export const entriesByUnwindTarget = (
  unwind: Uint32Array,
  mask: number,
): Uint32Array => {
  const order = Uint32Array.from(unwind, (_, index) => index);
  const target = (index: number): number => (unwind[index]! & mask) >>> 0;
  return order.sort(
    (left, right) => target(left) - target(right) || left - right,
  );
};

export const entryState = (
  { kind, issues }: Pick<UnwindEntries, "kind" | "issues">,
  index: number,
): Pick<PeUnwindEntry, "kind" | "issues"> => ({
  kind: KINDS[kind[index]!]!,
  issues: ISSUES.filter((issue) => (issues[index]! & issueBit(issue)) !== 0),
});

const selected = (
  entries: UnwindEntries,
  index: number,
  kind: InspectPeUnwindRangesInput["kind"],
): boolean =>
  kind === "all" ||
  (kind === "issues"
    ? entries.issues[index] !== 0
    : entries.kind[index] ===
      (kind === "primary" ? KIND_PRIMARY : KIND_CHAINED));

export const countAndPage = (
  table: UnwindEntries,
  input: InspectPeUnwindRangesInput,
) => {
  let primary = 0;
  let chained = 0;
  let unknown = 0;
  let withIssues = 0;
  let total = 0;
  const entries: PeUnwindEntry[] = [];
  for (let index = 0; index < table.count; index++) {
    const kind = table.kind[index]!;
    if (kind === KIND_PRIMARY) primary++;
    else if (kind === KIND_CHAINED) chained++;
    else unknown++;
    if (table.issues[index] !== 0) withIssues++;
    if (!selected(table, index, input.kind)) continue;
    if (total >= input.offset && entries.length < input.limit)
      entries.push(table.entryAt(index));
    total++;
  }
  return { primary, chained, unknown, withIssues, total, entries };
};

import type {
  ParsedSvdBitfieldCatalog,
  SvdAddressBinding,
  SvdBitfieldSpec,
} from "./firmwareSvdBitfieldTypes.js";
import { maskRange64 } from "./firmwareSvdValueParsers.js";

export const sortStringsByCodePoint = (values: Iterable<string>): string[] =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export const bindingCandidates = (
  binding: SvdAddressBinding,
): readonly string[] =>
  binding.ambiguous
    ? binding.candidates
    : [`${binding.spec.peripheralName}.${binding.spec.registerName}`];

type CatalogEntry = NonNullable<
  ReturnType<ParsedSvdBitfieldCatalog["byAddress"]["get"]>
>;

export const mergeHitCandidates = (
  hits: readonly { readonly entry: CatalogEntry }[],
): readonly string[] => {
  if (hits.length === 1 && hits[0]!.entry.ambiguous) {
    return hits[0]!.entry.candidates;
  }
  const candidateSet = new Set<string>();
  for (const h of hits) {
    if (h.entry.ambiguous) {
      for (const c of h.entry.candidates) candidateSet.add(c);
    } else {
      candidateSet.add(
        `${h.entry.spec.peripheralName}.${h.entry.spec.registerName}`,
      );
    }
  }
  return sortStringsByCodePoint(candidateSet);
};

export interface IndexedBitfield {
  readonly index: number;
  readonly spec: SvdBitfieldSpec;
  readonly mask: bigint;
  readonly fullMask: bigint;
}

export interface IndexedFieldBuckets {
  readonly byBit: readonly (readonly IndexedBitfield[])[];
  readonly nonReadOnlyMask: bigint;
}

export interface StepCounter {
  steps: number;
}

const bucketCache = new WeakMap<
  readonly SvdBitfieldSpec[],
  IndexedFieldBuckets
>();

export function* getIndexedFieldBucketsSteps(
  fields: readonly SvdBitfieldSpec[],
  counter: StepCounter,
): Generator<"step", IndexedFieldBuckets, void> {
  const cached = bucketCache.get(fields);
  if (cached !== undefined) return cached;

  const byBit: IndexedBitfield[][] = Array.from({ length: 64 }, () => []);
  let nonReadOnlyMask = 0n;
  for (let i = 0; i < fields.length; i += 1) {
    if ((++counter.steps & 0x3ff) === 0) yield "step";
    const spec = fields[i]!;
    const mask = maskRange64(spec.lsb, spec.msb);
    const fullMask = (1n << BigInt(spec.msb - spec.lsb + 1)) - 1n;
    if (spec.access !== "read-only") nonReadOnlyMask |= mask;
    const entry: IndexedBitfield = { index: i, spec, mask, fullMask };
    const hi = Math.min(63, spec.msb);
    for (let b = spec.lsb; b <= hi; b += 1) {
      byBit[b]!.push(entry);
    }
  }
  const built: IndexedFieldBuckets = { byBit, nonReadOnlyMask };
  bucketCache.set(fields, built);
  return built;
}

export function* collectOverlappingFieldsSteps(
  buckets: IndexedFieldBuckets,
  activeMask: bigint,
  counter: StepCounter,
): Generator<"step", readonly IndexedBitfield[], void> {
  if (activeMask === 0n) return [];
  if ((activeMask & (activeMask - 1n)) === 0n) {
    let bit = 0;
    let rem = activeMask;
    while (rem > 1n && bit < 63) {
      rem >>= 1n;
      bit += 1;
    }
    return buckets.byBit[bit] ?? [];
  }
  const seen = new Set<number>();
  const matched: IndexedBitfield[] = [];
  for (let bit = 0; bit < 64; bit += 1) {
    if (((activeMask >> BigInt(bit)) & 1n) === 0n) continue;
    for (const item of buckets.byBit[bit]!) {
      if ((++counter.steps & 0x3ff) === 0) yield "step";
      if (!seen.has(item.index)) {
        seen.add(item.index);
        matched.push(item);
      }
    }
  }
  matched.sort((a, b) => a.index - b.index);
  return matched;
}

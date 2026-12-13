import { z } from "zod";
import { Budget } from "../budget.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  BoardDeviceAttachment,
  BoardMemoryWindow,
} from "./boardPeripheralProfile.js";
import type { Devicetree } from "./devicetree.js";
import { err, ok, type Result } from "../result.js";
import { decodeLimit, malformedInput } from "../parseFailure.js";
import { MAX_SVD_XML_CHARS } from "./firmwareMmio.js";
import { SVD_PARAMETER_BUDGETS } from "./firmwareSvdBudgets.js";
import type { SvdRegisterAccess } from "./firmwareSvdDim.js";
import {
  parseSvdPeripheralMap,
  type SvdPeripheralBlock,
  type SvdPeripheralParseError,
} from "./firmwareSvdPeripherals.js";

export const CUSTOM_HARDWARE_SOURCES = [
  "devicetree",
  "cmsis_svd",
  "explicit",
] as const;
export type CustomHardwareSource = (typeof CUSTOM_HARDWARE_SOURCES)[number];

export interface CustomPeripheralRegister {
  readonly offset: bigint;
  readonly mnemonic: string;
  readonly name: string;
  readonly sizeBytes?: number;
  readonly access?: SvdRegisterAccess | null;
}

export interface CustomPeripheralAddressBlock {
  readonly offset: bigint;
  readonly sizeBytes: number;
}

export interface CustomPeripheralWindow {
  readonly name: string;
  readonly controllerId?: string | null;
  readonly baseAddress: string;
  readonly baseAddressValue: bigint;
  readonly sizeBytes: number;
  readonly addressBlocks?: readonly CustomPeripheralAddressBlock[];
  readonly bus: string | null;
  readonly compatible: readonly string[];
  readonly status: string | null;
  readonly registers: readonly CustomPeripheralRegister[];
}

export interface CustomDeviceControllerBinding {
  readonly deviceId: string;
  readonly controllerId: string;
}

export interface CustomHardwareProfile {
  readonly id: string;
  readonly sourceKind: CustomHardwareSource;
  readonly sourceSha256: string | null;
  readonly model: string | null;
  readonly memory: readonly BoardMemoryWindow[];
  readonly peripherals: readonly CustomPeripheralWindow[];
  readonly devices: readonly BoardDeviceAttachment[];
  readonly deviceBindings?: readonly CustomDeviceControllerBinding[];
  readonly limitations: readonly string[];
}

const customPeripheralRegisterSchema = z.strictObject({
  offset: z.bigint().nonnegative(),
  mnemonic: z.string().min(1),
  name: z.string().min(1),
  sizeBytes: z.number().int().positive().optional(),
  access: z
    .enum([
      "read-only",
      "write-only",
      "read-write",
      "writeOnce",
      "read-writeOnce",
    ])
    .nullable()
    .optional(),
});

const customPeripheralAddressBlockSchema = z.strictObject({
  offset: z.bigint().nonnegative(),
  sizeBytes: z.number().int().positive(),
});

const customPeripheralWindowSchema = z.strictObject({
  name: z.string().min(1),
  controllerId: z.string().nullable().optional(),
  baseAddress: z.string(),
  baseAddressValue: z.bigint().nonnegative(),
  sizeBytes: z.number().int().positive(),
  addressBlocks: z.array(customPeripheralAddressBlockSchema).optional(),
  bus: z.string().nullable(),
  compatible: z.array(z.string()),
  status: z.string().nullable(),
  registers: z.array(customPeripheralRegisterSchema),
});

export const customHardwareProfileSchema = z.strictObject({
  id: z.string().min(1),
  sourceKind: z.enum(CUSTOM_HARDWARE_SOURCES),
  sourceSha256: z.string().nullable(),
  model: z.string().nullable(),
  memory: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      kind: z.enum([
        "code",
        "sram",
        "peripheral_mmio",
        "external_device",
        "system_control",
        "reserved",
      ]),
      baseAddress: z.string(),
      baseAddressValue: z.bigint(),
      sizeBytes: z.number().int().positive(),
      evidence: z.string(),
    }),
  ),
  peripherals: z.array(customPeripheralWindowSchema),
  devices: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      kind: z.enum(["listed_resource", "bsp_option"]),
      peripheralName: z.string().nullable(),
      role: z.string(),
      kconfigDefault: z.boolean().nullable(),
      pins: z.array(z.string()),
      evidence: z.string(),
      uncertainty: z.string().optional(),
      partNames: z.array(z.string()).optional(),
    }),
  ),
  deviceBindings: z
    .array(
      z.strictObject({
        deviceId: z.string().min(1),
        controllerId: z.string().min(1),
      }),
    )
    .optional(),
  limitations: z.array(z.string()),
});

export type CustomPeripheralLookupResult =
  | {
      readonly kind: "matched";
      readonly peripheral: CustomPeripheralWindow;
      readonly register: CustomPeripheralRegister | null;
      readonly ambiguousRegisters?: readonly CustomPeripheralRegister[];
    }
  | {
      readonly kind: "ambiguous";
      readonly baseAddress: string;
      readonly baseAddressValue: bigint;
      readonly candidates: readonly CustomPeripheralWindow[];
    };

const ambiguousCandidateLabelCache = new WeakMap<
  readonly CustomPeripheralWindow[],
  readonly string[]
>();

export const formatAmbiguousPeripheralCandidates = (
  candidates: readonly CustomPeripheralWindow[],
): readonly string[] => {
  const cached = ambiguousCandidateLabelCache.get(candidates);
  if (cached !== undefined) return cached;
  const nameCounts = new Map<string, number>();
  const nameBusCounts = new Map<string, number>();
  for (const item of candidates) {
    nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
    const nameBusKey = `${item.name}\u0000${item.bus ?? ""}`;
    nameBusCounts.set(nameBusKey, (nameBusCounts.get(nameBusKey) ?? 0) + 1);
  }
  const formatted = candidates
    .map((item) => {
      if ((nameCounts.get(item.name) ?? 0) <= 1) return item.name;
      const nameBusKey = `${item.name}\u0000${item.bus ?? ""}`;
      if ((nameBusCounts.get(nameBusKey) ?? 0) <= 1 && item.bus !== null) {
        return `${item.name} (${item.bus})`;
      }
      if (item.controllerId && item.controllerId !== item.name) {
        return `${item.name} (${item.controllerId})`;
      }
      return item.bus !== null ? `${item.name} (${item.bus})` : item.name;
    })
    .sort();
  ambiguousCandidateLabelCache.set(candidates, formatted);
  return formatted;
};

type CustomRegisterAccessKind = "read" | "write" | "read_write" | "unknown";

interface IndexedRegisterSpan {
  readonly start: bigint;
  readonly end: bigint;
  prefixMaxEnd: bigint;
  readonly order: number;
  readonly register: CustomPeripheralRegister;
}

const CUSTOM_ADDR_SPACE_END = 0x1_0000_0000_0000_0000n;
// not-an-allowance: bounded memoization table evicted on overflow
const CUSTOM_MATCH_CACHE_CAPACITY = 4096;
// not-an-allowance: bounds total retained candidate references across windowCache entries
const CUSTOM_MATCH_CACHE_MAX_REF_WEIGHT = 16_384;
// not-an-allowance: bounded constant-overlap span cache for alternating dense-overlap queries
const CUSTOM_SPAN_CACHE_CAPACITY = 64;

interface PrecomputedRegisterSelection {
  readonly defaultSelection: ResolvedCustomRegisterSelection;
  readonly readSelection: ResolvedCustomRegisterSelection;
  readonly writeSelection: ResolvedCustomRegisterSelection;
  readonly refWeight: number;
}

interface CachedContainingRegisterSpan {
  readonly start: bigint;
  readonly end: bigint;
  readonly selection: PrecomputedRegisterSelection;
}

interface CachedPeripheralRegisterIndex {
  readonly exact: ReadonlyMap<string, readonly CustomPeripheralRegister[]>;
  readonly exactSelections: Map<string, PrecomputedRegisterSelection>;
  readonly spans: readonly IndexedRegisterSpan[];
  readonly containingSpanCache: CachedContainingRegisterSpan[];
  containingSpanRefWeight: number;
  readonly maxContainingSpanRefWeight: number;
}

interface ResolvedCustomRegisterSelection {
  readonly register: CustomPeripheralRegister | null;
  readonly ambiguousRegisters?: readonly CustomPeripheralRegister[];
}

const EMPTY_REGISTER_SELECTION: ResolvedCustomRegisterSelection = {
  register: null,
};
const EMPTY_PRECOMPUTED_SELECTION: PrecomputedRegisterSelection = {
  defaultSelection: EMPTY_REGISTER_SELECTION,
  readSelection: EMPTY_REGISTER_SELECTION,
  writeSelection: EMPTY_REGISTER_SELECTION,
  refWeight: 1,
};

const registerCompatibleWithAccess = (
  register: CustomPeripheralRegister,
  accessKind: CustomRegisterAccessKind,
): boolean => {
  const acc = register.access ?? null;
  if (accessKind === "read") {
    return acc !== "write-only" && acc !== "writeOnce";
  }
  if (accessKind === "write") {
    return acc !== "read-only";
  }
  return true;
};

const precomputeRegisterSelection = (
  candidates: readonly CustomPeripheralRegister[],
): PrecomputedRegisterSelection => {
  if (candidates.length === 0) return EMPTY_PRECOMPUTED_SELECTION;
  if (candidates.length === 1) {
    const single: ResolvedCustomRegisterSelection = {
      register: candidates[0]!,
    };
    return {
      defaultSelection: single,
      readSelection: single,
      writeSelection: single,
      refWeight: 1,
    };
  }
  const distinctByName = new Map<string, CustomPeripheralRegister>();
  for (const reg of candidates) {
    const key = `${reg.offset.toString(16)}\u0000${reg.mnemonic}\u0000${reg.access ?? ""}`;
    if (!distinctByName.has(key)) distinctByName.set(key, reg);
  }
  const unique = Array.from(distinctByName.values());
  if (unique.length === 1) {
    const single: ResolvedCustomRegisterSelection = { register: unique[0]! };
    return {
      defaultSelection: single,
      readSelection: single,
      writeSelection: single,
      refWeight: 1,
    };
  }
  const defaultSelection: ResolvedCustomRegisterSelection = {
    register: null,
    ambiguousRegisters: unique,
  };
  const readMatching: CustomPeripheralRegister[] = [];
  const writeMatching: CustomPeripheralRegister[] = [];
  for (const reg of unique) {
    if (registerCompatibleWithAccess(reg, "read")) readMatching.push(reg);
    if (registerCompatibleWithAccess(reg, "write")) writeMatching.push(reg);
  }
  const readSelection: ResolvedCustomRegisterSelection =
    readMatching.length === 1
      ? { register: readMatching[0]! }
      : readMatching.length > 1 && readMatching.length < unique.length
        ? { register: null, ambiguousRegisters: readMatching }
        : defaultSelection;
  const writeSelection: ResolvedCustomRegisterSelection =
    writeMatching.length === 1
      ? { register: writeMatching[0]! }
      : writeMatching.length > 1 && writeMatching.length < unique.length
        ? { register: null, ambiguousRegisters: writeMatching }
        : defaultSelection;
  const refWeight =
    1 +
    unique.length +
    (readSelection !== defaultSelection
      ? (readSelection.ambiguousRegisters?.length ?? 0)
      : 0) +
    (writeSelection !== defaultSelection
      ? (writeSelection.ambiguousRegisters?.length ?? 0)
      : 0);
  return {
    defaultSelection,
    readSelection,
    writeSelection,
    refWeight,
  };
};

const pickRegisterSelection = (
  precomputed: PrecomputedRegisterSelection,
  accessKind?: CustomRegisterAccessKind,
): ResolvedCustomRegisterSelection => {
  if (accessKind === "read") return precomputed.readSelection;
  if (accessKind === "write") return precomputed.writeSelection;
  return precomputed.defaultSelection;
};

const peripheralRegisterIndexCache = new WeakMap<
  CustomPeripheralWindow,
  CachedPeripheralRegisterIndex
>();

const indexedPeripheralRegisters = (
  peripheral: CustomPeripheralWindow,
): CachedPeripheralRegisterIndex => {
  const cached = peripheralRegisterIndexCache.get(peripheral);
  if (cached !== undefined) return cached;
  const exact = new Map<string, CustomPeripheralRegister[]>();
  const spans: IndexedRegisterSpan[] = [];
  for (let order = 0; order < peripheral.registers.length; order += 1) {
    const entry = peripheral.registers[order]!;
    const key = entry.offset.toString(16);
    const bucket = exact.get(key);
    if (bucket !== undefined) {
      bucket.push(entry);
    } else {
      exact.set(key, [entry]);
    }
    const width = BigInt(entry.sizeBytes ?? 4);
    spans.push({
      start: entry.offset,
      end: entry.offset + width,
      prefixMaxEnd: 0n,
      order,
      register: entry,
    });
  }
  spans.sort((a, b) =>
    a.start !== b.start ? (a.start < b.start ? -1 : 1) : a.order - b.order,
  );
  let maxEnd = 0n;
  for (const span of spans) {
    if (span.end > maxEnd) maxEnd = span.end;
    span.prefixMaxEnd = maxEnd;
  }
  const built: CachedPeripheralRegisterIndex = {
    exact,
    exactSelections: new Map(),
    spans,
    containingSpanCache: [],
    containingSpanRefWeight: 0,
    maxContainingSpanRefWeight: Math.max(
      CUSTOM_MATCH_CACHE_MAX_REF_WEIGHT,
      peripheral.registers.length * 4,
    ),
  };
  peripheralRegisterIndexCache.set(peripheral, built);
  return built;
};

const selectExactPeripheralRegister = (
  index: CachedPeripheralRegisterIndex,
  offsetKey: string,
  accessKind?: CustomRegisterAccessKind,
): ResolvedCustomRegisterSelection => {
  let precomputed = index.exactSelections.get(offsetKey);
  if (precomputed === undefined) {
    const exactHits = index.exact.get(offsetKey);
    if (exactHits === undefined || exactHits.length === 0) {
      return EMPTY_REGISTER_SELECTION;
    }
    precomputed = precomputeRegisterSelection(exactHits);
    index.exactSelections.set(offsetKey, precomputed);
  }
  return pickRegisterSelection(precomputed, accessKind);
};

const rememberContainingRegisterSpan = (
  index: CachedPeripheralRegisterIndex,
  start: bigint,
  end: bigint,
  selection: PrecomputedRegisterSelection,
): void => {
  if (end <= start) return;
  while (
    index.containingSpanCache.length >= CUSTOM_SPAN_CACHE_CAPACITY ||
    (index.containingSpanCache.length > 0 &&
      index.containingSpanRefWeight + selection.refWeight >
        index.maxContainingSpanRefWeight)
  ) {
    const evicted = index.containingSpanCache.shift();
    if (evicted !== undefined) {
      index.containingSpanRefWeight -= evicted.selection.refWeight;
    }
  }
  index.containingSpanCache.push({ start, end, selection });
  index.containingSpanRefWeight += selection.refWeight;
};

const resolveCustomPeripheralRegisterAtByte = (
  peripheral: CustomPeripheralWindow,
  byteOffset: bigint,
  accessKind?: CustomRegisterAccessKind,
): ResolvedCustomRegisterSelection => {
  const index = indexedPeripheralRegisters(peripheral);
  const offsetKey = byteOffset.toString(16);
  const exactHits = index.exact.get(offsetKey);
  if (exactHits !== undefined && exactHits.length > 0) {
    return selectExactPeripheralRegister(index, offsetKey, accessKind);
  }
  const { spans } = index;
  if (spans.length === 0) return EMPTY_REGISTER_SELECTION;
  for (let i = index.containingSpanCache.length - 1; i >= 0; i -= 1) {
    const cached = index.containingSpanCache[i]!;
    if (byteOffset >= cached.start && byteOffset < cached.end) {
      return pickRegisterSelection(cached.selection, accessKind);
    }
  }
  let lo = 0;
  let hi = spans.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid]!.start <= byteOffset) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let spanStart = 0n;
  let spanEnd =
    candidateIdx + 1 < spans.length
      ? spans[candidateIdx + 1]!.start
      : CUSTOM_ADDR_SPACE_END;
  const covering: IndexedRegisterSpan[] = [];
  for (let i = candidateIdx; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.prefixMaxEnd <= byteOffset) {
      if (span.prefixMaxEnd > spanStart) spanStart = span.prefixMaxEnd;
      break;
    }
    if (byteOffset < span.end) {
      if (span.start > spanStart) spanStart = span.start;
      if (span.end < spanEnd) spanEnd = span.end;
      covering.push(span);
    } else if (span.end > spanStart) {
      spanStart = span.end;
    }
  }
  if (covering.length === 0) {
    rememberContainingRegisterSpan(
      index,
      spanStart,
      spanEnd,
      EMPTY_PRECOMPUTED_SELECTION,
    );
    return EMPTY_REGISTER_SELECTION;
  }
  covering.sort((a, b) => a.order - b.order);
  const precomputed = precomputeRegisterSelection(
    covering.map((span) => span.register),
  );
  rememberContainingRegisterSpan(index, spanStart, spanEnd, precomputed);
  return pickRegisterSelection(precomputed, accessKind);
};

interface IndexedCustomInterval {
  readonly start: bigint;
  readonly end: bigint;
  prefixMaxEnd: bigint;
  readonly sizeBytes: number;
  readonly peripheralOrder: number;
  readonly peripheral: CustomPeripheralWindow;
}

type ResolvedWindowSpanMatch =
  | { readonly kind: "none" }
  | { readonly kind: "matched"; readonly peripheral: CustomPeripheralWindow }
  | {
      readonly kind: "ambiguous";
      readonly result: Extract<
        CustomPeripheralLookupResult,
        { readonly kind: "ambiguous" }
      >;
    };

interface CachedConstantSpan {
  readonly start: bigint;
  readonly end: bigint;
  readonly match: ResolvedWindowSpanMatch;
}

interface CachedCustomProfileIndex {
  readonly intervals: readonly IndexedCustomInterval[];
  readonly windowCache: Map<bigint, ResolvedWindowSpanMatch>;
  // not-an-allowance: tracks retained candidate slots in windowCache so overlapping lookups stay memory-bounded
  cachedRefWeight: number;
  // not-an-allowance: small ring buffer of dense constant-overlap spans to turn repeated overlapping scans into O(1)
  readonly spanCache: CachedConstantSpan[];
}

const customProfileIndexCache = new WeakMap<
  CustomHardwareProfile,
  CachedCustomProfileIndex
>();

const buildCustomProfileIndex = (
  profile: CustomHardwareProfile,
): CachedCustomProfileIndex => {
  const cached = customProfileIndexCache.get(profile);
  if (cached !== undefined) return cached;

  const intervals: IndexedCustomInterval[] = [];
  for (let order = 0; order < profile.peripherals.length; order += 1) {
    const peripheral = profile.peripherals[order]!;
    if (peripheral.addressBlocks !== undefined) {
      const outerEnd =
        peripheral.baseAddressValue + BigInt(peripheral.sizeBytes);
      for (const block of peripheral.addressBlocks) {
        if (block.sizeBytes <= 0) continue;
        const start = peripheral.baseAddressValue + block.offset;
        if (start >= outerEnd) continue;
        const rawEnd = start + BigInt(block.sizeBytes);
        const end = rawEnd < outerEnd ? rawEnd : outerEnd;
        if (end <= start) continue;
        intervals.push({
          start,
          end,
          prefixMaxEnd: 0n,
          sizeBytes: block.sizeBytes,
          peripheralOrder: order,
          peripheral,
        });
      }
      continue;
    }
    if (peripheral.sizeBytes <= 0) continue;
    intervals.push({
      start: peripheral.baseAddressValue,
      end: peripheral.baseAddressValue + BigInt(peripheral.sizeBytes),
      prefixMaxEnd: 0n,
      sizeBytes: peripheral.sizeBytes,
      peripheralOrder: order,
      peripheral,
    });
  }
  intervals.sort((a, b) => {
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    if (a.peripheralOrder !== b.peripheralOrder) {
      return a.peripheralOrder - b.peripheralOrder;
    }
    return a.end < b.end ? -1 : a.end > b.end ? 1 : 0;
  });
  let runningMaxEnd = 0n;
  for (const item of intervals) {
    if (item.end > runningMaxEnd) runningMaxEnd = item.end;
    item.prefixMaxEnd = runningMaxEnd;
  }
  const built: CachedCustomProfileIndex = {
    intervals,
    windowCache: new Map(),
    cachedRefWeight: 0,
    spanCache: [],
  };
  customProfileIndexCache.set(profile, built);
  return built;
};

const materializeWindowMatch = (
  address: bigint,
  match: ResolvedWindowSpanMatch,
  matchContainingRegister: boolean,
  accessKind?: CustomRegisterAccessKind,
): CustomPeripheralLookupResult | null => {
  if (match.kind === "none") return null;
  if (match.kind === "ambiguous") return match.result;
  const offset = address - match.peripheral.baseAddressValue;
  const resolved: ResolvedCustomRegisterSelection = matchContainingRegister
    ? resolveCustomPeripheralRegisterAtByte(
        match.peripheral,
        offset,
        accessKind,
      )
    : selectExactPeripheralRegister(
        indexedPeripheralRegisters(match.peripheral),
        offset.toString(16),
        accessKind,
      );
  return {
    kind: "matched",
    peripheral: match.peripheral,
    register: resolved.register,
    ...(resolved.ambiguousRegisters === undefined
      ? {}
      : { ambiguousRegisters: resolved.ambiguousRegisters }),
  };
};

const rememberWindowMatch = (
  index: CachedCustomProfileIndex,
  address: bigint,
  match: ResolvedWindowSpanMatch,
): ResolvedWindowSpanMatch => {
  const weight =
    1 + (match.kind === "ambiguous" ? match.result.candidates.length : 0);
  if (weight > CUSTOM_MATCH_CACHE_MAX_REF_WEIGHT) return match;
  if (
    index.windowCache.size >= CUSTOM_MATCH_CACHE_CAPACITY ||
    index.cachedRefWeight + weight > CUSTOM_MATCH_CACHE_MAX_REF_WEIGHT
  ) {
    index.windowCache.clear();
    index.cachedRefWeight = 0;
  }
  index.windowCache.set(address, match);
  index.cachedRefWeight += weight;
  return match;
};

interface CoveringWindowCandidate {
  readonly peripheral: CustomPeripheralWindow;
  readonly matchedSize: number;
  readonly matchedStart: bigint;
}

const findRightmostCandidateIndex = (
  intervals: readonly IndexedCustomInterval[],
  address: bigint,
): number => {
  let lo = 0;
  let hi = intervals.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid]!.start <= address) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidateIdx;
};

const resolveNarrowestWindowMatch = (
  bestByPeripheral: ReadonlyMap<number, CoveringWindowCandidate>,
): ResolvedWindowSpanMatch => {
  if (bestByPeripheral.size === 0) return { kind: "none" };
  const ordered = [...bestByPeripheral.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1]);
  let minSize = ordered[0]!.matchedSize;
  for (const candidate of ordered) {
    if (candidate.matchedSize < minSize) minSize = candidate.matchedSize;
  }
  const narrowest = ordered.filter((item) => item.matchedSize === minSize);
  if (narrowest.length <= 1) {
    return { kind: "matched", peripheral: narrowest[0]!.peripheral };
  }
  let baseAddressValue = narrowest[0]!.matchedStart;
  for (const item of narrowest) {
    if (item.matchedStart > baseAddressValue) {
      baseAddressValue = item.matchedStart;
    }
  }
  return {
    kind: "ambiguous",
    result: {
      kind: "ambiguous",
      baseAddress: `0x${baseAddressValue.toString(16)}`,
      baseAddressValue,
      candidates: narrowest.map((item) => item.peripheral),
    },
  };
};

const scanCustomIntervalsForAddress = (
  intervals: readonly IndexedCustomInterval[],
  candidateIdx: number,
  address: bigint,
): {
  readonly spanStart: bigint;
  readonly spanEnd: bigint;
  readonly visited: number;
  readonly match: ResolvedWindowSpanMatch;
} => {
  let spanStart = 0n;
  let spanEnd =
    candidateIdx + 1 < intervals.length
      ? intervals[candidateIdx + 1]!.start
      : CUSTOM_ADDR_SPACE_END;
  const bestByPeripheral = new Map<number, CoveringWindowCandidate>();
  let visited = 0;
  for (let i = candidateIdx; i >= 0; i -= 1) {
    visited += 1;
    const cur = intervals[i]!;
    if (cur.prefixMaxEnd <= address) {
      if (cur.prefixMaxEnd > spanStart) spanStart = cur.prefixMaxEnd;
      break;
    }
    if (address < cur.end) {
      if (cur.start > spanStart) spanStart = cur.start;
      if (cur.end < spanEnd) spanEnd = cur.end;
      const existing = bestByPeripheral.get(cur.peripheralOrder);
      if (
        existing === undefined ||
        cur.sizeBytes < existing.matchedSize ||
        (cur.sizeBytes === existing.matchedSize &&
          cur.start < existing.matchedStart)
      ) {
        bestByPeripheral.set(cur.peripheralOrder, {
          peripheral: cur.peripheral,
          matchedSize: cur.sizeBytes,
          matchedStart: cur.start,
        });
      }
    } else if (cur.end > spanStart) {
      spanStart = cur.end;
    }
  }
  return {
    spanStart,
    spanEnd,
    visited,
    match: resolveNarrowestWindowMatch(bestByPeripheral),
  };
};

/**
 * Look up the most specific peripheral window and optional register offset in a
 * custom profile using a cached augmented interval index. When a parent
 * bus/syscon window contains a smaller child controller window, the narrower
 * child window wins; equal-sized overlapping windows return `kind: "ambiguous"`
 * so MMIO semantics survive while controller naming stays unresolved.
 */
export const lookupCustomPeripheral = (
  address: bigint,
  profile: CustomHardwareProfile,
  options?: {
    readonly matchContainingRegister?: boolean;
    readonly accessKind?: CustomRegisterAccessKind;
  },
): CustomPeripheralLookupResult | null => {
  if (profile.peripherals.length === 0) return null;
  const matchContaining = options?.matchContainingRegister === true;
  const accessKind = options?.accessKind;
  const index = buildCustomProfileIndex(profile);
  const { intervals } = index;
  if (intervals.length === 0) return null;

  const cachedWindow = index.windowCache.get(address);
  if (cachedWindow !== undefined) {
    return materializeWindowMatch(
      address,
      cachedWindow,
      matchContaining,
      accessKind,
    );
  }
  for (let i = index.spanCache.length - 1; i >= 0; i -= 1) {
    const span = index.spanCache[i]!;
    if (address >= span.start && address < span.end) {
      rememberWindowMatch(index, address, span.match);
      return materializeWindowMatch(
        address,
        span.match,
        matchContaining,
        accessKind,
      );
    }
  }

  const candidateIdx = findRightmostCandidateIndex(intervals, address);
  if (candidateIdx < 0) {
    rememberWindowMatch(index, address, { kind: "none" });
    return null;
  }

  const scanned = scanCustomIntervalsForAddress(
    intervals,
    candidateIdx,
    address,
  );
  if (scanned.visited > 16 && scanned.spanEnd > scanned.spanStart) {
    if (index.spanCache.length >= CUSTOM_SPAN_CACHE_CAPACITY) {
      index.spanCache.shift();
    }
    index.spanCache.push({
      start: scanned.spanStart,
      end: scanned.spanEnd,
      match: scanned.match,
    });
  }
  rememberWindowMatch(index, address, scanned.match);
  return materializeWindowMatch(
    address,
    scanned.match,
    matchContaining,
    accessKind,
  );
};

interface RangeTuple {
  readonly childStart: bigint;
  readonly childEnd: bigint;
  prefixMaxEnd: bigint;
  readonly parentStart: bigint;
  readonly length: bigint;
  readonly order: number;
}

type BusMapping =
  | { readonly kind: "identity" }
  | { readonly kind: "translated"; readonly tuples: readonly RangeTuple[] }
  | { readonly kind: "untranslated"; readonly reason: string }
  | { readonly kind: "device_bus" };

const UNSIGNED_INT_TEXT = /^(?:0x[0-9a-fA-F]+|\d+)$/u;
const MAX_NUMERIC_LITERAL_CHARS = 128;
const MAX_FDT_CELL_WIDTH = 4;
const MAX_FDT_RANGE_CELLS = 4096;
const MAX_FDT_DEPTH = 256;
// Bounds combined ancestor-hop and range-tuple checks across all reg entries in one Devicetree.
const MAX_FDT_TRANSLATION_STEPS = 65_536;
// not-an-allowance: bounded memoization table for repeated Devicetree (parent, addr, size) translations
const FDT_TRANSLATION_CACHE_CAPACITY = 8_192;

const parseUnsignedBigInt = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NUMERIC_LITERAL_CHARS) {
    return null;
  }
  if (!UNSIGNED_INT_TEXT.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    return parsed < 0n ? null : parsed;
  } catch {
    return null;
  }
};

const readUintCells = (
  cells: readonly number[],
  cellOffset: number,
  cellCount: number,
): bigint => {
  let value = 0n;
  for (let index = 0; index < cellCount; index += 1) {
    value = (value << 32n) | BigInt((cells[cellOffset + index] ?? 0) >>> 0);
  }
  return value;
};

const readHexCells = (
  hex: string,
  cellOffset: number,
  cellCount: number,
): bigint => {
  let value = 0n;
  for (let index = 0; index < cellCount; index += 1) {
    const start = (cellOffset + index) * 8;
    value = (value << 32n) | BigInt(`0x${hex.slice(start, start + 8)}`);
  }
  return value;
};

const nodeShortName = (path: string): string => {
  const leaf = path.split("/").at(-1) ?? path;
  const base = leaf.split("@")[0];
  return (base && base.length > 0 ? base : leaf).toUpperCase();
};

const fdtNodePropertyCache = new WeakMap<
  Devicetree["nodes"][number],
  ReadonlyMap<string, Devicetree["nodes"][number]["properties"][number]>
>();

const fdtCellWidthsCache = new WeakMap<
  Devicetree["nodes"][number],
  { readonly addressCells: number | null; readonly sizeCells: number | null }
>();

const nodeProperty = (
  node: Devicetree["nodes"][number],
  name: string,
): Devicetree["nodes"][number]["properties"][number] | undefined => {
  let byName = fdtNodePropertyCache.get(node);
  if (byName === undefined) {
    const built = new Map<
      string,
      Devicetree["nodes"][number]["properties"][number]
    >();
    for (const prop of node.properties) {
      // Devicetree specification v0.4 搂2.2.4: unique property names per node; first declaration wins.
      if (!built.has(prop.name)) built.set(prop.name, prop);
    }
    fdtNodePropertyCache.set(node, built);
    byName = built;
  }
  return byName.get(name);
};

const validateAcyclicDevicetree = (
  nodes: Devicetree["nodes"],
  byPath: ReadonlyMap<string, Devicetree["nodes"][number]>,
): Result<void, string> => {
  const depthByPath = new Map<string, number>([["/", 0]]);
  for (const node of nodes) {
    if (node.path === "/") {
      if (node.parent !== null) {
        return err("Devicetree root node '/' must have a null parent");
      }
      continue;
    }
    if (node.parent === null) {
      return err(`Devicetree non-root node '${node.path}' is missing a parent`);
    }
    const chain: string[] = [node.path];
    const seen = new Set<string>([node.path]);
    let cursor: string | null = node.parent;
    let baseDepth = 0;
    while (cursor !== null) {
      const knownDepth = depthByPath.get(cursor);
      if (knownDepth !== undefined) {
        baseDepth = knownDepth;
        break;
      }
      if (seen.has(cursor)) {
        return err(
          `Devicetree contains a cyclic parent link involving '${node.path}'`,
        );
      }
      if (chain.length >= MAX_FDT_DEPTH) {
        return err(
          `Devicetree node '${node.path}' exceeds maximum depth ${MAX_FDT_DEPTH}`,
        );
      }
      seen.add(cursor);
      chain.push(cursor);
      const parentNode = byPath.get(cursor);
      if (parentNode === undefined) {
        return err(
          `Devicetree node '${node.path}' references missing parent '${cursor}'`,
        );
      }
      cursor = parentNode.parent;
    }
    for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
      baseDepth += 1;
      if (baseDepth > MAX_FDT_DEPTH) {
        return err(
          `Devicetree node '${node.path}' exceeds maximum depth ${MAX_FDT_DEPTH}`,
        );
      }
      depthByPath.set(chain[idx]!, baseDepth);
    }
  }
  return ok(undefined);
};

const parseFdtCellWidthProp = (
  node: Devicetree["nodes"][number],
  name: string,
  fallback: number,
): number | null => {
  const prop = nodeProperty(node, name);
  if (prop === undefined) return fallback;
  if (
    prop.bytes !== 4 ||
    prop.derived.cells === null ||
    prop.derived.cells.length !== 1
  ) {
    return null;
  }
  const width = prop.derived.cells[0]!;
  return width >= 0 && width <= MAX_FDT_CELL_WIDTH ? width : null;
};

const getNodeFdtCellWidths = (
  node: Devicetree["nodes"][number] | undefined,
): {
  readonly addressCells: number | null;
  readonly sizeCells: number | null;
} => {
  if (node === undefined) return { addressCells: 2, sizeCells: 1 };
  const cached = fdtCellWidthsCache.get(node);
  if (cached !== undefined) return cached;
  const parsed = {
    addressCells: parseFdtCellWidthProp(node, "#address-cells", 2),
    sizeCells: parseFdtCellWidthProp(node, "#size-cells", 1),
  };
  fdtCellWidthsCache.set(node, parsed);
  return parsed;
};

const parseBusMapping = (
  node: Devicetree["nodes"][number],
  byPath: ReadonlyMap<string, Devicetree["nodes"][number]>,
): BusMapping => {
  if (node.path === "/") return { kind: "identity" };
  const ranges = nodeProperty(node, "ranges");
  if (ranges === undefined) return { kind: "device_bus" };
  if (ranges.bytes === 0) {
    return ranges.derived.cells !== null && ranges.derived.cells.length > 0
      ? {
          kind: "untranslated",
          reason: `ranges at ${node.path} has mismatched cell and byte counts.`,
        }
      : { kind: "identity" };
  }
  const cells = ranges.derived.cells;
  if (cells !== null && cells.length * 4 !== ranges.bytes) {
    return {
      kind: "untranslated",
      reason: `ranges at ${node.path} has mismatched cell and byte counts.`,
    };
  }
  if (
    cells === null &&
    (ranges.truncated ||
      ranges.hex.length < ranges.bytes * 2 ||
      !/^[0-9a-fA-F]*$/u.test(ranges.hex))
  ) {
    return {
      kind: "untranslated",
      reason: `ranges at ${node.path} exceeds 256-byte preview; child reg addresses were not mapped to CPU space.`,
    };
  }
  const ownWidths = getNodeFdtCellWidths(node);
  const childAddrCells = ownWidths.addressCells;
  const childSizeCells = ownWidths.sizeCells;
  const parentNode = node.parent === null ? undefined : byPath.get(node.parent);
  const parentAddrCells = getNodeFdtCellWidths(parentNode).addressCells;
  if (
    childAddrCells === null ||
    childSizeCells === null ||
    parentAddrCells === null
  ) {
    return {
      kind: "untranslated",
      reason: `ranges at ${node.path} has unsupported cell widths.`,
    };
  }
  const tupleCells = childAddrCells + parentAddrCells + childSizeCells;
  const totalCells = cells !== null ? cells.length : ranges.bytes / 4;
  if (
    tupleCells === 0 ||
    childSizeCells === 0 ||
    totalCells > MAX_FDT_RANGE_CELLS ||
    ranges.bytes % (tupleCells * 4) !== 0 ||
    (cells !== null && cells.length % tupleCells !== 0)
  ) {
    return {
      kind: "untranslated",
      reason: `ranges at ${node.path} has unsupported cell widths.`,
    };
  }
  const tuples: RangeTuple[] = [];
  const readRangeCells = (offset: number, count: number): bigint =>
    cells !== null
      ? readUintCells(cells, offset, count)
      : readHexCells(ranges.hex, offset, count);
  for (
    let cell = 0, order = 0;
    cell < totalCells;
    cell += tupleCells, order += 1
  ) {
    const childStart = readRangeCells(cell, childAddrCells);
    const parentStart = readRangeCells(cell + childAddrCells, parentAddrCells);
    const length = readRangeCells(
      cell + childAddrCells + parentAddrCells,
      childSizeCells,
    );
    tuples.push({
      childStart,
      childEnd: childStart + length,
      prefixMaxEnd: 0n,
      parentStart,
      length,
      order,
    });
  }
  tuples.sort((a, b) =>
    a.childStart !== b.childStart
      ? a.childStart < b.childStart
        ? -1
        : 1
      : a.order - b.order,
  );
  let maxEnd = 0n;
  for (const tuple of tuples) {
    if (tuple.childEnd > maxEnd) maxEnd = tuple.childEnd;
    tuple.prefixMaxEnd = maxEnd;
  }
  return { kind: "translated", tuples };
};

type BusTranslationOutcome =
  | { readonly kind: "ok"; readonly address: bigint }
  | { readonly kind: "device_bus" }
  | { readonly kind: "untranslated"; readonly reason: string }
  | { readonly kind: "budget_exceeded" };

const findMatchingRangeTuple = (
  tuples: readonly RangeTuple[],
  currentAddr: bigint,
  targetEnd: bigint,
  stepBudget: Budget,
):
  | { readonly kind: "matched"; readonly tuple: RangeTuple }
  | { readonly kind: "none" }
  | { readonly kind: "budget_exceeded" } => {
  let lo = 0;
  let hi = tuples.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    if (!stepBudget.tryCharge(1)) return { kind: "budget_exceeded" };
    const mid = (lo + hi) >>> 1;
    if (tuples[mid]!.childStart <= currentAddr) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let best: RangeTuple | undefined;
  for (let i = candidateIdx; i >= 0; i -= 1) {
    if (!stepBudget.tryCharge(1)) return { kind: "budget_exceeded" };
    const tuple = tuples[i]!;
    if (tuple.prefixMaxEnd < targetEnd) break;
    if (targetEnd <= tuple.childEnd) {
      if (best === undefined || tuple.order < best.order) best = tuple;
    }
  }
  return best === undefined
    ? { kind: "none" }
    : { kind: "matched", tuple: best };
};

const translateToCpuAddress = (
  startParentPath: string | null,
  rawAddress: bigint,
  rawSize: bigint,
  ctx: {
    readonly byPath: ReadonlyMap<string, Devicetree["nodes"][number]>;
    readonly mappings: ReadonlyMap<string, BusMapping>;
    readonly stepBudget: Budget;
    readonly cache: Map<string, BusTranslationOutcome>;
  },
): BusTranslationOutcome => {
  const cacheKey = compositeKey([
    startParentPath ?? "",
    rawAddress.toString(16),
    rawSize.toString(16),
  ]);
  const cached = ctx.cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const remember = (outcome: BusTranslationOutcome): BusTranslationOutcome => {
    if (outcome.kind !== "budget_exceeded") {
      if (ctx.cache.size >= FDT_TRANSLATION_CACHE_CAPACITY) {
        ctx.cache.clear();
      }
      ctx.cache.set(cacheKey, outcome);
    }
    return outcome;
  };

  let currentPath = startParentPath;
  let currentAddr = rawAddress;
  while (currentPath !== null) {
    if (!ctx.stepBudget.tryCharge(1)) return { kind: "budget_exceeded" };
    const mapping = ctx.mappings.get(currentPath);
    const busNode = ctx.byPath.get(currentPath);
    if (mapping === undefined || busNode === undefined) {
      return remember({
        kind: "untranslated",
        reason: `Missing parent node ${currentPath}`,
      });
    }
    if (mapping.kind === "device_bus") return remember({ kind: "device_bus" });
    if (mapping.kind === "untranslated") {
      return remember({ kind: "untranslated", reason: mapping.reason });
    }
    if (mapping.kind === "translated") {
      const matched = findMatchingRangeTuple(
        mapping.tuples,
        currentAddr,
        currentAddr + rawSize,
        ctx.stepBudget,
      );
      if (matched.kind === "budget_exceeded") return matched;
      if (matched.kind === "none") {
        return remember({
          kind: "untranslated",
          reason: `Address 0x${currentAddr.toString(16)} is outside ranges of ${currentPath}.`,
        });
      }
      currentAddr =
        matched.tuple.parentStart + (currentAddr - matched.tuple.childStart);
    }
    currentPath = busNode.parent;
  }
  return remember({ kind: "ok", address: currentAddr });
};

const NON_MMIO_PREFIXES = [
  "/cpus",
  "/chosen",
  "/aliases",
  "/reserved-memory",
  "/__symbols__",
] as const;

/**
 * Build a dynamic hardware peripheral, memory, and child-device profile from a
 * parsed Flattened Devicetree (`Devicetree`), validating parent links and `reg`
 * encodings before translating bus `ranges`.
 */
export const hardwareProfileFromDevicetree = (
  dt: Devicetree,
): Result<CustomHardwareProfile, string> => {
  const byPath = new Map(dt.nodes.map((node) => [node.path, node]));
  const treeCheck = validateAcyclicDevicetree(dt.nodes, byPath);
  if (!treeCheck.ok) return treeCheck;

  const mappings = new Map(
    dt.nodes.map((node) => [node.path, parseBusMapping(node, byPath)]),
  );
  const translationStepBudget = new Budget(MAX_FDT_TRANSLATION_STEPS);
  const translationCache = new Map<string, BusTranslationOutcome>();
  const memory: BoardMemoryWindow[] = [];
  const peripherals: CustomPeripheralWindow[] = [];
  const devices: BoardDeviceAttachment[] = [];
  const limitations = [...dt.limitations];
  const controllerNameByPath = new Map<string, string>();
  const deviceBindings: CustomDeviceControllerBinding[] = [];
  const pendingBusChildren: {
    readonly node: Devicetree["nodes"][number];
    readonly parentPath: string;
    readonly firstAddr: string;
    readonly compatible: readonly string[];
    readonly status: string | null;
  }[] = [];

  for (const node of dt.nodes) {
    if (
      node.path === "/" ||
      NON_MMIO_PREFIXES.some(
        (prefix) => node.path === prefix || node.path.startsWith(`${prefix}/`),
      )
    ) {
      continue;
    }
    const regEntries = nodeProperty(node, "reg")?.derived.reg ?? null;
    if (regEntries === null || regEntries.length === 0) continue;

    const compatible = nodeProperty(node, "compatible")?.derived.strings ?? [];
    const status = nodeProperty(node, "status")?.derived.strings?.[0] ?? null;
    if (status === "disabled") continue;
    const isMemory =
      node.path === "/memory" ||
      node.path.startsWith("/memory@") ||
      compatible.includes("mmio-sram");

    if (
      node.parent !== null &&
      mappings.get(node.parent)?.kind === "device_bus"
    ) {
      const firstAddr = regEntries[0]?.address ?? null;
      if (firstAddr !== null) {
        if (parseUnsignedBigInt(firstAddr) === null) {
          return err(
            `Devicetree node '${node.path}' has invalid reg address '${firstAddr}'`,
          );
        }
        pendingBusChildren.push({
          node,
          parentPath: node.parent,
          firstAddr,
          compatible,
          status,
        });
      }
      continue;
    }

    for (const [regIndex, reg] of regEntries.entries()) {
      if (reg.address === null || reg.size === null) continue;
      const rawAddr = parseUnsignedBigInt(reg.address);
      const rawSize = parseUnsignedBigInt(reg.size);
      if (rawAddr === null || rawSize === null) {
        return err(
          `Devicetree node '${node.path}' has invalid reg entry (${String(reg.address)}, ${String(reg.size)})`,
        );
      }
      if (rawSize <= 0n || rawSize > BigInt(Number.MAX_SAFE_INTEGER)) continue;

      const translated = translateToCpuAddress(node.parent, rawAddr, rawSize, {
        byPath,
        mappings,
        stepBudget: translationStepBudget,
        cache: translationCache,
      });
      if (translated.kind === "budget_exceeded") {
        return err(
          `Devicetree bus range translation exceeded the ${String(MAX_FDT_TRANSLATION_STEPS)}-step allowance.`,
        );
      }
      if (translated.kind !== "ok") {
        if (translated.kind === "untranslated") {
          limitations.push(translated.reason);
        }
        continue;
      }

      const cpuAddr = translated.address;
      const sizeBytes = Number(rawSize);
      if (isMemory) {
        memory.push({
          id: regIndex === 0 ? node.path : `${node.path}#${regIndex}`,
          name: node.path,
          kind: "sram",
          baseAddress: `0x${cpuAddr.toString(16)}`,
          baseAddressValue: cpuAddr,
          sizeBytes,
          evidence: `DTB ${dt.artifact.sha256} memory node ${node.path}`,
        });
        continue;
      }

      const baseLabel = nodeShortName(node.path);
      const name =
        regEntries.length > 1
          ? `${baseLabel}@0x${cpuAddr.toString(16)}#${regIndex}`
          : `${baseLabel}@0x${cpuAddr.toString(16)}`;
      if (!controllerNameByPath.has(node.path)) {
        controllerNameByPath.set(node.path, name);
      }
      peripherals.push({
        name,
        controllerId: node.path,
        baseAddress: `0x${cpuAddr.toString(16)}`,
        baseAddressValue: cpuAddr,
        sizeBytes,
        bus: node.parent,
        compatible,
        status,
        registers: [],
      });
    }
  }

  for (const child of pendingBusChildren) {
    const controllerName = controllerNameByPath.get(child.parentPath) ?? null;
    if (controllerName !== null) {
      deviceBindings.push({
        deviceId: child.node.path,
        controllerId: child.parentPath,
      });
    }
    devices.push({
      id: child.node.path,
      name: child.compatible[0] ?? nodeShortName(child.node.path),
      kind: "listed_resource",
      peripheralName: controllerName,
      role: `Devicetree child at ${child.firstAddr}`,
      kconfigDefault: child.status === null || child.status === "okay",
      pins: [],
      evidence: `DTB ${dt.artifact.sha256} node ${child.node.path}`,
    });
  }

  return ok({
    id: dt.summary.model ?? dt.summary.compatible?.[0] ?? dt.artifact.path,
    sourceKind: "devicetree",
    sourceSha256: dt.artifact.sha256,
    model: dt.summary.model,
    memory,
    peripherals,
    devices,
    deviceBindings,
    limitations,
  });
};

const stripLiteralPrefix = (value: string, prefix: string | null): string =>
  prefix !== null && value.startsWith(prefix)
    ? value.slice(prefix.length)
    : value;

const projectSvdPeripheralWindow = (
  block: SvdPeripheralBlock,
): Result<CustomPeripheralWindow, SvdPeripheralParseError> => {
  const expanded = block.expandedRegisters ?? [];
  const registers: CustomPeripheralRegister[] = expanded.map((reg) => {
    const srcMnemonicPrefix =
      reg.sourcePeripheral !== block.name ? `${reg.sourcePeripheral}_` : null;
    const srcNamePrefix =
      reg.sourcePeripheral !== block.name ? `${reg.sourcePeripheral} ` : null;
    const mnemonic = reg.name.startsWith(`${block.name}_`)
      ? reg.name
      : `${block.name}_${stripLiteralPrefix(reg.name, srcMnemonicPrefix)}`;
    const rawDesc = reg.description ?? reg.name.replace(/\s+/gu, " ");
    const name = rawDesc.startsWith(`${block.name} `)
      ? rawDesc
      : `${block.name} ${stripLiteralPrefix(rawDesc, srcNamePrefix)}`;
    const sizeBytes = Math.max(
      1,
      Math.ceil((reg.sizeBits ?? block.defaultSizeBits ?? 32) / 8),
    );
    return {
      offset: reg.offset,
      mnemonic,
      name,
      sizeBytes,
      ...(reg.access == null ? {} : { access: reg.access }),
    };
  });

  const inferredByteSpan = block.inferredByteSpan ?? 0n;
  if (inferredByteSpan > BigInt(Number.MAX_SAFE_INTEGER)) {
    return err(
      malformedInput(
        "cmsis-svd",
        `CMSIS-SVD peripheral '${block.name}' register span exceeds safe integer bounds`,
      ),
    );
  }
  const inferredSize = inferredByteSpan > 0n ? Number(inferredByteSpan) : 0x400;

  const hasDeclaredAddressBlocks = block.hasDeclaredAddressBlocks === true;
  const addressBlocks: CustomPeripheralAddressBlock[] = [];
  let maxBlockEnd = 0;
  if (hasDeclaredAddressBlocks) {
    for (const ab of block.rawAddressBlocks ?? []) {
      const endNum = Number(ab.offset + ab.size);
      const sizeNum = Number(ab.size);
      if (!Number.isSafeInteger(endNum) || !Number.isSafeInteger(sizeNum)) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD peripheral '${block.name}' addressBlock exceeds safe integer bounds`,
          ),
        );
      }
      if (endNum > maxBlockEnd) maxBlockEnd = endNum;
      addressBlocks.push({ offset: ab.offset, sizeBytes: sizeNum });
    }
    if (
      maxBlockEnd > 0 &&
      block.baseAddress + BigInt(maxBlockEnd) > 0xffff_ffff_ffff_ffffn
    ) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD peripheral '${block.name}' addressBlock exceeds 64-bit address bounds`,
        ),
      );
    }
  }

  return ok({
    name: block.name,
    controllerId: block.name,
    baseAddress: `0x${block.baseAddress.toString(16)}`,
    baseAddressValue: block.baseAddress,
    sizeBytes: hasDeclaredAddressBlocks
      ? Math.max(1, maxBlockEnd)
      : inferredSize,
    ...(hasDeclaredAddressBlocks ? { addressBlocks } : {}),
    bus: block.groupName ?? null,
    compatible: [],
    status: "okay",
    registers,
  });
};

// Preserves parseCmsisSvd's separate allowances for expanded text (16 MiB),
// emitted registers (32,768), and structural/lookup expansion steps (65,536).
const MAX_CUSTOM_SVD_EXPANDED_REGISTERS = 32_768;
const MAX_CUSTOM_SVD_EXPANSION_STEPS = 65_536;

/**
 * Parse a CMSIS-SVD XML description into a `CustomHardwareProfile` via the
 * shared `firmwareSvdPeripherals` owner, preserving peripheral `<addressBlock>`
 * spans, chained `derivedFrom` inheritance, `<cluster>` offsets, and `<dim>`
 * register arrays under the shared firmware SVD budgets.
 */
export const parseCmsisSvd = (
  xml: string,
  options?: { readonly sha256?: string | null },
): Result<CustomHardwareProfile, SvdPeripheralParseError> => {
  if (typeof xml !== "string" || xml.trim().length === 0) {
    return err(
      malformedInput(
        "cmsis-svd",
        "CMSIS-SVD input must be a non-empty XML string",
      ),
    );
  }
  if (xml.length > MAX_SVD_XML_CHARS) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD input exceeds maximum ${String(MAX_SVD_XML_CHARS)} characters.`,
        {
          name: "max_svd_xml_chars",
          maximum: MAX_SVD_XML_CHARS,
          required: xml.length,
        },
      ),
    );
  }
  const parsed = parseSvdPeripheralMap(xml, {
    maxXmlNodes: SVD_PARAMETER_BUDGETS.max_svd_xml_nodes.maximum,
    maxExpandedChars: MAX_SVD_XML_CHARS,
    maxExpandedRegisters: MAX_CUSTOM_SVD_EXPANDED_REGISTERS,
    maxExpansionSteps: MAX_CUSTOM_SVD_EXPANSION_STEPS,
    includeDetails: true,
    strictAddressBlocks: true,
  });
  if (!parsed.ok) {
    return err(parsed.error);
  }
  if (parsed.value.hasPeripheralsSection === false) {
    return err(
      malformedInput(
        "cmsis-svd",
        "CMSIS-SVD <device> does not contain a <peripherals> section",
      ),
    );
  }
  if (parsed.value.peripherals.length === 0) {
    return err(
      malformedInput(
        "cmsis-svd",
        parsed.value.skipped[0] ??
          "CMSIS-SVD <peripherals> did not define any valid peripheral",
      ),
    );
  }

  const peripherals: CustomPeripheralWindow[] = [];
  for (const block of parsed.value.peripherals) {
    const projected = projectSvdPeripheralWindow(block);
    if (!projected.ok) return projected;
    peripherals.push(projected.value);
  }

  const deviceName = parsed.value.deviceName ?? "svd-device";
  return ok({
    id: deviceName,
    sourceKind: "cmsis_svd",
    sourceSha256: options?.sha256 ?? null,
    model: deviceName,
    memory: [],
    peripherals,
    devices: [],
    limitations: [...parsed.value.skipped],
  });
};

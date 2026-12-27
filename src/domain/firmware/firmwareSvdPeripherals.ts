import type { Element } from "@xmldom/xmldom";
import { malformedInput, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
} from "../xmlDocument.js";
import {
  createSvdExpansionCharge,
  readSvdPeripherals,
  svdDimNames,
  type SvdDimNames,
  type SvdParseOptions,
} from "./firmwareSvdXml.js";
import { stripSvdLeadingZeros } from "./firmwareMmio.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";

export interface SvdRegisterDescriptor {
  readonly name: string | null;
  readonly sizeBits: number | null;
}

export interface SvdAddressBlockRange {
  readonly offset: bigint;
  readonly size: bigint;
}

export interface SvdPeripheralBlock {
  readonly name: string;
  readonly baseAddress: bigint;
  readonly addressBlocks: readonly SvdAddressBlockRange[];
  readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
}

export interface ParsedSvdPeripheralMap {
  readonly peripherals: readonly SvdPeripheralBlock[];
  readonly skipped: readonly string[];
}

export type SvdPeripheralParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

interface IndexedSvdInterval {
  readonly start: bigint;
  readonly end: bigint;
  prefixMaxEnd: bigint;
  readonly order: number;
  readonly nameRank: number;
  readonly peripheral: SvdPeripheralBlock;
}

interface CachedAmbiguousSpan {
  readonly start: bigint;
  readonly end: bigint;
  readonly match: SvdAddressMatch;
}

interface CachedSvdIndex {
  readonly intervals: readonly IndexedSvdInterval[];
  readonly matchCache: Map<bigint, SvdAddressMatch | null>;
  // not-an-allowance: tracks retained reference slots inside matchCache so overlapping matches cannot amplify memory
  cachedRefWeight: number;
  lastAmbiguousSpan: CachedAmbiguousSpan | null;
}

const HEX_UINT = /^0x([0-9a-fA-F]+)$/u;
const DEC_UINT = /^([0-9]+)$/u;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_ADDR_SPACE_END = 0x1_0000_0000_0000_0000n;
const MAX_HEX_SIGNIFICANT_DIGITS = 17;
const MAX_DEC_SIGNIFICANT_DIGITS = 20;
const MAX_SKIPPED_DIAGNOSTICS = 32;
const DEFAULT_UNDECLARED_SPAN = 0x1000n;
const CHAR_COST_PER_EXPANDED_INTERVAL = 16;
// not-an-allowance: bounded memoization table evicted on overflow
const MATCH_CACHE_CAPACITY = 4096;
// not-an-allowance: bounds total cached reference slots across matchCache entries
const MATCH_CACHE_MAX_REF_WEIGHT = 16_384;

const intervalIndexCache = new WeakMap<
  readonly SvdPeripheralBlock[],
  CachedSvdIndex
>();

const parseBigUint = (
  text: string | null,
  maxAllowed: bigint = MAX_UINT64,
): bigint | null => {
  if (text === null) return null;
  const trimmed = text.trim();
  const hexMatch = HEX_UINT.exec(trimmed);
  if (hexMatch !== null) {
    const sig = stripSvdLeadingZeros(hexMatch[1]!);
    if (sig.length > MAX_HEX_SIGNIFICANT_DIGITS) return null;
    const value = BigInt(`0x${sig}`);
    return value <= maxAllowed ? value : null;
  }
  const decMatch = DEC_UINT.exec(trimmed);
  if (decMatch !== null) {
    const sig = stripSvdLeadingZeros(decMatch[1]!);
    if (sig.length > MAX_DEC_SIGNIFICANT_DIGITS) return null;
    const value = BigInt(sig);
    return value <= maxAllowed ? value : null;
  }
  return null;
};

const coalesceAddressBlocks = (
  blocks: SvdAddressBlockRange[],
): readonly SvdAddressBlockRange[] => {
  if (blocks.length <= 1) return blocks;
  blocks.sort((a, b) =>
    a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0,
  );
  const merged: SvdAddressBlockRange[] = [];
  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && b.offset <= prev.offset + prev.size) {
      const prevEnd = prev.offset + prev.size;
      const curEnd = b.offset + b.size;
      if (curEnd > prevEnd) {
        merged[merged.length - 1] = {
          offset: prev.offset,
          size: curEnd - prev.offset,
        };
      }
    } else {
      merged.push(b);
    }
  }
  return merged;
};

const buildSvdIntervalIndex = (
  peripherals: readonly SvdPeripheralBlock[],
): CachedSvdIndex => {
  const cached = intervalIndexCache.get(peripherals);
  if (cached !== undefined) return cached;

  const sortedByNameIndices = Array.from(
    { length: peripherals.length },
    (_, idx) => idx,
  ).sort((ia, ib) => {
    const na = peripherals[ia]!.name;
    const nb = peripherals[ib]!.name;
    return na < nb ? -1 : na > nb ? 1 : 0;
  });
  const nameRankByOrder = new Uint32Array(peripherals.length);
  for (let rank = 0; rank < sortedByNameIndices.length; rank += 1) {
    nameRankByOrder[sortedByNameIndices[rank]!] = rank;
  }

  const indexed: IndexedSvdInterval[] = [];
  for (let order = 0; order < peripherals.length; order += 1) {
    const peripheral = peripherals[order]!;
    const nameRank = nameRankByOrder[order]!;
    for (const block of peripheral.addressBlocks) {
      if (block.size <= 0n) continue;
      const start = peripheral.baseAddress + block.offset;
      if (start >= MAX_ADDR_SPACE_END) continue;
      const rawEnd = start + block.size;
      const end = rawEnd > MAX_ADDR_SPACE_END ? MAX_ADDR_SPACE_END : rawEnd;
      indexed.push({
        start,
        end,
        prefixMaxEnd: 0n,
        order,
        nameRank,
        peripheral,
      });
    }
  }
  indexed.sort((a, b) => {
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    return a.end < b.end ? -1 : a.end > b.end ? 1 : 0;
  });

  let runningMaxEnd = 0n;
  for (const item of indexed) {
    if (item.end > runningMaxEnd) runningMaxEnd = item.end;
    item.prefixMaxEnd = runningMaxEnd;
  }
  const built: CachedSvdIndex = {
    intervals: indexed,
    matchCache: new Map(),
    cachedRefWeight: 0,
    lastAmbiguousSpan: null,
  };
  intervalIndexCache.set(peripherals, built);
  return built;
};

interface SvdDimArray {
  readonly count: number;
  readonly increment: bigint;
  readonly names: SvdDimNames;
}

const readSvdDimArray = (el: Element, rawName: string): SvdDimArray | null => {
  const dimText = xmlFirstChildTrimmedText(el, "dim");
  if (dimText === null) {
    return {
      count: 1,
      increment: 0n,
      names: { lengthAt: () => rawName.length, nameAt: () => rawName },
    };
  }
  const dim = parseBigUint(dimText, 0xffff_ffffn);
  const incText = xmlFirstChildTrimmedText(el, "dimIncrement");
  const increment = incText === null ? null : parseBigUint(incText);
  if (dim === null || dim === 0n) return null;
  if (dim > 1n && (increment === null || increment === 0n)) return null;
  return {
    count: Number(dim),
    increment: increment ?? 0n,
    names: svdDimNames(
      rawName,
      Number(dim),
      xmlFirstChildTrimmedText(el, "dimIndex"),
    ),
  };
};

interface SvdRegisterFacts {
  readonly offset: bigint;
  readonly sizeBits: number | null;
  readonly byteWidth: bigint;
  readonly array: SvdDimArray;
}

interface SvdClusterFacts {
  readonly element: Element;
  readonly offset: bigint;
  readonly array: SvdDimArray;
}

interface SvdRegisterGroup {
  readonly clusters: readonly SvdClusterFacts[];
  readonly registers: readonly SvdRegisterFacts[];
}

interface SvdRegisterScope {
  readonly group: SvdRegisterGroup;
  readonly prefix: string;
  readonly offset: bigint;
}

const readSvdRegisterGroup = (
  element: Element,
  prefix: string,
  pName: string,
  skip: (message: string) => void,
): SvdRegisterGroup => {
  const clusters: SvdClusterFacts[] = [];
  for (const cluster of xmlChildrenNamed(element, "cluster")) {
    const rawName = xmlFirstChildTrimmedText(cluster, "name");
    const label = `<cluster> ${prefix}${rawName ?? "unnamed"} in ${pName}`;
    const offset = parseBigUint(
      xmlFirstChildTrimmedText(cluster, "addressOffset"),
    );
    if (rawName === null || offset === null) {
      skip(`Skipped ${label} without a <name> and valid <addressOffset>.`);
      continue;
    }
    const array = readSvdDimArray(cluster, rawName);
    if (array === null) {
      skip(
        `Skipped ${label} without a valid positive <dim> and <dimIncrement>.`,
      );
      continue;
    }
    if (cluster.hasAttribute("derivedFrom"))
      skip(`Registers that ${label} inherits with derivedFrom are not named.`);
    clusters.push({ element: cluster, offset, array });
  }
  const registers: SvdRegisterFacts[] = [];
  for (const register of xmlChildrenNamed(element, "register")) {
    const rawName = xmlFirstChildTrimmedText(register, "name");
    const offset = parseBigUint(
      xmlFirstChildTrimmedText(register, "addressOffset"),
    );
    const size = parseBigUint(xmlFirstChildTrimmedText(register, "size"));
    const sizeBits = size !== null && size <= 64n ? Number(size) : null;
    const byteWidth = BigInt(Math.max(1, (sizeBits ?? 32) >> 3));
    if (
      rawName === null ||
      offset === null ||
      offset + byteWidth > MAX_ADDR_SPACE_END
    ) {
      skip(
        `Skipped <register> (${rawName === null ? "unnamed" : `${prefix}${rawName}`}) in ${pName} without a valid <addressOffset>.`,
      );
      continue;
    }
    const array = readSvdDimArray(register, rawName);
    if (array === null) {
      skip(
        `Skipped CMSIS-SVD <register> array ${prefix}${rawName} in ${pName} without a valid positive <dim> and <dimIncrement>.`,
      );
      continue;
    }
    registers.push({ offset, sizeBits, byteWidth, array });
  }
  return { clusters, registers };
};

const expandSvdClusters = (
  regsEl: Element,
  pName: string,
  charge: (chars: number) => SvdPeripheralParseError | null,
  skip: (message: string) => void,
): Result<readonly SvdRegisterScope[], SvdPeripheralParseError> => {
  const scopes: SvdRegisterScope[] = [
    {
      group: readSvdRegisterGroup(regsEl, "", pName, skip),
      prefix: "",
      offset: 0n,
    },
  ];
  const groups = new Map<Element, SvdRegisterGroup>();
  for (const scope of scopes) {
    for (const { element, offset: clusterOffset, array } of scope.group
      .clusters) {
      for (let index = 0; index < array.count; index += 1) {
        const limitErr = charge(
          scope.prefix.length + array.names.lengthAt(index) + 1,
        );
        if (limitErr !== null) return err(limitErr);
        const offset =
          scope.offset + clusterOffset + BigInt(index) * array.increment;
        if (offset > MAX_UINT64) break;
        const prefix = `${scope.prefix}${array.names.nameAt(index)}.`;
        const group =
          groups.get(element) ??
          readSvdRegisterGroup(element, prefix, pName, skip);
        groups.set(element, group);
        scopes.push({ group, prefix, offset });
      }
    }
  }
  return ok(scopes);
};

export const parseSvdPeripheralMap = (
  svdXml: string,
  options?: SvdParseOptions,
): Result<ParsedSvdPeripheralMap, SvdPeripheralParseError> => {
  const parsed = readSvdPeripherals(svdXml, options);
  if (!parsed.ok) return parsed;
  const { peripheralsEl, maxExpandedChars } = parsed.value;
  const skipped: string[] = [];
  if (peripheralsEl === undefined) {
    const empty: readonly SvdPeripheralBlock[] = [];
    buildSvdIntervalIndex(empty);
    return ok({ peripherals: empty, skipped });
  }

  const chargeExpandedChars = createSvdExpansionCharge(
    maxExpandedChars,
    () =>
      `CMSIS-SVD peripheral, address-block, and register expansion exceeded max_svd_expanded_chars (${String(maxExpandedChars)}).`,
  );

  interface RawPeripheral {
    readonly name: string;
    readonly derivedFrom: string | null;
    readonly baseAddress: bigint;
    readonly ownAddressBlocks: readonly SvdAddressBlockRange[] | null;
    readonly ownRegisters: ReadonlyMap<bigint, SvdRegisterDescriptor>;
    readonly ownMaxRegEnd: bigint;
  }

  const rawPeripherals: RawPeripheral[] = [];
  const byName = new Map<string, RawPeripheral>();
  const arrayTemplates = new Map<string, RawPeripheral>();
  const addInstances = (
    pName: string,
    base: bigint,
    array: SvdDimArray,
    template: Omit<RawPeripheral, "name" | "baseAddress">,
  ): SvdPeripheralParseError | null => {
    for (let idx = 0; idx < array.count; idx += 1) {
      const baseAddress = base + BigInt(idx) * array.increment;
      if (baseAddress > MAX_UINT64) break;
      if (idx > 0) {
        const limitErr = chargeExpandedChars(
          array.names.lengthAt(idx) +
            (template.ownAddressBlocks?.length ?? 0) *
              CHAR_COST_PER_EXPANDED_INTERVAL,
        );
        if (limitErr !== null) return limitErr;
      }
      const name = array.names.nameAt(idx);
      if (byName.has(name)) {
        return malformedInput(
          "cmsis-svd",
          `Duplicate CMSIS-SVD <peripheral> name ${name}.`,
        );
      }
      const entry: RawPeripheral = { ...template, name, baseAddress };
      rawPeripherals.push(entry);
      byName.set(name, entry);
      if (name !== pName && !arrayTemplates.has(pName)) {
        arrayTemplates.set(pName, entry);
      }
    }
    return null;
  };

  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pName = xmlFirstChildTrimmedText(pEl, "name");
    const base = parseBigUint(xmlFirstChildTrimmedText(pEl, "baseAddress"));
    if (pName !== null) {
      const limitErr = chargeExpandedChars(pName.length);
      if (limitErr !== null) return err(limitErr);
    }
    if (pName === null || base === null) {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped CMSIS-SVD <peripheral> (${pName ?? "unnamed"}) without a valid non-negative <baseAddress>.`,
        );
      }
      continue;
    }
    const array = readSvdDimArray(pEl, pName);
    if (array === null) {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped CMSIS-SVD <peripheral> array ${pName} without a valid positive <dim> and <dimIncrement>.`,
        );
      }
      continue;
    }

    const blockEls = xmlChildrenNamed(pEl, "addressBlock");
    let ownAddressBlocks: readonly SvdAddressBlockRange[] | null = null;
    if (blockEls.length > 0) {
      const rawBlocks: SvdAddressBlockRange[] = [];
      for (const ab of blockEls) {
        const rawOffText = xmlFirstChildTrimmedText(ab, "offset");
        const abOff = rawOffText === null ? 0n : parseBigUint(rawOffText);
        const abSize = parseBigUint(
          xmlFirstChildTrimmedText(ab, "size"),
          MAX_ADDR_SPACE_END,
        );
        if (
          abOff === null ||
          abSize === null ||
          abSize <= 0n ||
          abOff + abSize > MAX_ADDR_SPACE_END
        ) {
          if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
            skipped.push(
              `Skipped <addressBlock> in ${pName} with invalid or out-of-64-bit-range <offset>/<size>.`,
            );
          }
          continue;
        }
        const limitErr = chargeExpandedChars(CHAR_COST_PER_EXPANDED_INTERVAL);
        if (limitErr !== null) return err(limitErr);
        rawBlocks.push({ offset: abOff, size: abSize });
      }
      ownAddressBlocks = coalesceAddressBlocks(rawBlocks);
    }

    const ownRegisters = new Map<bigint, SvdRegisterDescriptor>();
    let ownMaxRegEnd = 4n;
    const regsEl = xmlFirstChildNamed(pEl, "registers");
    const skip = (message: string): void => {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) skipped.push(message);
    };
    const scopes =
      regsEl === undefined
        ? ok([])
        : expandSvdClusters(regsEl, pName, chargeExpandedChars, skip);
    if (!scopes.ok) return scopes;
    for (const { group, prefix, offset: scopeOffset } of scopes.value) {
      for (const { offset, sizeBits, byteWidth, array } of group.registers) {
        for (let idx = 0; idx < array.count; idx += 1) {
          const limitErr = chargeExpandedChars(
            pName.length + prefix.length + array.names.lengthAt(idx) + 1,
          );
          if (limitErr !== null) return err(limitErr);
          const address = scopeOffset + offset + BigInt(idx) * array.increment;
          const registerEnd = address + byteWidth;
          if (registerEnd > MAX_ADDR_SPACE_END) {
            if (idx === 0)
              skip(
                `Skipped <register> (${prefix}${array.names.nameAt(0)}) in ${pName} without a valid <addressOffset>.`,
              );
            break;
          }
          if (registerEnd > ownMaxRegEnd) ownMaxRegEnd = registerEnd;
          const name = `${prefix}${array.names.nameAt(idx)}`;
          const prior = ownRegisters.get(address);
          if (prior !== undefined && prior.name !== name) {
            ownRegisters.set(address, { name: null, sizeBits });
          } else if (prior === undefined) {
            ownRegisters.set(address, { name, sizeBits });
          }
        }
      }
    }

    const derivedAttr = pEl.getAttribute("derivedFrom");
    const instancesErr = addInstances(pName, base, array, {
      derivedFrom:
        derivedAttr !== null && derivedAttr.trim().length > 0
          ? derivedAttr.trim()
          : null,
      ownAddressBlocks,
      ownRegisters,
      ownMaxRegEnd,
    });
    if (instancesErr !== null) return err(instancesErr);
  }
  for (const [templateName, firstInstance] of arrayTemplates) {
    if (!byName.has(templateName)) byName.set(templateName, firstInstance);
  }

  interface ResolvedLayout {
    readonly addressBlocks: readonly SvdAddressBlockRange[] | null;
    readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
    readonly maxRegEnd: bigint;
  }

  const resolvedByName = new Map<string, ResolvedLayout>();

  const resolvePeripheralIteratively = (
    start: RawPeripheral,
  ): Result<ResolvedLayout, SvdPeripheralParseError> => {
    const already = resolvedByName.get(start.name);
    if (already !== undefined) return ok(already);

    const chain: RawPeripheral[] = [];
    const inChain = new Set<string>();
    let cursor: RawPeripheral | undefined = start;
    while (cursor !== undefined && !resolvedByName.has(cursor.name)) {
      if (inChain.has(cursor.name)) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD derivedFrom inheritance cycle detected at <peripheral> ${cursor.name}.`,
          ),
        );
      }
      inChain.add(cursor.name);
      chain.push(cursor);
      if (cursor.derivedFrom === null) break;
      const nextParent = byName.get(cursor.derivedFrom);
      if (nextParent === undefined) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD <peripheral> ${cursor.name} references missing derivedFrom peripheral ${cursor.derivedFrom}.`,
          ),
        );
      }
      cursor = nextParent;
    }

    for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
      const node = chain[idx]!;
      if (node.derivedFrom === null) {
        resolvedByName.set(node.name, {
          addressBlocks: node.ownAddressBlocks,
          registers: node.ownRegisters,
          maxRegEnd: node.ownMaxRegEnd,
        });
        continue;
      }
      const parent = resolvedByName.get(byName.get(node.derivedFrom)!.name)!;
      const addressBlocks =
        node.ownAddressBlocks !== null
          ? node.ownAddressBlocks
          : parent.addressBlocks;

      if (node.ownRegisters.size === 0) {
        resolvedByName.set(node.name, {
          addressBlocks,
          registers: parent.registers,
          maxRegEnd: parent.maxRegEnd,
        });
        continue;
      }
      if (parent.registers.size === 0) {
        resolvedByName.set(node.name, {
          addressBlocks,
          registers: node.ownRegisters,
          maxRegEnd: node.ownMaxRegEnd,
        });
        continue;
      }

      let inheritedChars = 0;
      for (const [off, reg] of parent.registers) {
        if (!node.ownRegisters.has(off)) {
          inheritedChars += node.name.length + (reg.name?.length ?? 0) + 1;
        }
      }
      if (inheritedChars > 0) {
        const limitErr = chargeExpandedChars(inheritedChars);
        if (limitErr !== null) return err(limitErr);
      }
      const merged = new Map<bigint, SvdRegisterDescriptor>(parent.registers);
      for (const [off, reg] of node.ownRegisters) {
        merged.set(off, reg);
      }
      const maxRegEnd =
        node.ownMaxRegEnd > parent.maxRegEnd
          ? node.ownMaxRegEnd
          : parent.maxRegEnd;
      resolvedByName.set(node.name, {
        addressBlocks,
        registers: merged,
        maxRegEnd,
      });
    }

    return ok(resolvedByName.get(start.name)!);
  };

  const peripherals: SvdPeripheralBlock[] = [];
  for (const raw of rawPeripherals) {
    const resolved = resolvePeripheralIteratively(raw);
    if (!resolved.ok) return resolved;
    const { addressBlocks, registers, maxRegEnd } = resolved.value;
    const effectiveBlocks: readonly SvdAddressBlockRange[] =
      addressBlocks !== null
        ? addressBlocks
        : [
            {
              offset: 0n,
              size:
                maxRegEnd > DEFAULT_UNDECLARED_SPAN
                  ? maxRegEnd
                  : DEFAULT_UNDECLARED_SPAN,
            },
          ];
    if (raw.ownAddressBlocks === null && effectiveBlocks.length > 0) {
      const intervalErr = chargeExpandedChars(
        effectiveBlocks.length * CHAR_COST_PER_EXPANDED_INTERVAL,
      );
      if (intervalErr !== null) return err(intervalErr);
    }
    peripherals.push({
      name: raw.name,
      baseAddress: raw.baseAddress,
      addressBlocks: effectiveBlocks,
      registers,
    });
  }

  peripherals.sort((a, b) =>
    a.baseAddress < b.baseAddress ? -1 : a.baseAddress > b.baseAddress ? 1 : 0,
  );
  buildSvdIntervalIndex(peripherals);
  return ok({ peripherals, skipped });
};

export type SvdAddressMatch =
  | {
      readonly ambiguous: false;
      readonly candidatePeripherals: readonly [];
      readonly peripheralName: string;
      readonly peripheralBase: bigint;
      readonly registerOffset: bigint;
      readonly registerName: string | null;
    }
  | {
      readonly ambiguous: true;
      readonly candidatePeripherals: readonly string[];
      readonly peripheralName: null;
      readonly peripheralBase: null;
      readonly registerOffset: null;
      readonly registerName: null;
    };

export const matchSvdAddress = (
  peripherals: readonly SvdPeripheralBlock[],
  address: bigint,
): SvdAddressMatch | null => {
  if (peripherals.length === 0) return null;
  const index = buildSvdIntervalIndex(peripherals);
  const { intervals, matchCache } = index;
  if (intervals.length === 0) return null;
  if (
    index.lastAmbiguousSpan !== null &&
    address >= index.lastAmbiguousSpan.start &&
    address < index.lastAmbiguousSpan.end
  ) {
    return index.lastAmbiguousSpan.match;
  }
  if (matchCache.has(address)) {
    return matchCache.get(address) ?? null;
  }

  const remember = (result: SvdAddressMatch | null): SvdAddressMatch | null => {
    const weight = 1 + (result?.candidatePeripherals.length ?? 0);
    if (weight > MATCH_CACHE_MAX_REF_WEIGHT) {
      return result;
    }
    if (
      matchCache.size >= MATCH_CACHE_CAPACITY ||
      index.cachedRefWeight + weight > MATCH_CACHE_MAX_REF_WEIGHT
    ) {
      matchCache.clear();
      index.cachedRefWeight = 0;
    }
    matchCache.set(address, result);
    index.cachedRefWeight += weight;
    return result;
  };

  const candidateIdx =
    partitionPoint(
      intervals.length,
      (mid) => intervals[mid]!.start <= address,
    ) - 1;
  if (candidateIdx < 0) return remember(null);

  let spanStart = 0n;
  let spanEnd =
    candidateIdx + 1 < intervals.length
      ? intervals[candidateIdx + 1]!.start
      : MAX_ADDR_SPACE_END;
  const matchedByRank = new Map<number, SvdPeripheralBlock>();
  for (let i = candidateIdx; i >= 0; i -= 1) {
    const cur = intervals[i]!;
    if (cur.prefixMaxEnd <= address) {
      if (cur.prefixMaxEnd > spanStart) spanStart = cur.prefixMaxEnd;
      break;
    }
    if (address < cur.end) {
      if (cur.start > spanStart) spanStart = cur.start;
      if (cur.end < spanEnd) spanEnd = cur.end;
      matchedByRank.set(cur.nameRank, cur.peripheral);
    } else if (cur.end > spanStart) {
      spanStart = cur.end;
    }
  }
  if (matchedByRank.size === 0) return remember(null);
  if (matchedByRank.size > 1) {
    const sortedRanks = [...matchedByRank.keys()].sort((a, b) => a - b);
    const ambiguousMatch: SvdAddressMatch = {
      ambiguous: true,
      candidatePeripherals: sortedRanks.map(
        (rank) => matchedByRank.get(rank)!.name,
      ),
      peripheralName: null,
      peripheralBase: null,
      registerOffset: null,
      registerName: null,
    };
    index.lastAmbiguousSpan = {
      start: spanStart,
      end: spanEnd,
      match: ambiguousMatch,
    };
    return remember(ambiguousMatch);
  }

  const [only] = matchedByRank.values();
  const offset = address - only!.baseAddress;
  const exact = only!.registers.get(offset);
  return remember({
    ambiguous: false,
    candidatePeripherals: [],
    peripheralName: only!.name,
    peripheralBase: only!.baseAddress,
    registerOffset: offset,
    registerName: exact?.name ?? null,
  });
};

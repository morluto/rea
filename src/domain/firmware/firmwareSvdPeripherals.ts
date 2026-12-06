import type { Element } from "@xmldom/xmldom";
import { Budget } from "../budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
  xmlTrimmedAttribute,
} from "../xmlDocument.js";
import {
  DEFAULT_SVD_EXPANDED_CHARS,
  DEFAULT_SVD_XML_NODES,
} from "./firmwareMmio.js";
import {
  CHAR_COST_PER_WORK_ITEM,
  countSvdDimPlaceholders,
  createSvdTreeCaches,
  formatSvdDimName,
  getPrunedSvdTreeChildren,
  mergeSvdTreeChildren,
  parseSvdBigUint,
  parseSvdBitWidth,
  projectedSvdDimNameLength,
  readCachedSvdBitWidth,
  readCachedSvdDimSpec,
  resolveSvdDimTokens,
  type SvdExpandedRegister,
  type SvdStepCharger,
  type SvdTreeBudgets,
} from "./firmwareSvdDim.js";
import { expandSvdRegisterTree } from "./firmwareSvdRegisterTree.js";
import { readSvdDeviceElement } from "./firmwareSvdXml.js";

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
  readonly groupName?: string | null;
  readonly hasDeclaredAddressBlocks?: boolean;
  readonly rawAddressBlocks?: readonly SvdAddressBlockRange[];
  readonly expandedRegisters?: readonly SvdExpandedRegister[];
  readonly inferredByteSpan?: bigint;
}

export interface ParsedSvdPeripheralMap {
  readonly deviceName?: string | null;
  readonly hasPeripheralsSection?: boolean;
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

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_ADDR_SPACE_END = 0x1_0000_0000_0000_0000n;
const MAX_SKIPPED_DIAGNOSTICS = 32;
const DEFAULT_UNDECLARED_SPAN = 0x1000n;
// not-an-allowance: bounded memoization table evicted on overflow
const MATCH_CACHE_CAPACITY = 4096;
// not-an-allowance: bounds total cached reference slots across matchCache entries
const MATCH_CACHE_MAX_REF_WEIGHT = 16_384;

const intervalIndexCache = new WeakMap<
  readonly SvdPeripheralBlock[],
  CachedSvdIndex
>();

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

interface RawPeripheral {
  readonly name: string;
  readonly derivedFrom: string | null;
  readonly baseAddress: bigint;
  readonly ownSizeBits: number | null;
  readonly ownGroupName: string | null;
  readonly hasOwnAddressBlocks: boolean;
  readonly ownRawAddressBlocks: readonly SvdAddressBlockRange[] | null;
  readonly ownAddressBlocks: readonly SvdAddressBlockRange[] | null;
  readonly ownRegChildren: readonly Element[];
}

interface ResolvedLayout {
  readonly defaultBits: number;
  readonly groupName: string | null;
  readonly hasDeclaredAddressBlocks: boolean;
  readonly rawAddressBlocks: readonly SvdAddressBlockRange[] | null;
  readonly addressBlocks: readonly SvdAddressBlockRange[] | null;
  readonly mergedRegChildren: readonly Element[];
  readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
  readonly expandedRegisters: readonly SvdExpandedRegister[];
  readonly maxRegEnd: bigint;
  readonly inferredByteSpan: bigint;
}

const byteWidthForBits = (bits: number): bigint =>
  BigInt(Math.max(1, Math.ceil(bits / 8)));

const indexExpandedRegisters = (
  expanded: readonly SvdExpandedRegister[],
  defaultBits: number,
  skipped: string[],
  peripheralName: string,
): {
  readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
  readonly validExpanded: readonly SvdExpandedRegister[];
  readonly maxRegEnd: bigint;
  readonly inferredByteSpan: bigint;
} => {
  const registers = new Map<bigint, SvdRegisterDescriptor>();
  const validExpanded: SvdExpandedRegister[] = [];
  let maxRegEnd = 4n;
  let inferredByteSpan = 0n;
  for (const reg of expanded) {
    const effectiveBits = reg.sizeBits ?? defaultBits;
    const byteWidth = byteWidthForBits(effectiveBits);
    if (reg.offset + byteWidth > MAX_ADDR_SPACE_END) {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped <register> (${reg.name}) in ${peripheralName} outside 64-bit address range.`,
        );
      }
      continue;
    }
    validExpanded.push(reg);
    const end = reg.offset + byteWidth;
    if (end > maxRegEnd) maxRegEnd = end;
    if (end > inferredByteSpan) inferredByteSpan = end;
    const descriptorSize =
      reg.sizeBits !== null && reg.sizeBits <= 64 ? reg.sizeBits : null;
    const prior = registers.get(reg.offset);
    if (prior !== undefined && prior.name !== reg.name) {
      registers.set(reg.offset, { name: null, sizeBits: descriptorSize });
    } else if (prior === undefined) {
      registers.set(reg.offset, { name: reg.name, sizeBits: descriptorSize });
    }
  }
  return { registers, validExpanded, maxRegEnd, inferredByteSpan };
};

const parsePeripheralAddressBlocks = (spec: {
  readonly pEl: Element;
  readonly pName: string;
  readonly instanceCount: number;
  readonly strictAddressBlocks: boolean;
  readonly chargeSteps: SvdStepCharger;
  readonly skipped: string[];
}): Result<
  {
    readonly hasOwnAddressBlocks: boolean;
    readonly ownRawAddressBlocks: readonly SvdAddressBlockRange[] | null;
    readonly ownAddressBlocks: readonly SvdAddressBlockRange[] | null;
  },
  SvdPeripheralParseError
> => {
  const blockEls = xmlChildrenNamed(spec.pEl, "addressBlock");
  if (blockEls.length === 0) {
    return ok({
      hasOwnAddressBlocks: false,
      ownRawAddressBlocks: null,
      ownAddressBlocks: null,
    });
  }
  const bulkErr = spec.chargeSteps(
    spec.instanceCount * blockEls.length,
    CHAR_COST_PER_WORK_ITEM,
  );
  if (bulkErr !== null) return err(bulkErr);
  const rawBlocks: SvdAddressBlockRange[] = [];
  for (const ab of blockEls) {
    const rawOffText = xmlFirstChildTrimmedText(ab, "offset");
    const abOff = rawOffText === null ? 0n : parseSvdBigUint(rawOffText);
    const abSize = parseSvdBigUint(
      xmlFirstChildTrimmedText(ab, "size"),
      MAX_ADDR_SPACE_END,
    );
    if (
      abOff === null ||
      abSize === null ||
      abSize <= 0n ||
      abOff + abSize > MAX_ADDR_SPACE_END
    ) {
      if (spec.strictAddressBlocks) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD peripheral '${spec.pName}' has invalid addressBlock offset or size.`,
          ),
        );
      }
      if (spec.skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        spec.skipped.push(
          `Skipped <addressBlock> in ${spec.pName} with invalid or out-of-64-bit-range <offset>/<size>.`,
        );
      }
      continue;
    }
    const usage = xmlFirstChildTrimmedText(ab, "usage")?.toLowerCase() ?? null;
    if (usage === "reserved") continue;
    rawBlocks.push({ offset: abOff, size: abSize });
  }
  return ok({
    hasOwnAddressBlocks: true,
    ownRawAddressBlocks: rawBlocks,
    ownAddressBlocks: coalesceAddressBlocks([...rawBlocks]),
  });
};

export interface ParseSvdPeripheralMapOptions {
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
  readonly maxExpandedRegisters?: number;
  readonly maxExpansionSteps?: number;
  readonly includeDetails?: boolean;
  readonly strictAddressBlocks?: boolean;
}

/** Parse CMSIS-SVD `<peripheral>` base addresses, `<addressBlock>` intervals, `<cluster>`/`<dim>` layouts, and `<register>` offsets under bounded XML budgets. */
export const parseSvdPeripheralMap = (
  svdXml: string,
  options?: ParseSvdPeripheralMapOptions,
): Result<ParsedSvdPeripheralMap, SvdPeripheralParseError> => {
  const maxXmlNodes = options?.maxXmlNodes ?? DEFAULT_SVD_XML_NODES;
  const maxExpandedChars =
    options?.maxExpandedChars ?? DEFAULT_SVD_EXPANDED_CHARS;
  const maxExpandedRegisters = options?.maxExpandedRegisters;
  const maxExpansionSteps = options?.maxExpansionSteps;
  const includeDetails = options?.includeDetails ?? false;
  const strictAddressBlocks = options?.strictAddressBlocks ?? false;

  const root = readSvdDeviceElement(svdXml, maxXmlNodes);
  if (!root.ok) return root;
  const deviceName = xmlFirstChildTrimmedText(root.value, "name");
  const deviceDefaultBits =
    parseSvdBitWidth(xmlFirstChildTrimmedText(root.value, "size")) ?? 32;
  const peripheralsEl = xmlFirstChildNamed(root.value, "peripherals");
  const skipped: string[] = [];
  if (peripheralsEl === undefined) {
    const empty: readonly SvdPeripheralBlock[] = [];
    buildSvdIntervalIndex(empty);
    return ok({
      deviceName,
      hasPeripheralsSection: false,
      peripherals: empty,
      skipped,
    });
  }

  const expandedBudget = new Budget(maxExpandedChars);
  const chargeExpandedChars = (
    chars: number,
  ): SvdPeripheralParseError | null => {
    const required = expandedBudget.used + chars;
    if (!expandedBudget.tryCharge(chars)) {
      return decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD peripheral, address-block, and register expansion exceeded max_svd_expanded_chars (${String(maxExpandedChars)}).`,
        {
          name: "max_svd_expanded_chars",
          maximum: maxExpandedChars,
          required,
        },
      );
    }
    return null;
  };
  const stepsBudget =
    maxExpansionSteps !== undefined ? new Budget(maxExpansionSteps) : null;
  const chargeExpansionSteps: SvdStepCharger = (
    steps: number,
    fallbackCharWeight = 1,
  ): SvdPeripheralParseError | null => {
    if (stepsBudget === null) {
      return fallbackCharWeight > 0
        ? chargeExpandedChars(steps * fallbackCharWeight)
        : null;
    }
    const required = stepsBudget.used + steps;
    if (!stepsBudget.tryCharge(steps)) {
      return decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD expansion exceeded max_svd_expansion_steps (${String(maxExpansionSteps)}).`,
        {
          name: "max_svd_expansion_steps",
          maximum: maxExpansionSteps!,
          required,
        },
      );
    }
    return null;
  };
  const registersBudget =
    maxExpandedRegisters !== undefined
      ? new Budget(maxExpandedRegisters)
      : null;
  const chargeExpandedRegisters = (
    count: number,
  ): SvdPeripheralParseError | null => {
    if (registersBudget === null) return null;
    const required = registersBudget.used + count;
    if (!registersBudget.tryCharge(count)) {
      return decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD register expansion exceeded max_svd_expanded_registers (${String(maxExpandedRegisters)}).`,
        {
          name: "max_svd_expanded_registers",
          maximum: maxExpandedRegisters!,
          required,
        },
      );
    }
    return null;
  };
  const treeBudgets: SvdTreeBudgets = {
    chargeChars: chargeExpandedChars,
    chargeSteps: chargeExpansionSteps,
    chargeRegisters: chargeExpandedRegisters,
  };

  const caches = createSvdTreeCaches();
  const peripheralElements = xmlChildrenNamed(peripheralsEl, "peripheral");
  const rawPeripherals: RawPeripheral[] = [];
  const byName = new Map<string, RawPeripheral>();
  const templateAliases = new Map<string, string>();

  for (const pEl of peripheralElements) {
    const pName = xmlFirstChildTrimmedText(pEl, "name");
    const base = parseSvdBigUint(xmlFirstChildTrimmedText(pEl, "baseAddress"));
    if (pName === null || base === null) {
      if (pName !== null) {
        const limitErr = chargeExpandedChars(pName.length);
        if (limitErr !== null) return err(limitErr);
      }
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped CMSIS-SVD <peripheral> (${pName ?? "unnamed"}) without a valid non-negative <baseAddress>.`,
        );
      }
      continue;
    }

    const dimOutcome = readCachedSvdDimSpec(pEl, caches);
    if (dimOutcome.kind === "invalid") {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped SVD peripheral '${pName}' with unsupported dim/dimIncrement bounds.`,
        );
      }
      continue;
    }
    const dimSpec = dimOutcome.kind === "valid" ? dimOutcome.spec : null;
    const count = dimSpec === null ? 1 : dimSpec.dim;
    let tokens: readonly string[] = [""];
    if (dimSpec !== null) {
      const tokensRes = resolveSvdDimTokens(
        pEl,
        count,
        chargeExpandedChars,
        caches.dimTokenCache,
      );
      if (!tokensRes.ok) return tokensRes;
      tokens = tokensRes.value;
    }

    const groupName = xmlFirstChildTrimmedText(pEl, "groupName");
    const placeholderCount =
      dimSpec === null ? 0 : countSvdDimPlaceholders(pName);
    const periphStepErr = chargeExpansionSteps(count, 0);
    if (periphStepErr !== null) return err(periphStepErr);
    let nameChars = 0;
    for (let idx = 0; idx < count; idx += 1) {
      const token = tokens[idx] ?? String(idx);
      const len =
        dimSpec === null
          ? pName.length
          : projectedSvdDimNameLength(pName, placeholderCount, token);
      nameChars += len + (includeDetails ? (groupName?.length ?? 0) : 0);
    }
    const nameErr = chargeExpandedChars(nameChars);
    if (nameErr !== null) return err(nameErr);

    const blocksRes = parsePeripheralAddressBlocks({
      pEl,
      pName,
      instanceCount: count,
      strictAddressBlocks,
      chargeSteps: chargeExpansionSteps,
      skipped,
    });
    if (!blocksRes.ok) return blocksRes;

    const regsEl = xmlFirstChildNamed(pEl, "registers");
    let ownRegChildren: readonly Element[] = [];
    if (regsEl !== undefined) {
      const prunedRes = getPrunedSvdTreeChildren(
        regsEl,
        caches,
        chargeExpansionSteps,
        skipped,
      );
      if (!prunedRes.ok) return prunedRes;
      ownRegChildren = prunedRes.value;
    }

    const derivedFrom = xmlTrimmedAttribute(pEl, "derivedFrom");
    const ownSizeBits = readCachedSvdBitWidth(pEl, caches);
    const step = dimSpec?.dimIncrement ?? 0n;

    for (let idx = 0; idx < count; idx += 1) {
      const token = tokens[idx] ?? String(idx);
      const instanceName: string =
        dimSpec === null ? pName : formatSvdDimName(pName, token);
      const instanceBase = base + BigInt(idx) * step;
      if (instanceBase > MAX_UINT64) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD peripheral '${instanceName}' baseAddress exceeds 64-bit address bounds.`,
          ),
        );
      }
      if (byName.has(instanceName)) {
        return err(
          malformedInput(
            "cmsis-svd",
            `Duplicate CMSIS-SVD <peripheral> name ${instanceName}.`,
          ),
        );
      }
      if (idx === 0 && instanceName !== pName && !templateAliases.has(pName)) {
        templateAliases.set(pName, instanceName);
      }
      const entry: RawPeripheral = {
        name: instanceName,
        derivedFrom,
        baseAddress: instanceBase,
        ownSizeBits,
        ownGroupName: groupName,
        hasOwnAddressBlocks: blocksRes.value.hasOwnAddressBlocks,
        ownRawAddressBlocks: blocksRes.value.ownRawAddressBlocks,
        ownAddressBlocks: blocksRes.value.ownAddressBlocks,
        ownRegChildren,
      };
      rawPeripherals.push(entry);
      byName.set(instanceName, entry);
    }
  }

  for (const templateName of templateAliases.keys()) {
    if (byName.has(templateName)) templateAliases.delete(templateName);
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
      const canonicalParent =
        templateAliases.get(cursor.derivedFrom) ?? cursor.derivedFrom;
      const nextParent = byName.get(canonicalParent);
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
      const canonicalParent =
        node.derivedFrom === null
          ? null
          : (templateAliases.get(node.derivedFrom) ?? node.derivedFrom);
      const parent =
        canonicalParent === null
          ? null
          : (resolvedByName.get(canonicalParent) ?? null);
      const defaultBits =
        node.ownSizeBits ?? parent?.defaultBits ?? deviceDefaultBits;
      const groupName = node.ownGroupName ?? parent?.groupName ?? null;
      const hasDeclaredAddressBlocks =
        node.hasOwnAddressBlocks || (parent?.hasDeclaredAddressBlocks ?? false);
      const addressBlocks = node.hasOwnAddressBlocks
        ? node.ownAddressBlocks
        : (parent?.addressBlocks ?? null);
      const rawAddressBlocks = node.hasOwnAddressBlocks
        ? node.ownRawAddressBlocks
        : (parent?.rawAddressBlocks ?? null);

      if (
        node.ownRegChildren.length === 0 &&
        parent !== null &&
        defaultBits === parent.defaultBits
      ) {
        if (includeDetails && parent.expandedRegisters.length > 0) {
          const stepErr = chargeExpansionSteps(
            parent.expandedRegisters.length,
            0,
          );
          if (stepErr !== null) return err(stepErr);
          const regErr = chargeExpandedRegisters(
            parent.expandedRegisters.length,
          );
          if (regErr !== null) return err(regErr);
          let inheritedChars = 0;
          for (const reg of parent.expandedRegisters) {
            inheritedChars +=
              node.name.length * 2 +
              reg.name.length +
              (reg.description?.length ?? reg.name.length) +
              4;
          }
          const charErr = chargeExpandedChars(inheritedChars);
          if (charErr !== null) return err(charErr);
        }
        resolvedByName.set(node.name, {
          defaultBits,
          groupName,
          hasDeclaredAddressBlocks,
          rawAddressBlocks,
          addressBlocks,
          mergedRegChildren: parent.mergedRegChildren,
          registers: parent.registers,
          expandedRegisters: parent.expandedRegisters,
          maxRegEnd: parent.maxRegEnd,
          inferredByteSpan: parent.inferredByteSpan,
        });
        continue;
      }

      const mergedRes = mergeSvdTreeChildren(
        parent?.mergedRegChildren ?? [],
        node.ownRegChildren,
        chargeExpansionSteps,
        caches,
      );
      if (!mergedRes.ok) return mergedRes;
      const expandedRes = expandSvdRegisterTree(mergedRes.value, {
        peripheralName: node.name,
        peripheralElements,
        budgets: treeBudgets,
        caches,
        skipped,
        includeDescriptions: includeDetails,
      });
      if (!expandedRes.ok) return expandedRes;
      const indexed = indexExpandedRegisters(
        expandedRes.value,
        defaultBits,
        skipped,
        node.name,
      );
      resolvedByName.set(node.name, {
        defaultBits,
        groupName,
        hasDeclaredAddressBlocks,
        rawAddressBlocks,
        addressBlocks,
        mergedRegChildren: mergedRes.value,
        registers: indexed.registers,
        expandedRegisters: indexed.validExpanded,
        maxRegEnd: indexed.maxRegEnd,
        inferredByteSpan: indexed.inferredByteSpan,
      });
    }

    return ok(resolvedByName.get(start.name)!);
  };

  const peripherals: SvdPeripheralBlock[] = [];
  for (const raw of rawPeripherals) {
    const resolved = resolvePeripheralIteratively(raw);
    if (!resolved.ok) return resolved;
    const layout = resolved.value;
    const effectiveBlocks: readonly SvdAddressBlockRange[] =
      layout.addressBlocks !== null
        ? layout.addressBlocks
        : [
            {
              offset: 0n,
              size:
                layout.maxRegEnd > DEFAULT_UNDECLARED_SPAN
                  ? layout.maxRegEnd
                  : DEFAULT_UNDECLARED_SPAN,
            },
          ];
    if (!raw.hasOwnAddressBlocks) {
      const intervalCount = Math.max(
        effectiveBlocks.length,
        layout.rawAddressBlocks?.length ?? 0,
      );
      if (intervalCount > 0) {
        const intervalErr = chargeExpansionSteps(
          intervalCount,
          CHAR_COST_PER_WORK_ITEM,
        );
        if (intervalErr !== null) return err(intervalErr);
      }
    }
    peripherals.push({
      name: raw.name,
      baseAddress: raw.baseAddress,
      addressBlocks: effectiveBlocks,
      registers: layout.registers,
      ...(includeDetails
        ? {
            groupName: layout.groupName,
            hasDeclaredAddressBlocks: layout.hasDeclaredAddressBlocks,
            rawAddressBlocks: layout.rawAddressBlocks ?? [],
            expandedRegisters: layout.expandedRegisters,
            inferredByteSpan: layout.inferredByteSpan,
          }
        : {}),
    });
  }

  peripherals.sort((a, b) =>
    a.baseAddress < b.baseAddress ? -1 : a.baseAddress > b.baseAddress ? 1 : 0,
  );
  buildSvdIntervalIndex(peripherals);
  return ok({
    deviceName,
    hasPeripheralsSection: true,
    peripherals,
    skipped,
  });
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

/** Resolve `address` to a CMSIS-SVD peripheral `<addressBlock>` and exact register offset using an augmented interval index. */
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

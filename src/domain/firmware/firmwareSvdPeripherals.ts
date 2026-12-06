import type { Element } from "@xmldom/xmldom";
import { Budget } from "../budget.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
} from "../xmlDocument.js";
import {
  DEFAULT_SVD_EXPANDED_CHARS,
  DEFAULT_SVD_XML_NODES,
} from "./firmwareMmio.js";
import {
  DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
  DEFAULT_BITFIELD_SVD_XML_BYTES,
  DEFAULT_BITFIELD_SVD_XML_NODES,
  MAX_BITFIELD_SVD_XML_BYTES,
} from "./firmwareRegisterBitfields.js";
import type {
  ParsedSvdBitfieldCatalog,
  RawPeripheralTemplate,
  SvdAddressBlockRange,
  SvdBitfieldParseError,
  SvdClusterTemplate,
  SvdRegisterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfieldTypes.js";
import {
  buildResolvedSvdCatalogSteps,
  chargeSvdChars,
  resolveSvdPeripheralLayoutsSteps,
  type PeriphScopeState,
  type RawPeriph,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { instantiatePeripheralTemplatesSteps } from "./firmwareSvdClusters.js";
import { parseRegisterOwnFieldsSteps } from "./firmwareSvdFieldXml.js";
import {
  parseDimSpec,
  parseExplicitBitWidth,
  parseSvdAccess,
  parseSvdUint,
} from "./firmwareSvdValueParsers.js";
import { readSvdDeviceElement } from "./firmwareSvdXml.js";

export interface SvdRegisterDescriptor {
  readonly name: string | null;
  readonly sizeBits: number | null;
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

interface TemplateParseOptions {
  readonly pName: string;
  readonly budget: SvdCharBudget;
  readonly parseFields: boolean;
  readonly strictBitWidth64: boolean;
  readonly skipped?: string[];
}

const MAX_ADDR_SPACE_END = 0x1_0000_0000_0000_0000n;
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

const recordSkipped = (skipped: string[] | undefined, msg: string): void => {
  if (skipped !== undefined && skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
    skipped.push(msg);
  }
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

const collectOwnAddressBlocks = (
  pEl: Element,
  pName: string,
  budget: SvdCharBudget,
  skipped: string[] | undefined,
): Result<readonly SvdAddressBlockRange[] | null, SvdBitfieldParseError> => {
  const blockEls = xmlChildrenNamed(pEl, "addressBlock");
  if (blockEls.length === 0) return ok(null);
  const rawBlocks: SvdAddressBlockRange[] = [];
  for (const ab of blockEls) {
    const rawOffText = xmlFirstChildTrimmedText(ab, "offset");
    const abOff = rawOffText === null ? 0n : parseSvdUint(rawOffText);
    const abSize = parseSvdUint(
      xmlFirstChildTrimmedText(ab, "size"),
      MAX_ADDR_SPACE_END,
    );
    if (
      abOff === null ||
      abSize === null ||
      abSize <= 0n ||
      abOff + abSize > MAX_ADDR_SPACE_END
    ) {
      recordSkipped(
        skipped,
        `Skipped <addressBlock> in ${pName} with invalid or out-of-64-bit-range <offset>/<size>.`,
      );
      continue;
    }
    const limitErr = chargeSvdChars(budget, CHAR_COST_PER_EXPANDED_INTERVAL);
    if (limitErr !== null) return err(limitErr);
    rawBlocks.push({ offset: abOff, size: abSize });
  }
  return ok(coalesceAddressBlocks(rawBlocks));
};

function* parseRegisterTemplateSteps(
  rEl: Element,
  defaults: TemplateParseOptions,
): Generator<
  "step",
  Result<SvdRegisterTemplate | null, SvdBitfieldParseError>,
  void
> {
  const rNameRaw = xmlFirstChildTrimmedText(rEl, "name");
  const relOff = parseSvdUint(xmlFirstChildTrimmedText(rEl, "addressOffset"));
  if (rNameRaw === null || relOff === null) {
    recordSkipped(
      defaults.skipped,
      `Skipped <register> (${rNameRaw ?? "unnamed"}) in ${defaults.pName} without a valid <addressOffset>.`,
    );
    return ok(null);
  }
  const ownBitRes = parseExplicitBitWidth(
    rEl,
    `${defaults.pName}.${rNameRaw}`,
    defaults.strictBitWidth64,
  );
  if (!ownBitRes.ok) return ownBitRes;
  const byteWidth = BigInt(Math.max(1, (ownBitRes.value ?? 32) >> 3));
  if (!defaults.parseFields && relOff + byteWidth > MAX_ADDR_SPACE_END) {
    recordSkipped(
      defaults.skipped,
      `Skipped <register> (${rNameRaw}) in ${defaults.pName} without a valid <addressOffset>.`,
    );
    return ok(null);
  }
  const dimRes = parseDimSpec(rEl, rNameRaw, defaults.budget);
  if (!dimRes.ok) return dimRes;
  const ownAcc = parseSvdAccess(xmlFirstChildTrimmedText(rEl, "access"));
  const derivedAttr = (rEl.getAttribute("derivedFrom") ?? "").trim();
  if (!defaults.parseFields) {
    return ok({
      dim: dimRes.value,
      relOff,
      ownBitWidth: ownBitRes.value,
      ownAccess: ownAcc,
      derivedAttr,
      hasOwnFields: false,
      ownFields: [],
    });
  }
  const parsedFields = yield* parseRegisterOwnFieldsSteps(
    rEl,
    {
      pName: defaults.pName,
      rName: rNameRaw,
      maxBitWidth: ownBitRes.value ?? 64,
    },
    defaults.budget,
  );
  if (!parsedFields.ok) return parsedFields;
  return ok({
    dim: dimRes.value,
    relOff,
    ownBitWidth: ownBitRes.value,
    ownAccess: ownAcc,
    derivedAttr,
    hasOwnFields: parsedFields.value.hasOwnFields,
    ownFields: parsedFields.value.fields,
    ...(parsedFields.value.fieldItems === undefined
      ? {}
      : { ownFieldItems: parsedFields.value.fieldItems }),
  });
}

function* parseScopeTemplateSteps(
  containerEl: Element,
  defaults: TemplateParseOptions,
): Generator<"step", Result<SvdScopeTemplate, SvdBitfieldParseError>, void> {
  const registers: SvdRegisterTemplate[] = [];
  let steps = 0;
  for (const rEl of xmlChildrenNamed(containerEl, "register")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const regRes = yield* parseRegisterTemplateSteps(rEl, defaults);
    if (!regRes.ok) return regRes;
    if (regRes.value !== null) registers.push(regRes.value);
  }
  const clusters: SvdClusterTemplate[] = [];
  for (const cEl of xmlChildrenNamed(containerEl, "cluster")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const cNameRaw = xmlFirstChildTrimmedText(cEl, "name");
    const cOff = parseSvdUint(xmlFirstChildTrimmedText(cEl, "addressOffset"));
    if (cNameRaw === null || cOff === null) continue;
    const dimRes = parseDimSpec(cEl, cNameRaw, defaults.budget);
    if (!dimRes.ok) return dimRes;
    const ownAccess = parseSvdAccess(xmlFirstChildTrimmedText(cEl, "access"));
    const ownBitRes = parseExplicitBitWidth(
      cEl,
      `${defaults.pName}.${cNameRaw}`,
      defaults.strictBitWidth64,
    );
    if (!ownBitRes.ok) return ownBitRes;
    const cDerivedAttr = (cEl.getAttribute("derivedFrom") ?? "").trim();
    const cDerived = cDerivedAttr.length > 0 ? cDerivedAttr : null;
    if (cDerived !== null) defaults.budget.hasDerivedCluster = true;
    const childScope = yield* parseScopeTemplateSteps(cEl, defaults);
    if (!childScope.ok) return childScope;
    clusters.push({
      rawName: cNameRaw,
      dim: dimRes.value,
      cOff,
      ownAccess,
      ownBitWidth: ownBitRes.value,
      derivedFrom: cDerived,
      scope: childScope.value,
    });
  }
  return ok({ registers, clusters });
}

function* parseSvdDocumentTemplatesSteps(
  peripheralsEl: Element,
  options: {
    readonly budget: SvdCharBudget;
    readonly parseFields: boolean;
    readonly strictBitWidth64: boolean;
    readonly collectAddressBlocks: boolean;
    readonly chargeBaseNameOnTemplate: boolean;
    readonly skipped?: string[];
  },
): Generator<
  "step",
  Result<RawPeripheralTemplate[], SvdBitfieldParseError>,
  void
> {
  const periphTpls: RawPeripheralTemplate[] = [];
  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pNameRaw = xmlFirstChildTrimmedText(pEl, "name");
    if (options.chargeBaseNameOnTemplate && pNameRaw !== null) {
      const nameLim = chargeSvdChars(options.budget, pNameRaw.length);
      if (nameLim !== null) return err(nameLim);
    }
    const baseVal = parseSvdUint(xmlFirstChildTrimmedText(pEl, "baseAddress"));
    if (pNameRaw === null || baseVal === null) {
      recordSkipped(
        options.skipped,
        `Skipped CMSIS-SVD <peripheral> (${pNameRaw ?? "unnamed"}) without a valid non-negative <baseAddress>.`,
      );
      continue;
    }
    const pDim = parseDimSpec(pEl, pNameRaw, options.budget);
    if (!pDim.ok) return pDim;
    const ownAccess = parseSvdAccess(xmlFirstChildTrimmedText(pEl, "access"));
    const ownBitRes = parseExplicitBitWidth(
      pEl,
      pNameRaw,
      options.strictBitWidth64,
    );
    if (!ownBitRes.ok) return ownBitRes;
    let ownAddressBlocks: readonly SvdAddressBlockRange[] | null | undefined;
    if (options.collectAddressBlocks) {
      const blocksRes = collectOwnAddressBlocks(
        pEl,
        pNameRaw,
        options.budget,
        options.skipped,
      );
      if (!blocksRes.ok) return blocksRes;
      ownAddressBlocks = blocksRes.value;
    }
    const regsEl = xmlFirstChildNamed(pEl, "registers");
    let rootScope: SvdScopeTemplate | null = null;
    if (regsEl !== undefined) {
      const tplRes = yield* parseScopeTemplateSteps(regsEl, {
        pName: pNameRaw,
        budget: options.budget,
        parseFields: options.parseFields,
        strictBitWidth64: options.strictBitWidth64,
        ...(options.skipped === undefined ? {} : { skipped: options.skipped }),
      });
      if (!tplRes.ok) return tplRes;
      rootScope = tplRes.value;
    }
    const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
    periphTpls.push({
      pNameRaw,
      pDim: pDim.value,
      baseVal,
      ownAccess,
      ownBitWidth: ownBitRes.value,
      ...(ownAddressBlocks === undefined ? {} : { ownAddressBlocks }),
      derivedFrom: derivedAttr.length > 0 ? derivedAttr : null,
      rootScope,
    });
  }
  return ok(periphTpls);
}

const buildOwnMmioOffsetMap = (
  raw: RawPeriph,
  scope: PeriphScopeState | undefined,
): {
  readonly ownOffsets: ReadonlyMap<bigint, SvdRegisterDescriptor>;
  readonly ownMaxRegEnd: bigint;
} => {
  const ownOffsets = new Map<bigint, SvdRegisterDescriptor>();
  let ownMaxRegEnd = 4n;
  for (const r of raw.ownRegisters) {
    const resolved: ResolvedRegisterEntry | null =
      scope?.localResolved.get(r.regKey) ?? null;
    const regName = resolved !== null ? resolved.displayName : r.displayName;
    const sizeBits =
      resolved !== null
        ? resolved.explicitBitWidth
        : (r.ownBitWidth ?? r.clusterBitWidth);
    const byteWidth = BigInt(Math.max(1, (sizeBits ?? 32) >> 3));
    const end = r.relOffset + byteWidth;
    if (end > MAX_ADDR_SPACE_END) continue;
    if (end > ownMaxRegEnd) ownMaxRegEnd = end;
    const prior = ownOffsets.get(r.relOffset);
    if (prior !== undefined && prior.name !== regName) {
      ownOffsets.set(r.relOffset, { name: null, sizeBits });
    } else if (prior === undefined) {
      ownOffsets.set(r.relOffset, { name: regName, sizeBits });
    }
  }
  return { ownOffsets, ownMaxRegEnd };
};

interface ResolvedMmioLayout {
  readonly addressBlocks: readonly SvdAddressBlockRange[] | null;
  readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
  readonly maxRegEnd: bigint;
}

const resolveMmioLayoutIteratively = (
  start: RawPeriph,
  rawByName: ReadonlyMap<string, RawPeriph>,
  scopeByPeriph: ReadonlyMap<string, PeriphScopeState>,
  memo: Map<string, ResolvedMmioLayout>,
): ResolvedMmioLayout => {
  const cached = memo.get(start.name);
  if (cached !== undefined) return cached;

  const chain: RawPeriph[] = [];
  let cursor: RawPeriph | undefined = start;
  while (cursor !== undefined && !memo.has(cursor.name)) {
    chain.push(cursor);
    cursor =
      cursor.derivedFrom === null
        ? undefined
        : rawByName.get(cursor.derivedFrom);
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    const { ownOffsets, ownMaxRegEnd } = buildOwnMmioOffsetMap(
      node,
      scopeByPeriph.get(node.name),
    );
    const ownBlocks = node.ownAddressBlocks ?? null;
    if (node.derivedFrom === null) {
      memo.set(node.name, {
        addressBlocks: ownBlocks,
        registers: ownOffsets,
        maxRegEnd: ownMaxRegEnd,
      });
      continue;
    }
    const parent = memo.get(node.derivedFrom)!;
    const addressBlocks = ownBlocks !== null ? ownBlocks : parent.addressBlocks;
    if (ownOffsets.size === 0) {
      memo.set(node.name, {
        addressBlocks,
        registers: parent.registers,
        maxRegEnd: parent.maxRegEnd,
      });
      continue;
    }
    if (parent.registers.size === 0) {
      memo.set(node.name, {
        addressBlocks,
        registers: ownOffsets,
        maxRegEnd: ownMaxRegEnd,
      });
      continue;
    }
    const merged = new Map<bigint, SvdRegisterDescriptor>(parent.registers);
    for (const [off, desc] of ownOffsets) merged.set(off, desc);
    memo.set(node.name, {
      addressBlocks,
      registers: merged,
      maxRegEnd:
        ownMaxRegEnd > parent.maxRegEnd ? ownMaxRegEnd : parent.maxRegEnd,
    });
  }
  return memo.get(start.name)!;
};

const assembleMmioPeripheralBlocks = (
  rawList: readonly RawPeriph[],
  rawByName: ReadonlyMap<string, RawPeriph>,
  scopeByPeriph: ReadonlyMap<string, PeriphScopeState>,
  budget: SvdCharBudget,
): Result<SvdPeripheralBlock[], SvdPeripheralParseError> => {
  const layoutMemo = new Map<string, ResolvedMmioLayout>();
  const peripherals: SvdPeripheralBlock[] = [];
  for (const raw of rawList) {
    const layout = resolveMmioLayoutIteratively(
      raw,
      rawByName,
      scopeByPeriph,
      layoutMemo,
    );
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
    // Charge inherited or default interval expansion before allocating index entries.
    if ((raw.ownAddressBlocks ?? null) === null && effectiveBlocks.length > 0) {
      const intervalErr = chargeSvdChars(
        budget,
        effectiveBlocks.length * CHAR_COST_PER_EXPANDED_INTERVAL,
      );
      if (intervalErr !== null) return err(intervalErr);
    }
    peripherals.push({
      name: raw.name,
      baseAddress: raw.base,
      addressBlocks: effectiveBlocks,
      registers: layout.registers,
    });
  }
  peripherals.sort((a, b) =>
    a.baseAddress < b.baseAddress ? -1 : a.baseAddress > b.baseAddress ? 1 : 0,
  );
  return ok(peripherals);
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

const runSyncSteps = <T>(gen: Generator<"step", T, void>): T => {
  while (true) {
    const next = gen.next();
    if (next.done) return next.value;
  }
};

/** Parse CMSIS-SVD `<peripheral>` base addresses, `<addressBlock>` intervals, and `<register>` offsets under bounded XML budgets. */
export const parseSvdPeripheralMap = (
  svdXml: string,
  options?: {
    readonly maxXmlNodes?: number;
    readonly maxExpandedChars?: number;
  },
): Result<ParsedSvdPeripheralMap, SvdPeripheralParseError> => {
  const maxXmlNodes = options?.maxXmlNodes ?? DEFAULT_SVD_XML_NODES;
  const maxExpandedChars =
    options?.maxExpandedChars ?? DEFAULT_SVD_EXPANDED_CHARS;

  const root = readSvdDeviceElement(svdXml, maxXmlNodes);
  if (!root.ok) return root;
  const peripheralsEl = xmlFirstChildNamed(root.value, "peripherals");
  const skipped: string[] = [];
  if (peripheralsEl === undefined) {
    const empty: readonly SvdPeripheralBlock[] = [];
    buildSvdIntervalIndex(empty);
    return ok({ peripherals: empty, skipped });
  }

  const budget: SvdCharBudget = {
    budget: new Budget(maxExpandedChars),
    chargePerItemPadding: false,
    skipPerHopOverhead: true,
  };
  const tplRes = runSyncSteps(
    parseSvdDocumentTemplatesSteps(peripheralsEl, {
      budget,
      parseFields: false,
      strictBitWidth64: false,
      collectAddressBlocks: true,
      chargeBaseNameOnTemplate: true,
      skipped,
    }),
  );
  if (!tplRes.ok) return tplRes;

  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];
  const unresolved = new Set<string>();
  const instErr = runSyncSteps(
    instantiatePeripheralTemplatesSteps(
      tplRes.value,
      budget,
      { rawByName, rawList, unresolved },
      { strictDuplicatePeripherals: true },
    ),
  );
  if (instErr !== null) return err(instErr);

  const layoutRes = runSyncSteps(
    resolveSvdPeripheralLayoutsSteps(rawList, rawByName, {
      deviceAccess: null,
      deviceBitWidth: 32,
      budget,
      initialUnresolved: unresolved,
      strictDerivedFrom: true,
    }),
  );
  if (!layoutRes.ok) return layoutRes;

  const assembled = assembleMmioPeripheralBlocks(
    rawList,
    rawByName,
    layoutRes.value.scopeByPeriph,
    budget,
  );
  if (!assembled.ok) return assembled;
  buildSvdIntervalIndex(assembled.value);
  return ok({ peripherals: assembled.value, skipped });
};

const parseSvdDeviceRoot = (options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
}): Result<Element, SvdBitfieldParseError> => {
  const maxXmlBytes = options.maxXmlBytes ?? DEFAULT_BITFIELD_SVD_XML_BYTES;
  const scanCap = Math.max(maxXmlBytes, MAX_BITFIELD_SVD_XML_BYTES);
  if (options.svdXml.length > scanCap) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml (at least ${String(options.svdXml.length)} UTF-8 bytes) exceeded max_svd_xml_bytes (${String(maxXmlBytes)}).`,
        {
          name: "max_svd_xml_bytes",
          maximum: maxXmlBytes,
        },
      ),
    );
  }
  const xmlBytes = Buffer.byteLength(options.svdXml, "utf8");
  if (xmlBytes > maxXmlBytes) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml (${String(xmlBytes)} UTF-8 bytes) exceeded max_svd_xml_bytes (${String(maxXmlBytes)}).`,
        {
          name: "max_svd_xml_bytes",
          maximum: maxXmlBytes,
          required: xmlBytes,
        },
      ),
    );
  }
  return readSvdDeviceElement(
    options.svdXml,
    options.maxXmlNodes ?? DEFAULT_BITFIELD_SVD_XML_NODES,
    "budget",
  );
};

/** Incrementally parse a CMSIS-SVD document into bitfield specifications indexed by peripheral and register address. */
export function* parseSvdBitfieldCatalogSteps(options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}): Generator<
  "step",
  Result<ParsedSvdBitfieldCatalog, SvdBitfieldParseError>,
  void
> {
  const rootRes = parseSvdDeviceRoot(options);
  if (!rootRes.ok) return rootRes;
  yield "step";
  const root = rootRes.value;
  const rootBitRes = parseExplicitBitWidth(root, "<device>");
  if (!rootBitRes.ok) return rootBitRes;
  const peripheralsEl = xmlFirstChildNamed(root, "peripherals");
  if (peripheralsEl === undefined) {
    return ok({
      totalRegistersParsed: 0,
      byAddress: new Map(),
      unresolvedDerivedFrom: [],
    });
  }
  const budget: SvdCharBudget = {
    budget: new Budget(
      options.maxExpandedChars ?? DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
    ),
  };
  const deviceAccess = parseSvdAccess(xmlFirstChildTrimmedText(root, "access"));
  const deviceBitWidth = rootBitRes.value ?? 32;
  const tplRes = yield* parseSvdDocumentTemplatesSteps(peripheralsEl, {
    budget,
    parseFields: true,
    strictBitWidth64: true,
    collectAddressBlocks: false,
    chargeBaseNameOnTemplate: false,
  });
  if (!tplRes.ok) return tplRes;

  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];
  const initialUnresolved = new Set<string>();
  const instErr = yield* instantiatePeripheralTemplatesSteps(
    tplRes.value,
    budget,
    { rawByName, rawList, unresolved: initialUnresolved },
  );
  if (instErr !== null) return err(instErr);
  return yield* buildResolvedSvdCatalogSteps(rawList, rawByName, {
    deviceAccess,
    deviceBitWidth,
    budget,
    initialUnresolved,
  });
}

/** Parse a CMSIS-SVD document synchronously into bitfield specifications indexed by peripheral and register address. */
export const parseSvdBitfieldCatalog = (options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}): Result<ParsedSvdBitfieldCatalog, SvdBitfieldParseError> =>
  runSyncSteps(parseSvdBitfieldCatalogSteps(options));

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

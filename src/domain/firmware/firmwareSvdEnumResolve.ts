import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  SvdBitfieldSpec,
  SvdFieldEnums,
  SvdRawEnumBlock,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  findEarlierBlockIndex,
  indexBlocksByName,
  markNewGlobalRegFields,
  recordUniqueEnumItem,
  regLookupKey,
} from "./firmwareSvdFieldXml.js";
import {
  EMPTY_ENUM_MAP,
  assembleFieldEnumsFromResolvedBlocksSteps,
  chargeBulkChars,
  mergeEnumMapsChargedSteps,
} from "./firmwareSvdValueParsers.js";

interface FoundEnumBlock {
  readonly fName: string;
  readonly fBlocks: readonly SvdRawEnumBlock[];
  readonly blockIndex: number;
  readonly block: SvdRawEnumBlock;
}

interface EnumBlockLoc extends FoundEnumBlock {
  readonly pName: string;
  readonly reg: ResolvedRegisterEntry;
  readonly key: string;
}

type UniqueFound = FoundEnumBlock | "AMBIGUOUS";
type UniqueLoc = EnumBlockLoc | "AMBIGUOUS";

interface FieldArrayEnumSummary {
  readonly hasDerived: boolean;
  readonly hasRegisterLocalDerived: boolean;
  readonly byFieldAndEnum: ReadonlyMap<string, FoundEnumBlock>;
  readonly byEnumInReg: ReadonlyMap<string, UniqueFound>;
  readonly namedBlocks: readonly FoundEnumBlock[];
}

interface PeriphEnumIndex {
  readonly by2Part: Map<string, UniqueLoc>;
  readonly by1Part: Map<string, UniqueLoc>;
}

const toLoc = (
  pName: string,
  reg: ResolvedRegisterEntry,
  found: FoundEnumBlock,
): EnumBlockLoc => ({
  ...found,
  pName,
  reg,
  key: compositeKey([pName, reg.regKey, found.fName, found.blockIndex]),
});

function* getFieldArraySummarySteps(
  fields: readonly SvdBitfieldSpec[],
  state: Pick<EnumResolveState, "summaryMap" | "blockIndexMap" | "budget">,
): Generator<
  "step",
  Result<FieldArrayEnumSummary, ParseFailureError<"limit">>,
  void
> {
  const cached = state.summaryMap.get(fields);
  if (cached !== undefined) return ok(cached);

  const byFieldAndEnum = new Map<string, FoundEnumBlock>();
  const byEnumInReg = new Map<string, UniqueFound>();
  const namedBlocks: FoundEnumBlock[] = [];
  let hasDerived = false;
  let hasRegisterLocalDerived = false;
  let steps = 0;

  for (const field of fields) {
    if ((++steps & 0x1ff) === 0) yield "step";
    const blocks = field.rawEnumBlocks;
    if (blocks === undefined || blocks.length === 0) continue;
    indexBlocksByName(blocks, state.blockIndexMap);
    for (let i = 0; i < blocks.length; i += 1) {
      if ((++steps & 0x1ff) === 0) yield "step";
      const b = blocks[i]!;
      if (b.derivedFrom !== null) {
        hasDerived = true;
        const dotCount = b.derivedFrom.split(".").length - 1;
        if (dotCount < 2) hasRegisterLocalDerived = true;
      }
      if (b.name === null) continue;
      const lim = chargeSvdChars(
        state.budget,
        field.name.length + b.name.length + 8,
      );
      if (lim !== null) return err(lim);
      const found: FoundEnumBlock = {
        fName: field.name,
        fBlocks: blocks,
        blockIndex: i,
        block: b,
      };
      byFieldAndEnum.set(compositeKey([field.name, b.name]), found);
      recordUniqueEnumItem(byEnumInReg, b.name, found);
      namedBlocks.push(found);
    }
  }

  const summary: FieldArrayEnumSummary = {
    hasDerived,
    hasRegisterLocalDerived,
    byFieldAndEnum,
    byEnumInReg,
    namedBlocks,
  };
  state.summaryMap.set(fields, summary);
  return ok(summary);
}

interface EnumResolveState {
  readonly rawList: readonly RawPeriph[];
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly summaryMap: WeakMap<
    readonly SvdBitfieldSpec[],
    FieldArrayEnumSummary
  >;
  readonly blockIndexMap: WeakMap<
    readonly SvdRawEnumBlock[],
    ReadonlyMap<string, readonly number[]>
  >;
  readonly periphIndex: Map<string, PeriphEnumIndex>;
  readonly globalBy1Part: Map<string, UniqueLoc>;
  readonly globalBy3Part: Map<string, UniqueLoc>;
  readonly blockMemo: Map<string, ReadonlyMap<bigint, string>>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
  steps: number;
}

const recordRegNamedEnumBlock = (
  state: EnumResolveState,
  pIdx: PeriphEnumIndex,
  loc: EnumBlockLoc,
  flags: {
    readonly isNewInPeriph: boolean;
    readonly isNewGlobal1: boolean;
    readonly isNewGlobal3: boolean;
  },
): void => {
  const eName = loc.block.name!;
  if (flags.isNewInPeriph) {
    recordUniqueEnumItem(pIdx.by2Part, compositeKey([loc.fName, eName]), loc);
    recordUniqueEnumItem(pIdx.by1Part, eName, loc);
    if (flags.isNewGlobal1) {
      recordUniqueEnumItem(state.globalBy1Part, eName, loc);
    }
  }
  if (flags.isNewGlobal3) {
    recordUniqueEnumItem(
      state.globalBy3Part,
      compositeKey([loc.reg.regKey, loc.fName, eName]),
      loc,
    );
  }
};

function* populateEnumIndicesSteps(
  state: EnumResolveState,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const seenGlobalArrays = new WeakSet<readonly SvdBitfieldSpec[]>();
  const seenGlobalByRegKey = new Map<
    string,
    WeakSet<readonly SvdBitfieldSpec[]>
  >();
  for (const p of state.rawList) {
    const regMap = state.periphMemo.get(p.name);
    if (regMap === undefined) continue;
    const pIdx: PeriphEnumIndex = { by2Part: new Map(), by1Part: new Map() };
    state.periphIndex.set(p.name, pIdx);
    const seenPeriphArrays = new WeakSet<readonly SvdBitfieldSpec[]>();

    for (const r of regMap.values()) {
      if ((++state.steps & 0x3ff) === 0) yield "step";
      const sumRes = yield* getFieldArraySummarySteps(r.fields, state);
      if (!sumRes.ok) return sumRes.error;
      if (sumRes.value.namedBlocks.length === 0) continue;
      const isNewInPeriph = !seenPeriphArrays.has(r.fields);
      seenPeriphArrays.add(r.fields);
      const isNewGlobal3 = markNewGlobalRegFields(
        seenGlobalByRegKey,
        r.regKey,
        r.fields,
      );
      if (!isNewInPeriph && !isNewGlobal3) continue;
      const flags = {
        isNewInPeriph,
        isNewGlobal1: isNewInPeriph && !seenGlobalArrays.has(r.fields),
        isNewGlobal3,
      };
      seenGlobalArrays.add(r.fields);

      for (const found of sumRes.value.namedBlocks) {
        if ((++state.steps & 0x3ff) === 0) yield "step";
        const lim = chargeSvdChars(
          state.budget,
          p.name.length + found.fName.length + found.block.name!.length + 8,
        );
        if (lim !== null) return lim;
        recordRegNamedEnumBlock(state, pIdx, toLoc(p.name, r, found), flags);
      }
    }
  }
  return null;
}

const findEarlierInSameField = (
  state: EnumResolveState,
  origin: EnumBlockLoc,
  eName: string,
): EnumBlockLoc | null => {
  const j = findEarlierBlockIndex(
    state.blockIndexMap.get(origin.fBlocks)?.get(eName),
    origin.blockIndex,
  );
  return j === null
    ? null
    : toLoc(origin.pName, origin.reg, {
        fName: origin.fName,
        fBlocks: origin.fBlocks,
        blockIndex: j,
        block: origin.fBlocks[j]!,
      });
};

const findInRegister = (
  state: EnumResolveState,
  pName: string,
  rKey: string,
  feKey: string,
): EnumBlockLoc | null => {
  const reg = state.periphMemo.get(pName)?.get(rKey);
  if (reg === undefined) return null;
  const hit = state.summaryMap.get(reg.fields)?.byFieldAndEnum.get(feKey);
  return hit === undefined ? null : toLoc(pName, reg, hit);
};

const pickUniqueLoc = (slot: UniqueLoc | undefined): EnumBlockLoc | null =>
  slot === undefined || slot === "AMBIGUOUS" ? null : slot;

const lookupDerivedEnumTarget = (
  state: EnumResolveState,
  origin: EnumBlockLoc,
  ref: string,
): EnumBlockLoc | null => {
  const parts = ref.split(".");
  if (parts.length === 1) {
    const eName = parts[0]!;
    const sameField = findEarlierInSameField(state, origin, eName);
    if (sameField !== null) return sameField;
    const inReg = state.summaryMap
      .get(origin.reg.fields)
      ?.byEnumInReg.get(eName);
    if (inReg !== undefined) {
      return inReg === "AMBIGUOUS"
        ? null
        : toLoc(origin.pName, origin.reg, inReg);
    }
    const inPeriph = state.periphIndex.get(origin.pName)?.by1Part.get(eName);
    return pickUniqueLoc(inPeriph ?? state.globalBy1Part.get(eName));
  }
  const fName = parts[parts.length - 2]!;
  const eName = parts[parts.length - 1]!;
  const feKey = compositeKey([fName, eName]);
  if (parts.length === 2) {
    const local =
      fName === origin.fName
        ? findEarlierInSameField(state, origin, eName)
        : findInRegister(state, origin.pName, origin.reg.regKey, feKey);
    return (
      local ??
      pickUniqueLoc(state.periphIndex.get(origin.pName)?.by2Part.get(feKey))
    );
  }
  if (parts.length === 3) {
    const rTarget = parts[0]!;
    const inClust =
      origin.reg.clusterPath.length > 0
        ? findInRegister(
            state,
            origin.pName,
            regLookupKey([...origin.reg.clusterPath, rTarget]),
            feKey,
          )
        : null;
    const rKey = regLookupKey([rTarget]);
    return (
      inClust ??
      findInRegister(state, origin.pName, rKey, feKey) ??
      pickUniqueLoc(state.globalBy3Part.get(compositeKey([rKey, fName, eName])))
    );
  }
  const regParts = parts.slice(0, -2);
  return (
    findInRegister(state, origin.pName, regLookupKey(regParts), feKey) ??
    findInRegister(state, regParts[0]!, regLookupKey(regParts.slice(1)), feKey)
  );
};

function* resolveBlockEntriesSteps(
  state: EnumResolveState,
  startLoc: EnumBlockLoc,
): Generator<
  "step",
  Result<ReadonlyMap<bigint, string>, ParseFailureError<"limit">>,
  void
> {
  const cached = state.blockMemo.get(startLoc.key);
  if (cached !== undefined) return ok(cached);
  if (startLoc.block.derivedFrom === null) {
    state.blockMemo.set(startLoc.key, startLoc.block.ownEntries);
    return ok(startLoc.block.ownEntries);
  }

  const chain: EnumBlockLoc[] = [];
  const seen = new Set<string>();
  let curr: EnumBlockLoc | null = startLoc;
  let baseMap: ReadonlyMap<bigint, string> = EMPTY_ENUM_MAP;

  while (curr !== null) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const memoHit = state.blockMemo.get(curr.key);
    if (memoHit !== undefined) {
      baseMap = memoHit;
      break;
    }
    if (curr.block.derivedFrom === null) {
      state.blockMemo.set(curr.key, curr.block.ownEntries);
      baseMap = curr.block.ownEntries;
      break;
    }
    const hopLim = chargeSvdChars(
      state.budget,
      curr.block.derivedFrom.length + 12,
    );
    if (hopLim !== null) return err(hopLim);
    chain.push(curr);
    seen.add(curr.key);
    const next: EnumBlockLoc | null = lookupDerivedEnumTarget(
      state,
      curr,
      curr.block.derivedFrom,
    );
    if (next === null || seen.has(next.key)) {
      state.unresolved.add(
        `${curr.pName}.${curr.reg.svdPath}.${curr.fName}->${curr.block.derivedFrom}`,
      );
      baseMap = EMPTY_ENUM_MAP;
      break;
    }
    curr = next;
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    const parts: ReadonlyMap<bigint, string>[] = [];
    if (baseMap.size > 0) parts.push(baseMap);
    if (node.block.ownEntries.size > 0) parts.push(node.block.ownEntries);
    const mergedRes = yield* mergeEnumMapsChargedSteps(parts, state.budget);
    if (!mergedRes.ok) return mergedRes;
    baseMap = mergedRes.value;
    state.blockMemo.set(node.key, baseMap);
  }
  return ok(baseMap);
}

function* resolveFieldDerivedEnumsSteps(
  state: EnumResolveState,
  scope: { readonly pName: string; readonly reg: ResolvedRegisterEntry },
  field: SvdBitfieldSpec,
): Generator<"step", Result<SvdFieldEnums, ParseFailureError<"limit">>, void> {
  const blocks = field.rawEnumBlocks ?? [];
  const resolvedBlocks: {
    readonly usage: SvdRawEnumBlock["usage"];
    readonly resolved: ReadonlyMap<bigint, string>;
  }[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const block = blocks[i]!;
    const loc = toLoc(scope.pName, scope.reg, {
      fName: field.name,
      fBlocks: blocks,
      blockIndex: i,
      block,
    });
    const entriesRes = yield* resolveBlockEntriesSteps(state, loc);
    if (!entriesRes.ok) return entriesRes;
    resolvedBlocks.push({ usage: block.usage, resolved: entriesRes.value });
  }
  return yield* assembleFieldEnumsFromResolvedBlocksSteps(
    resolvedBlocks,
    state.budget,
  );
}

function* rewriteRegisterDerivedFieldsSteps(
  state: EnumResolveState,
  scope: { readonly pName: string; readonly reg: ResolvedRegisterEntry },
  fields: readonly SvdBitfieldSpec[],
): Generator<
  "step",
  Result<readonly SvdBitfieldSpec[], ParseFailureError<"limit">>,
  void
> {
  const cloneLim = chargeBulkChars(state.budget, fields.length, 16);
  if (cloneLim !== null) return err(cloneLim);
  const updated = [...fields];
  for (let fIdx = 0; fIdx < fields.length; fIdx += 1) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const f = fields[fIdx]!;
    if (
      f.rawEnumBlocks === undefined ||
      !f.rawEnumBlocks.some((b) => b.derivedFrom !== null)
    ) {
      continue;
    }
    const enumsRes = yield* resolveFieldDerivedEnumsSteps(state, scope, f);
    if (!enumsRes.ok) return enumsRes;
    updated[fIdx] = { ...f, enums: enumsRes.value };
  }
  return ok(updated);
}

export function* resolveCatalogFieldEnumsSteps(
  rawList: readonly RawPeriph[],
  periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
  unresolved: Set<string>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (!budget.hasDerivedEnum) return null;

  const state: EnumResolveState = {
    rawList,
    periphMemo,
    summaryMap: new WeakMap(),
    blockIndexMap: new WeakMap(),
    periphIndex: new Map(),
    globalBy1Part: new Map(),
    globalBy3Part: new Map(),
    blockMemo: new Map(),
    unresolved,
    budget,
    steps: 0,
  };

  const idxLim = yield* populateEnumIndicesSteps(state);
  if (idxLim !== null) return idxLim;

  for (const p of rawList) {
    const regMap = periphMemo.get(p.name);
    if (regMap === undefined) continue;
    let updatedRegMap: Map<string, ResolvedRegisterEntry> | null = null;
    const sharedRewritten = new WeakMap<
      readonly SvdBitfieldSpec[],
      readonly SvdBitfieldSpec[]
    >();

    for (const [rKey, r] of regMap) {
      if ((++state.steps & 0x3ff) === 0) yield "step";
      const summary = state.summaryMap.get(r.fields);
      if (summary === undefined || !summary.hasDerived) continue;
      const canShare =
        !summary.hasRegisterLocalDerived && r.clusterPath.length === 0;
      let nextFields = canShare ? sharedRewritten.get(r.fields) : undefined;
      if (nextFields === undefined) {
        const rwRes = yield* rewriteRegisterDerivedFieldsSteps(
          state,
          { pName: p.name, reg: r },
          r.fields,
        );
        if (!rwRes.ok) return rwRes.error;
        nextFields = rwRes.value;
        state.summaryMap.set(nextFields, summary);
        if (canShare) {
          sharedRewritten.set(r.fields, nextFields);
        }
      }
      if (updatedRegMap === null) {
        const mapLim = chargeBulkChars(state.budget, regMap.size, 8);
        if (mapLim !== null) return mapLim;
        updatedRegMap = new Map(regMap);
      }
      updatedRegMap.set(rKey, { ...r, fields: nextFields });
    }
    if (updatedRegMap !== null) periphMemo.set(p.name, updatedRegMap);
  }
  return null;
}

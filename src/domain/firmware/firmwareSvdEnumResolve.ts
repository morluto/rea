import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  SvdBitfieldSpec,
  SvdFieldEnums,
  SvdRawEnumBlock,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  recordUnresolvedDerivedFrom,
  type RawPeriph,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  finalizeSharedDerivedSlotsSteps,
  indexRegisterEnumSummarySteps,
  inspectIndexSlot,
  pickFinalizedLoc,
  toEnumBlockLoc,
  type EnumBlockLoc,
  type FoundEnumBlock,
  type IndexSlot,
  type PendingSharedSlot,
  type PeriphEnumIndex,
  type StepLookupOutcome,
} from "./firmwareSvdEnumSlots.js";
import {
  findEarlierBlockIndex,
  getRawEnumBlockTraits,
  recordUniqueEnumItem,
  regLookupKey,
  type RawEnumBlockTraits,
} from "./firmwareSvdFieldXml.js";
import {
  assembleFieldEnumsFromResolvedBlocksSteps,
  chargeBulkChars,
  mergeEnumMapsChargedSteps,
  type ResolvedEnumBlock,
} from "./firmwareSvdValueParsers.js";

type UniqueFound = FoundEnumBlock | "AMBIGUOUS";

interface FieldArrayEnumSummary {
  readonly derivedFieldIndices: readonly number[];
  readonly byFieldAndEnum: ReadonlyMap<string, FoundEnumBlock>;
  readonly byEnumInReg: ReadonlyMap<string, UniqueFound>;
  readonly concreteNamedBlocks: readonly FoundEnumBlock[];
  readonly derivedNamedBlocks: readonly FoundEnumBlock[];
}

const recordInRegEnumItem = (
  map: Map<string, UniqueFound>,
  eName: string,
  found: FoundEnumBlock,
): void => {
  const prev = map.get(eName);
  if (prev === undefined) {
    map.set(eName, found);
  } else if (
    prev !== "AMBIGUOUS" &&
    (prev.block !== found.block || found.block.derivedFrom !== null)
  ) {
    map.set(eName, "AMBIGUOUS");
  } else {
    recordUniqueEnumItem(map, eName, found);
  }
};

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
  const concreteNamedBlocks: FoundEnumBlock[] = [];
  const derivedNamedBlocks: FoundEnumBlock[] = [];
  const derivedFieldIndices: number[] = [];
  let steps = 0;

  for (let fIdx = 0; fIdx < fields.length; fIdx += 1) {
    if ((++steps & 0x1ff) === 0) yield "step";
    const field = fields[fIdx]!;
    const fLim = chargeSvdChars(state.budget, 4);
    if (fLim !== null) return err(fLim);
    const blocks = field.rawEnumBlocks;
    if (blocks === undefined || blocks.length === 0) continue;
    const traits = getRawEnumBlockTraits(blocks, state.blockIndexMap);
    if (traits.hasDerived) derivedFieldIndices.push(fIdx);
    for (const i of traits.namedIndices) {
      if ((++steps & 0x1ff) === 0) yield "step";
      const b = blocks[i]!;
      const eName = b.name!;
      const lim = chargeSvdChars(
        state.budget,
        field.name.length + eName.length + 8,
      );
      if (lim !== null) return err(lim);
      const found: FoundEnumBlock = {
        fName: field.name,
        fBlocks: blocks,
        blockIndex: i,
        block: b,
      };
      byFieldAndEnum.set(compositeKey([field.name, eName]), found);
      recordInRegEnumItem(byEnumInReg, eName, found);
      if (b.derivedFrom === null) concreteNamedBlocks.push(found);
      else derivedNamedBlocks.push(found);
    }
  }

  const summary: FieldArrayEnumSummary = {
    derivedFieldIndices,
    byFieldAndEnum,
    byEnumInReg,
    concreteNamedBlocks,
    derivedNamedBlocks,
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
    RawEnumBlockTraits
  >;
  readonly periphIndex: Map<string, PeriphEnumIndex>;
  readonly globalBy1Part: Map<string, IndexSlot>;
  readonly globalBy3Part: Map<string, IndexSlot>;
  readonly pendingSharedSlots: PendingSharedSlot[];
  readonly concreteMemo: WeakMap<SvdRawEnumBlock, ResolvedEnumBlock>;
  readonly blockMemo: Map<string, ResolvedEnumBlock>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
  steps: number;
}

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
      const lim = yield* indexRegisterEnumSummarySteps(
        state,
        {
          pName: p.name,
          pIdx,
          reg: r,
          seenPeriphArrays,
          seenGlobalArrays,
          seenGlobalByRegKey,
        },
        sumRes.value,
      );
      if (lim !== null) return lim;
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
    state.blockIndexMap.get(origin.fBlocks)?.byName.get(eName),
    origin.blockIndex,
  );
  return j === null
    ? null
    : toEnumBlockLoc(origin.pName, origin.reg, {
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
  return hit === undefined ? null : toEnumBlockLoc(pName, reg, hit);
};

const lookupDerivedEnumStep = (
  state: EnumResolveState,
  origin: EnumBlockLoc,
  ref: string,
): StepLookupOutcome => {
  const parts = ref.split(".");
  if (parts.length === 1) {
    const eName = parts[0]!;
    const sameField = findEarlierInSameField(state, origin, eName);
    if (sameField !== null) return { kind: "resolved", loc: sameField };
    const inReg = state.summaryMap
      .get(origin.reg.fields)
      ?.byEnumInReg.get(eName);
    if (inReg !== undefined) {
      return {
        kind: "resolved",
        loc:
          inReg === "AMBIGUOUS"
            ? null
            : toEnumBlockLoc(origin.pName, origin.reg, inReg),
      };
    }
    const pMap = state.periphIndex.get(origin.pName)?.by1Part;
    if (pMap?.has(eName) === true) return inspectIndexSlot(pMap, eName);
    return inspectIndexSlot(state.globalBy1Part, eName);
  }
  const fName = parts[parts.length - 2]!;
  const eName = parts[parts.length - 1]!;
  const feKey = compositeKey([fName, eName]);
  if (parts.length === 2) {
    const local =
      fName === origin.fName
        ? findEarlierInSameField(state, origin, eName)
        : findInRegister(state, origin.pName, origin.reg.regKey, feKey);
    if (local !== null) return { kind: "resolved", loc: local };
    return inspectIndexSlot(
      state.periphIndex.get(origin.pName)?.by2Part,
      feKey,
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
    const local = inClust ?? findInRegister(state, origin.pName, rKey, feKey);
    if (local !== null) return { kind: "resolved", loc: local };
    return inspectIndexSlot(
      state.globalBy3Part,
      compositeKey([rKey, fName, eName]),
    );
  }
  const regParts = parts.slice(0, -2);
  const hit =
    findInRegister(state, origin.pName, regLookupKey(regParts), feKey) ??
    findInRegister(state, regParts[0]!, regLookupKey(regParts.slice(1)), feKey);
  return { kind: "resolved", loc: hit };
};

const lookupDerivedEnumTarget = (
  state: EnumResolveState,
  origin: EnumBlockLoc,
  ref: string,
): EnumBlockLoc | null => {
  const out = lookupDerivedEnumStep(state, origin, ref);
  return out.kind === "resolved" ? out.loc : pickFinalizedLoc(undefined);
};

const DEFAULT_EMPTY_BLOCK: ResolvedEnumBlock = {
  usage: "read-write",
  resolved: new Map(),
};

const resolveConcreteEnumBlock = (
  state: EnumResolveState,
  block: SvdRawEnumBlock,
): ResolvedEnumBlock => {
  let hit = state.concreteMemo.get(block);
  if (hit === undefined) {
    hit = { usage: block.usage ?? "read-write", resolved: block.ownEntries };
    state.concreteMemo.set(block, hit);
  }
  return hit;
};

function* resolveEnumBlockSteps(
  state: EnumResolveState,
  startLoc: EnumBlockLoc,
): Generator<
  "step",
  Result<ResolvedEnumBlock, ParseFailureError<"limit">>,
  void
> {
  if (startLoc.block.derivedFrom === null) {
    return ok(resolveConcreteEnumBlock(state, startLoc.block));
  }
  const cached = state.blockMemo.get(startLoc.key);
  if (cached !== undefined) return ok(cached);

  const chain: EnumBlockLoc[] = [];
  const seen = new Set<string>();
  let curr: EnumBlockLoc | null = startLoc;
  let base: ResolvedEnumBlock = DEFAULT_EMPTY_BLOCK;

  while (curr !== null) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    if (curr.block.derivedFrom === null) {
      base = resolveConcreteEnumBlock(state, curr.block);
      break;
    }
    const memoHit = state.blockMemo.get(curr.key);
    if (memoHit !== undefined) {
      base = memoHit;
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
      const recLim = recordUnresolvedDerivedFrom(
        state.unresolved,
        state.budget,
        [
          curr.pName,
          ".",
          curr.reg.svdPath,
          ".",
          curr.fName,
          "->",
          curr.block.derivedFrom,
        ],
      );
      if (recLim !== null) return err(recLim);
      base = DEFAULT_EMPTY_BLOCK;
      break;
    }
    curr = next;
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    const memoLim = chargeSvdChars(state.budget, node.key.length + 8);
    if (memoLim !== null) return err(memoLim);
    const parts: ReadonlyMap<bigint, string>[] = [];
    if (base.resolved.size > 0) parts.push(base.resolved);
    if (node.block.ownEntries.size > 0) parts.push(node.block.ownEntries);
    const mergedRes = yield* mergeEnumMapsChargedSteps(parts, state.budget);
    if (!mergedRes.ok) return mergedRes;
    base = { usage: node.block.usage ?? base.usage, resolved: mergedRes.value };
    state.blockMemo.set(node.key, base);
  }
  return ok(base);
}

function* resolveFieldDerivedEnumsSteps(
  state: EnumResolveState,
  scope: { readonly pName: string; readonly reg: ResolvedRegisterEntry },
  field: SvdBitfieldSpec,
): Generator<"step", Result<SvdFieldEnums, ParseFailureError<"limit">>, void> {
  const blocks = field.rawEnumBlocks ?? [];
  const visitLim = chargeBulkChars(state.budget, blocks.length, 4);
  if (visitLim !== null) return err(visitLim);
  const resolvedBlocks: ResolvedEnumBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const block = blocks[i]!;
    if (block.derivedFrom === null) {
      if (block.ownEntries.size > 0) {
        resolvedBlocks.push(resolveConcreteEnumBlock(state, block));
      }
      continue;
    }
    const loc = toEnumBlockLoc(scope.pName, scope.reg, {
      fName: field.name,
      fBlocks: blocks,
      blockIndex: i,
      block,
    });
    const blockRes = yield* resolveEnumBlockSteps(state, loc);
    if (!blockRes.ok) return blockRes;
    resolvedBlocks.push(blockRes.value);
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
  derivedFieldIndices: readonly number[],
): Generator<
  "step",
  Result<readonly SvdBitfieldSpec[], ParseFailureError<"limit">>,
  void
> {
  const cloneLim = chargeBulkChars(state.budget, fields.length, 16);
  if (cloneLim !== null) return err(cloneLim);
  const updated = [...fields];
  for (const fIdx of derivedFieldIndices) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const f = fields[fIdx]!;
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
    pendingSharedSlots: [],
    concreteMemo: new WeakMap(),
    blockMemo: new Map(),
    unresolved,
    budget,
    steps: 0,
  };

  const idxLim = yield* populateEnumIndicesSteps(state);
  if (idxLim !== null) return idxLim;
  const finLim = yield* finalizeSharedDerivedSlotsSteps(
    state.pendingSharedSlots,
    state.budget,
    (origin, ref) => lookupDerivedEnumStep(state, origin, ref),
  );
  if (finLim !== null) return finLim;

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
      if (summary === undefined || summary.derivedFieldIndices.length === 0) {
        continue;
      }
      const canShare = r.clusterPath.length === 0;
      let nextFields = canShare ? sharedRewritten.get(r.fields) : undefined;
      if (nextFields === undefined) {
        const prevUnresolved = state.unresolved.size;
        const rwRes = yield* rewriteRegisterDerivedFieldsSteps(
          state,
          { pName: p.name, reg: r },
          r.fields,
          summary.derivedFieldIndices,
        );
        if (!rwRes.ok) return rwRes.error;
        nextFields = rwRes.value;
        state.summaryMap.set(nextFields, summary);
        if (canShare && state.unresolved.size === prevUnresolved) {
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

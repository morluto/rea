import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  SvdAccessMode,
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
import { regLookupKey } from "./firmwareSvdFieldXml.js";
import { chargeBulkChars, maskRange64 } from "./firmwareSvdValueParsers.js";

export interface SvdPendingDerivedField {
  readonly kind: "derived";
  readonly name: string;
  readonly derivedFrom: string;
  readonly explicitLsb: number | null;
  readonly explicitWidth: number | null;
  readonly dimBitDelta: number;
  readonly ownAccess: SvdAccessMode;
  readonly initialEnums: SvdFieldEnums;
  readonly rawEnumBlocks: readonly SvdRawEnumBlock[];
}

export type SvdFieldItem =
  | { readonly kind: "concrete"; readonly spec: SvdBitfieldSpec }
  | SvdPendingDerivedField;

interface FieldItemLoc {
  readonly pName: string;
  readonly reg: ResolvedRegisterEntry;
  readonly item: SvdFieldItem;
  readonly key: string;
}

type UniqueFieldLoc = FieldItemLoc | "AMBIGUOUS";

interface FieldResolveState {
  readonly rawList: readonly RawPeriph[];
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly periphUniqueField: Map<string, Map<string, UniqueFieldLoc>>;
  readonly itemMapCache: WeakMap<
    readonly SvdFieldItem[],
    ReadonlyMap<string, SvdFieldItem>
  >;
  readonly concreteWrapCache: WeakMap<
    readonly SvdBitfieldSpec[],
    readonly SvdFieldItem[]
  >;
  readonly resolvedMemo: Map<string, SvdBitfieldSpec | null>;
  readonly visiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
  steps: number;
}

const getRegFieldItems = (
  state: FieldResolveState,
  reg: ResolvedRegisterEntry,
): readonly SvdFieldItem[] => {
  if (reg.fieldItems !== undefined) return reg.fieldItems;
  const cached = state.concreteWrapCache.get(reg.fields);
  if (cached !== undefined) return cached;
  const wrapped: SvdFieldItem[] = reg.fields.map((spec) => ({
    kind: "concrete",
    spec,
  }));
  state.concreteWrapCache.set(reg.fields, wrapped);
  return wrapped;
};

const getItemMap = (
  state: FieldResolveState,
  items: readonly SvdFieldItem[],
): ReadonlyMap<string, SvdFieldItem> => {
  const cached = state.itemMapCache.get(items);
  if (cached !== undefined) return cached;
  const map = new Map<string, SvdFieldItem>();
  for (const it of items) {
    map.set(it.kind === "concrete" ? it.spec.name : it.name, it);
  }
  state.itemMapCache.set(items, map);
  return map;
};

const toFieldLoc = (
  pName: string,
  reg: ResolvedRegisterEntry,
  item: SvdFieldItem,
): FieldItemLoc => {
  const fName = item.kind === "concrete" ? itName(item) : item.name;
  return {
    pName,
    reg,
    item,
    key: compositeKey([pName, reg.regKey, fName]),
  };
};

const itName = (item: SvdFieldItem): string =>
  item.kind === "concrete" ? item.spec.name : item.name;

/**
 * A pending derived field resolves its `derivedFrom` within its register, so
 * the same object inherited by two registers can mean two different fields.
 * Concrete specs are complete, so object identity is enough for them.
 */
const sameFieldMeaning = (prev: FieldItemLoc, next: FieldItemLoc): boolean =>
  prev.item === next.item &&
  (next.item.kind === "concrete" || prev.reg.regKey === next.reg.regKey);

function* buildPeriphFieldIndicesSteps(
  state: FieldResolveState,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const hasPending = new WeakMap<readonly SvdFieldItem[], boolean>();
  const containsPending = (items: readonly SvdFieldItem[]): boolean => {
    let hit = hasPending.get(items);
    if (hit === undefined) {
      hit = items.some((it) => it.kind === "derived");
      hasPending.set(items, hit);
    }
    return hit;
  };
  for (const p of state.rawList) {
    const regMap = state.periphMemo.get(p.name);
    if (regMap === undefined) continue;
    const pFields = new Map<string, UniqueFieldLoc>();
    state.periphUniqueField.set(p.name, pFields);
    const seenArrays = new WeakSet<readonly SvdFieldItem[]>();
    for (const r of regMap.values()) {
      if ((++state.steps & 0x3ff) === 0) yield "step";
      const items = getRegFieldItems(state, r);
      if (items.length === 0) continue;
      // Shared concrete arrays add nothing new; shared pending arrays differ per register.
      if (seenArrays.has(items) && !containsPending(items)) continue;
      seenArrays.add(items);
      for (const it of items) {
        if ((++state.steps & 0x3ff) === 0) yield "step";
        const fName = itName(it);
        const lim = chargeSvdChars(
          state.budget,
          p.name.length + fName.length + 8,
        );
        if (lim !== null) return lim;
        const loc = toFieldLoc(p.name, r, it);
        const prev = pFields.get(fName);
        if (prev === undefined) pFields.set(fName, loc);
        else if (prev !== "AMBIGUOUS" && !sameFieldMeaning(prev, loc)) {
          pFields.set(fName, "AMBIGUOUS");
        }
      }
    }
  }
  return null;
}

const findFieldInReg = (
  state: FieldResolveState,
  pName: string,
  rKey: string,
  fName: string,
): FieldItemLoc | null => {
  const reg = state.periphMemo.get(pName)?.get(rKey);
  if (reg === undefined) return null;
  const hit = getItemMap(state, getRegFieldItems(state, reg)).get(fName);
  return hit === undefined ? null : toFieldLoc(pName, reg, hit);
};

const lookupDerivedFieldTarget = (
  state: FieldResolveState,
  origin: FieldItemLoc,
  ref: string,
): FieldItemLoc | null => {
  const originFName = itName(origin.item);
  const parts = ref.split(".");
  if (parts.length === 1) {
    const fName = parts[0]!;
    if (fName !== originFName) {
      const inReg = findFieldInReg(
        state,
        origin.pName,
        origin.reg.regKey,
        fName,
      );
      if (inReg !== null) return inReg;
    }
    const inPeriph = state.periphUniqueField.get(origin.pName)?.get(fName);
    if (inPeriph === undefined || inPeriph === "AMBIGUOUS") return null;
    return inPeriph.pName === origin.pName &&
      inPeriph.reg.regKey === origin.reg.regKey &&
      fName === originFName
      ? null
      : inPeriph;
  }
  if (parts.length === 2) {
    const [rTarget, fName] = [parts[0]!, parts[1]!];
    if (origin.reg.clusterPath.length > 0) {
      const inClust = findFieldInReg(
        state,
        origin.pName,
        regLookupKey([...origin.reg.clusterPath, rTarget]),
        fName,
      );
      if (inClust !== null) return inClust;
    }
    return findFieldInReg(state, origin.pName, regLookupKey([rTarget]), fName);
  }
  const fName = parts[parts.length - 1]!;
  const regParts = parts.slice(0, -1);
  const inSamePeriph = findFieldInReg(
    state,
    origin.pName,
    regLookupKey(regParts),
    fName,
  );
  if (inSamePeriph !== null) return inSamePeriph;
  return findFieldInReg(
    state,
    regParts[0]!,
    regLookupKey(regParts.slice(1)),
    fName,
  );
};

const applyBaseToDerivedField = (
  pending: SvdPendingDerivedField,
  base: SvdBitfieldSpec,
  reg: ResolvedRegisterEntry,
): SvdBitfieldSpec | null => {
  const baseLsb = pending.explicitLsb ?? base.lsb;
  const width = pending.explicitWidth ?? base.msb - base.lsb + 1;
  const lsb = baseLsb + pending.dimBitDelta;
  const msb = lsb + width - 1;
  if (width < 1 || lsb < 0 || msb >= reg.bitWidth) return null;
  const ownAccess = pending.ownAccess ?? base.ownAccess ?? base.access;
  const hasOwnEnums = pending.rawEnumBlocks.length > 0;
  const inheritedRawBlocks = hasOwnEnums
    ? pending.rawEnumBlocks
    : base.rawEnumBlocks;
  return {
    name: pending.name,
    lsb,
    msb,
    ownAccess,
    access: ownAccess ?? reg.regAccess,
    enums: hasOwnEnums ? pending.initialEnums : base.enums,
    ...(inheritedRawBlocks !== undefined && inheritedRawBlocks.length > 0
      ? { rawEnumBlocks: inheritedRawBlocks }
      : {}),
  };
};

function* resolveSingleFieldLocSteps(
  state: FieldResolveState,
  startLoc: FieldItemLoc,
): Generator<
  "step",
  Result<SvdBitfieldSpec | null, ParseFailureError<"limit">>,
  void
> {
  if (startLoc.item.kind === "concrete") return ok(startLoc.item.spec);
  const cached = state.resolvedMemo.get(startLoc.key);
  if (cached !== undefined) return ok(cached);

  const chain: FieldItemLoc[] = [];
  let curr: FieldItemLoc | null = startLoc;
  let baseSpec: SvdBitfieldSpec | null = null;

  while (curr !== null) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    if (curr.item.kind === "concrete") {
      baseSpec = curr.item.spec;
      break;
    }
    const memoHit = state.resolvedMemo.get(curr.key);
    if (memoHit !== undefined) {
      baseSpec = memoHit;
      break;
    }
    const hopLim = chargeSvdChars(
      state.budget,
      curr.item.derivedFrom.length + curr.item.name.length + 12,
    );
    if (hopLim !== null) return err(hopLim);
    if (state.visiting.has(curr.key)) {
      state.unresolved.add(
        `${curr.pName}.${curr.reg.svdPath}.${curr.item.name}->${curr.item.derivedFrom}`,
      );
      baseSpec = null;
      break;
    }
    state.visiting.add(curr.key);
    chain.push(curr);
    const next = lookupDerivedFieldTarget(state, curr, curr.item.derivedFrom);
    if (next === null) {
      state.unresolved.add(
        `${curr.pName}.${curr.reg.svdPath}.${curr.item.name}->${curr.item.derivedFrom}`,
      );
      baseSpec = null;
      break;
    }
    curr = next;
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    state.visiting.delete(node.key);
    const pending = node.item as SvdPendingDerivedField;
    baseSpec =
      baseSpec === null
        ? null
        : applyBaseToDerivedField(pending, baseSpec, node.reg);
    state.resolvedMemo.set(node.key, baseSpec);
  }
  return ok(baseSpec);
}

const isPureRegisterLocalItems = (items: readonly SvdFieldItem[]): boolean => {
  const names = new Set<string>();
  for (const it of items) {
    names.add(it.kind === "concrete" ? it.spec.name : it.name);
  }
  for (const it of items) {
    if (it.kind !== "derived") continue;
    if (it.derivedFrom.includes(".") || !names.has(it.derivedFrom))
      return false;
  }
  return true;
};

function* materializeRegFieldsSteps(
  state: FieldResolveState,
  pName: string,
  reg: ResolvedRegisterEntry,
): Generator<
  "step",
  Result<
    {
      readonly fields: readonly SvdBitfieldSpec[];
      readonly fieldItems: readonly SvdFieldItem[];
      readonly definedMask: bigint;
      readonly maxFieldMsb: number;
      readonly allFieldsHaveExplicitAccess: boolean;
    },
    ParseFailureError<"limit">
  >,
  void
> {
  const items = reg.fieldItems ?? [];
  const allocLim = chargeBulkChars(state.budget, items.length, 16);
  if (allocLim !== null) return err(allocLim);
  const fields: SvdBitfieldSpec[] = [];
  for (const it of items) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    if (it.kind === "concrete") {
      if (it.spec.msb < reg.bitWidth) fields.push(it.spec);
      continue;
    }
    const res = yield* resolveSingleFieldLocSteps(
      state,
      toFieldLoc(pName, reg, it),
    );
    if (!res.ok) return res;
    if (res.value !== null) fields.push(res.value);
  }
  fields.sort((a, b) => a.lsb - b.lsb);
  let definedMask = 0n;
  let maxFieldMsb = -1;
  let allFieldsHaveExplicitAccess = true;
  const fieldItems: SvdFieldItem[] = [];
  for (const f of fields) {
    definedMask |= maskRange64(f.lsb, f.msb);
    if (f.msb > maxFieldMsb) maxFieldMsb = f.msb;
    if (f.ownAccess === null) allFieldsHaveExplicitAccess = false;
    fieldItems.push({ kind: "concrete", spec: f });
  }
  return ok({
    fields,
    fieldItems,
    definedMask,
    maxFieldMsb,
    allFieldsHaveExplicitAccess,
  });
}

const saveSharedLocalReg = (
  cache: WeakMap<readonly SvdFieldItem[], Map<string, ResolvedRegisterEntry>>,
  items: readonly SvdFieldItem[],
  shapeKey: string,
  reg: ResolvedRegisterEntry,
): void => {
  let byShape = cache.get(items);
  if (byShape === undefined) {
    byShape = new Map();
    cache.set(items, byShape);
  }
  byShape.set(shapeKey, reg);
};

const getFieldItemsTraits = (
  cache: WeakMap<
    readonly SvdFieldItem[],
    { readonly hasDerived: boolean; readonly pureLocal: boolean }
  >,
  items: readonly SvdFieldItem[],
) => {
  const hit = cache.get(items);
  if (hit !== undefined) return hit;
  const hasDerived = items.some((it) => it.kind === "derived");
  const traits = {
    hasDerived,
    pureLocal: hasDerived && isPureRegisterLocalItems(items),
  };
  cache.set(items, traits);
  return traits;
};

export function* resolveCatalogDerivedFieldsSteps(
  rawList: readonly RawPeriph[],
  periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
  unresolved: Set<string>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (!budget.hasDerivedField) return null;

  const state: FieldResolveState = {
    rawList,
    periphMemo,
    periphUniqueField: new Map(),
    itemMapCache: new WeakMap(),
    concreteWrapCache: new WeakMap(),
    resolvedMemo: new Map(),
    visiting: new Set(),
    unresolved,
    budget,
    steps: 0,
  };
  const idxLim = yield* buildPeriphFieldIndicesSteps(state);
  if (idxLim !== null) return idxLim;

  const sharedLocalCache = new WeakMap<
    readonly SvdFieldItem[],
    Map<string, ResolvedRegisterEntry>
  >();
  const traitsCache = new WeakMap<
    readonly SvdFieldItem[],
    { readonly hasDerived: boolean; readonly pureLocal: boolean }
  >();

  for (const p of rawList) {
    const regMap = periphMemo.get(p.name);
    if (regMap === undefined) continue;
    let updatedRegMap: Map<string, ResolvedRegisterEntry> | null = null;
    for (const [rName, r] of regMap) {
      if ((++state.steps & 0x3ff) === 0) yield "step";
      if (r.fieldItems === undefined) continue;
      const { hasDerived, pureLocal } = getFieldItemsTraits(
        traitsCache,
        r.fieldItems,
      );
      if (!hasDerived) continue;
      const shapeKey = compositeKey([r.bitWidth, r.regAccess ?? ""]);
      const sharedHit = pureLocal
        ? sharedLocalCache.get(r.fieldItems)?.get(shapeKey)
        : undefined;
      let nextReg: ResolvedRegisterEntry;
      if (sharedHit !== undefined) {
        nextReg = {
          ...r,
          fields: sharedHit.fields,
          ...(sharedHit.fieldItems === undefined
            ? {}
            : { fieldItems: sharedHit.fieldItems }),
          definedMask: sharedHit.definedMask,
          maxFieldMsb: sharedHit.maxFieldMsb,
          allFieldsHaveExplicitAccess: sharedHit.allFieldsHaveExplicitAccess,
        };
      } else {
        const matRes = yield* materializeRegFieldsSteps(state, p.name, r);
        if (!matRes.ok) return matRes.error;
        nextReg = { ...r, ...matRes.value };
        if (pureLocal) {
          saveSharedLocalReg(sharedLocalCache, r.fieldItems, shapeKey, nextReg);
        }
      }
      if (updatedRegMap === null) {
        const mapLim = chargeBulkChars(state.budget, regMap.size, 8);
        if (mapLim !== null) return mapLim;
        updatedRegMap = new Map(regMap);
      }
      updatedRegMap.set(rName, nextReg);
    }
    if (updatedRegMap !== null) periphMemo.set(p.name, updatedRegMap);
  }
  return null;
}

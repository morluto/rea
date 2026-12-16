import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { copyFilteredFieldSliceSteps } from "./firmwareSvdAddressMap.js";
import type {
  SvdAccessMode,
  SvdBitfieldSpec,
  SvdClusterTemplate,
  SvdDimSpec,
  SvdFieldItem,
  SvdRegisterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  type RawRegisterEntry,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  mergeFieldItemsMapSteps,
  summarizeConcreteFields,
} from "./firmwareSvdFieldXml.js";

function* mergeDimTemplateListsSteps<T extends { readonly dim: SvdDimSpec }>(
  baseList: readonly T[],
  ownList: readonly T[],
  budget: SvdCharBudget,
  sliceSingle: (tpl: T, index: number, memberName: string) => T,
): Generator<"step", Result<readonly T[], ParseFailureError<"limit">>, void> {
  if (ownList.length === 0) return ok(baseList);
  const combined = [...baseList, ...ownList];
  const shadowed = new Set<string>();
  const revOut: T[] = [];
  let steps = 0;

  for (let t = combined.length - 1; t >= 0; t -= 1) {
    const tpl = combined[t]!;
    const count = tpl.dim.count;
    const keptIndices: number[] = [];
    for (let i = 0; i < count; i += 1) {
      if ((++steps & 0x3ff) === 0) yield "step";
      const visitLim = chargeSvdChars(budget, 4);
      if (visitLim !== null) return err(visitLim);
      const memberName = tpl.dim.nameAt(i);
      if (!shadowed.has(memberName)) {
        const nameLim = chargeSvdChars(budget, memberName.length + 4);
        if (nameLim !== null) return err(nameLim);
        shadowed.add(memberName);
        keptIndices.push(i);
      }
    }
    if (keptIndices.length === count) {
      revOut.push(tpl);
      continue;
    }
    for (let k = keptIndices.length - 1; k >= 0; k -= 1) {
      const idx = keptIndices[k]!;
      const memberName = tpl.dim.nameAt(idx);
      const sliceLim = chargeSvdChars(budget, memberName.length + 16);
      if (sliceLim !== null) return err(sliceLim);
      revOut.push(sliceSingle(tpl, idx, memberName));
    }
  }
  revOut.reverse();
  return ok(revOut);
}

const singleDimSpec = (memberName: string): SvdDimSpec => ({
  count: 1,
  increment: 0n,
  nameAt: () => memberName,
});

export function* mergeClusterScopesSteps(
  base: SvdScopeTemplate,
  own: SvdScopeTemplate,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<SvdScopeTemplate, ParseFailureError<"limit">>,
  void
> {
  const regsRes = yield* mergeDimTemplateListsSteps(
    base.registers,
    own.registers,
    budget,
    (r, idx, memberName): SvdRegisterTemplate => ({
      ...r,
      dim: singleDimSpec(memberName),
      relOff: r.relOff + BigInt(idx) * r.dim.increment,
    }),
  );
  if (!regsRes.ok) return regsRes;

  const clustersRes = yield* mergeDimTemplateListsSteps(
    base.clusters,
    own.clusters,
    budget,
    (c, idx, memberName): SvdClusterTemplate => ({
      ...c,
      rawName: memberName,
      dim: singleDimSpec(memberName),
      cOff: c.cOff + BigInt(idx) * c.dim.increment,
    }),
  );
  if (!clustersRes.ok) return clustersRes;

  return ok({ registers: regsRes.value, clusters: clustersRes.value });
}

export interface MergedFieldsSummary {
  readonly fields: readonly SvdBitfieldSpec[];
  readonly fieldItems?: readonly SvdFieldItem[];
  readonly rawFields64: readonly SvdBitfieldSpec[];
  readonly rawFieldItems64?: readonly SvdFieldItem[];
  readonly definedMask: bigint;
  readonly maxFieldMsb: number;
  readonly allFieldsHaveExplicitAccess: boolean;
}

function* projectFieldsToSpecSteps(
  budget: SvdCharBudget,
  rawFields64: readonly SvdBitfieldSpec[],
  rawFieldItems64: readonly SvdFieldItem[] | undefined,
  spec: { readonly bitWidth: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<
    Omit<MergedFieldsSummary, "rawFields64" | "rawFieldItems64">,
    ParseFailureError<"limit">
  >,
  void
> {
  let fieldItems: readonly SvdFieldItem[] | undefined;
  const hasPendingDerived = rawFieldItems64 !== undefined;
  if (rawFieldItems64 !== undefined) {
    const itemsRes = yield* mergeFieldItemsMapSteps(
      budget,
      { baseResolved: null, ownItems: rawFieldItems64, ownFields: [] },
      { maxBit: spec.bitWidth, regAccess: spec.regAccess },
    );
    if (!itemsRes.ok) return itemsRes;
    fieldItems = itemsRes.value;
  }
  const dst = {
    maxBit: spec.bitWidth,
    regAccess: spec.regAccess,
    byName: new Map<string, SvdBitfieldSpec>(),
  };
  const lim = yield* copyFilteredFieldSliceSteps(budget, rawFields64, dst);
  if (lim !== null) return err(lim);
  return ok({
    ...summarizeConcreteFields(dst.byName, hasPendingDerived),
    ...(fieldItems === undefined ? {} : { fieldItems }),
  });
}

const canReuseBaseFields = (
  baseResolved: ResolvedRegisterEntry | null,
  ownFieldsLen: number,
  hasPendingDerived: boolean,
  spec: {
    readonly bitWidth: number;
    readonly explicitBitWidth: number | null;
    readonly regAccess: SvdAccessMode;
  },
): baseResolved is ResolvedRegisterEntry =>
  !hasPendingDerived &&
  ownFieldsLen === 0 &&
  baseResolved !== null &&
  baseResolved.maxFieldMsb < spec.bitWidth &&
  // A wider target can expose raw fields the base's narrower width clipped.
  (baseResolved.rawFields64 === baseResolved.fields ||
    spec.bitWidth <= baseResolved.bitWidth) &&
  (baseResolved.regAccess === spec.regAccess ||
    baseResolved.allFieldsHaveExplicitAccess);

function* collectRawFieldItems64Steps(
  budget: SvdCharBudget,
  baseResolved: ResolvedRegisterEntry | null,
  own: {
    readonly ownItems: readonly SvdFieldItem[] | undefined;
    readonly ownFields: readonly SvdBitfieldSpec[];
  },
  capSpec: { readonly maxBit: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<readonly SvdFieldItem[], ParseFailureError<"limit">>,
  void
> {
  const baseSynth: ResolvedRegisterEntry | null =
    baseResolved === null
      ? null
      : {
          ...baseResolved,
          fields: baseResolved.rawFields64,
          ...(baseResolved.rawFieldItems64 === undefined
            ? {}
            : { fieldItems: baseResolved.rawFieldItems64 }),
        };
  return yield* mergeFieldItemsMapSteps(
    budget,
    {
      baseResolved: baseSynth,
      ownItems: own.ownItems,
      ownFields: own.ownFields,
    },
    capSpec,
  );
}

const finalizeUnclippedOrClippedSteps = function* (
  budget: SvdCharBudget,
  sum64: ReturnType<typeof summarizeConcreteFields>,
  rawFieldItems64: readonly SvdFieldItem[] | undefined,
  spec: {
    readonly bitWidth: number;
    readonly explicitBitWidth: number | null;
    readonly regAccess: SvdAccessMode;
  },
): Generator<
  "step",
  Result<MergedFieldsSummary, ParseFailureError<"limit">>,
  void
> {
  const capBit = spec.explicitBitWidth ?? 64;
  if (
    spec.bitWidth >= capBit ||
    (rawFieldItems64 === undefined && sum64.maxFieldMsb < spec.bitWidth)
  ) {
    return ok({
      ...sum64,
      rawFields64: sum64.fields,
      ...(rawFieldItems64 === undefined
        ? {}
        : { fieldItems: rawFieldItems64, rawFieldItems64 }),
    });
  }
  const clipped = yield* projectFieldsToSpecSteps(
    budget,
    sum64.fields,
    rawFieldItems64,
    spec,
  );
  if (!clipped.ok) return clipped;
  return ok({
    ...clipped.value,
    rawFields64: sum64.fields,
    ...(rawFieldItems64 === undefined ? {} : { rawFieldItems64 }),
  });
};

export function* mergeRegisterFieldsSteps(
  budget: SvdCharBudget,
  baseResolved: ResolvedRegisterEntry | null,
  raw: RawRegisterEntry,
  spec: {
    readonly bitWidth: number;
    readonly explicitBitWidth: number | null;
    readonly regAccess: SvdAccessMode;
  },
): Generator<
  "step",
  Result<MergedFieldsSummary, ParseFailureError<"limit">>,
  void
> {
  const capBit = spec.explicitBitWidth ?? 64;
  const ownFields = raw.hasOwnFields ? raw.ownFields : [];
  const ownItems = raw.hasOwnFields ? raw.ownFieldItems : undefined;
  const baseFields64 = baseResolved?.rawFields64 ?? [];
  const hasPendingDerived =
    baseResolved?.rawFieldItems64 !== undefined || ownItems !== undefined;

  if (
    canReuseBaseFields(baseResolved, ownFields.length, hasPendingDerived, spec)
  ) {
    return ok(baseResolved);
  }

  let rawFieldItems64: readonly SvdFieldItem[] | undefined;
  if (hasPendingDerived) {
    const items64Res = yield* collectRawFieldItems64Steps(
      budget,
      baseResolved,
      { ownItems, ownFields },
      { maxBit: capBit, regAccess: spec.regAccess },
    );
    if (!items64Res.ok) return items64Res;
    rawFieldItems64 = items64Res.value;
  }

  const dst64 = {
    maxBit: capBit,
    regAccess: spec.regAccess,
    byName: new Map<string, SvdBitfieldSpec>(),
  };
  const baseLim = yield* copyFilteredFieldSliceSteps(
    budget,
    baseFields64,
    dst64,
  );
  if (baseLim !== null) return err(baseLim);
  const ownLim = yield* copyFilteredFieldSliceSteps(budget, ownFields, dst64);
  if (ownLim !== null) return err(ownLim);
  const sum64 = summarizeConcreteFields(dst64.byName, hasPendingDerived);
  return yield* finalizeUnclippedOrClippedSteps(
    budget,
    sum64,
    rawFieldItems64,
    spec,
  );
}

export type ReboundFieldsMemo = WeakMap<
  readonly SvdBitfieldSpec[],
  Map<string, Omit<MergedFieldsSummary, "rawFields64" | "rawFieldItems64">>
>;

export function* rebindInheritedRegisterSteps(
  budget: SvdCharBudget,
  rebindMemo: ReboundFieldsMemo,
  rEntry: ResolvedRegisterEntry,
  target: { readonly bitWidth: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<ResolvedRegisterEntry, ParseFailureError<"limit">>,
  void
> {
  if (
    target.bitWidth === rEntry.bitWidth &&
    target.regAccess === rEntry.regAccess
  ) {
    return ok(rEntry);
  }
  const canShare = rEntry.rawFieldItems64 === undefined;
  const shapeKey = compositeKey([target.bitWidth, target.regAccess ?? ""]);
  let projected = canShare
    ? rebindMemo.get(rEntry.rawFields64)?.get(shapeKey)
    : undefined;
  if (projected === undefined) {
    const projRes = yield* projectFieldsToSpecSteps(
      budget,
      rEntry.rawFields64,
      rEntry.rawFieldItems64,
      target,
    );
    if (!projRes.ok) return projRes;
    projected = projRes.value;
    if (canShare) {
      let byShape = rebindMemo.get(rEntry.rawFields64);
      if (byShape === undefined) {
        byShape = new Map();
        rebindMemo.set(rEntry.rawFields64, byShape);
      }
      byShape.set(shapeKey, projected);
    }
  }
  const { fieldItems: _oldItems, ...restEntry } = rEntry;
  return ok({
    ...restEntry,
    bitWidth: target.bitWidth,
    byteWidth: (target.bitWidth + 7) >> 3,
    regAccess: target.regAccess,
    definedMask: projected.definedMask,
    maxFieldMsb: projected.maxFieldMsb,
    allFieldsHaveExplicitAccess: projected.allFieldsHaveExplicitAccess,
    fields: projected.fields,
    ...(projected.fieldItems === undefined
      ? {}
      : { fieldItems: projected.fieldItems }),
  });
}

type ParentEntriesByOffset = ReadonlyMap<
  bigint,
  readonly (readonly [string, ResolvedRegisterEntry])[]
>;

const parentEntriesByOffsetCache = new WeakMap<
  ReadonlyMap<string, ResolvedRegisterEntry>,
  ParentEntriesByOffset
>();

function* getParentEntriesByOffsetSteps(
  parentMap: ReadonlyMap<string, ResolvedRegisterEntry>,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ParentEntriesByOffset, ParseFailureError<"limit">>,
  void
> {
  const cached = parentEntriesByOffsetCache.get(parentMap);
  if (cached !== undefined) return ok(cached);
  const indexed = new Map<bigint, [string, ResolvedRegisterEntry][]>();
  let steps = 0;
  for (const entry of parentMap) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const indexLim = chargeSvdChars(budget, 1);
    if (indexLim !== null) return err(indexLim);
    const relOffset = entry[1].relOffset;
    let bucket = indexed.get(relOffset);
    if (bucket === undefined) {
      bucket = [];
      indexed.set(relOffset, bucket);
    }
    bucket.push(entry);
  }
  parentEntriesByOffsetCache.set(parentMap, indexed);
  return ok(indexed);
}

export function* copyInheritedParentMapSteps(
  parentMap: ReadonlyMap<string, ResolvedRegisterEntry>,
  dst: Map<string, ResolvedRegisterEntry>,
  target: {
    readonly periphName: string;
    readonly bitWidth: number;
    readonly access: SvdAccessMode;
    readonly budget: SvdCharBudget;
    readonly rebindMemo: ReboundFieldsMemo;
    readonly overriddenOffsets?: ReadonlySet<bigint>;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  let steps = 0;
  const padding = target.budget.chargePerItemPadding === false ? 1 : 16;
  const copyEntry = function* (
    rKey: string,
    rEntry: ResolvedRegisterEntry,
  ): Generator<"step", ParseFailureError<"limit"> | null, void> {
    if ((++steps & 0x3ff) === 0) yield "step";
    const copyLim = chargeSvdChars(
      target.budget,
      target.periphName.length + rEntry.displayName.length + padding,
    );
    if (copyLim !== null) return copyLim;
    const reboundRes = yield* rebindInheritedRegisterSteps(
      target.budget,
      target.rebindMemo,
      rEntry,
      {
        bitWidth: rEntry.fixedBitWidth ?? target.bitWidth,
        regAccess: rEntry.fixedAccess ?? target.access,
      },
    );
    if (!reboundRes.ok) return reboundRes.error;
    dst.set(rKey, reboundRes.value);
    return null;
  };

  if (
    target.overriddenOffsets !== undefined &&
    target.overriddenOffsets.size > 0
  ) {
    // Reuse a per-parent offset index so overriding an offset with thousands of
    // aliases skips the entire bucket in O(1), while still charging every
    // visited bucket (including skipped ones) against the SVD budget.
    const indexedRes = yield* getParentEntriesByOffsetSteps(
      parentMap,
      target.budget,
    );
    if (!indexedRes.ok) return indexedRes.error;
    for (const [relOffset, bucket] of indexedRes.value) {
      if ((++steps & 0x3ff) === 0) yield "step";
      if (target.overriddenOffsets.has(relOffset)) {
        const skipLim = chargeSvdChars(target.budget, padding);
        if (skipLim !== null) return skipLim;
        continue;
      }
      for (const [rKey, rEntry] of bucket) {
        const errRes = yield* copyEntry(rKey, rEntry);
        if (errRes !== null) return errRes;
      }
    }
    return null;
  }

  for (const [rKey, rEntry] of parentMap) {
    const errRes = yield* copyEntry(rKey, rEntry);
    if (errRes !== null) return errRes;
  }
  return null;
}

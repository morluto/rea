import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  SvdBitfieldSpec,
  SvdRawEnumBlock,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { markNewGlobalRegFields } from "./firmwareSvdFieldXml.js";

export interface PeriphEnumIndex {
  readonly by2Part: Map<string, IndexSlot>;
  readonly by1Part: Map<string, IndexSlot>;
}

export interface FoundEnumBlock {
  readonly fName: string;
  readonly fBlocks: readonly SvdRawEnumBlock[];
  readonly blockIndex: number;
  readonly block: SvdRawEnumBlock;
}

export interface EnumBlockLoc extends FoundEnumBlock {
  readonly pName: string;
  readonly reg: ResolvedRegisterEntry;
  readonly key: string;
}

export type IndexSlot =
  | EnumBlockLoc
  | EnumBlockLoc[]
  | "AMBIGUOUS"
  | "RESOLVING";

export interface PendingSharedSlot {
  readonly map: Map<string, IndexSlot>;
  readonly key: string;
  readonly locs: readonly EnumBlockLoc[];
}

export type StepLookupOutcome =
  | { readonly kind: "resolved"; readonly loc: EnumBlockLoc | null }
  | { readonly kind: "need_slot"; readonly dep: PendingSharedSlot };

export const toEnumBlockLoc = (
  pName: string,
  reg: ResolvedRegisterEntry,
  found: FoundEnumBlock,
): EnumBlockLoc => ({
  ...found,
  pName,
  reg,
  key: compositeKey([pName, reg.regKey, found.fName, found.blockIndex]),
});

export const recordIndexSlotLoc = (
  map: Map<string, IndexSlot>,
  key: string,
  loc: EnumBlockLoc,
  pending: PendingSharedSlot[],
): number => {
  const prev = map.get(key);
  if (prev === undefined) {
    map.set(key, loc);
    return 0;
  }
  if (prev === "AMBIGUOUS" || prev === "RESOLVING") return 0;
  if (!Array.isArray(prev)) {
    if (prev.block !== loc.block) {
      map.set(key, "AMBIGUOUS");
      return 0;
    }
    if (loc.block.derivedFrom === null || prev.key === loc.key) return 0;
    const list = [prev, loc];
    map.set(key, list);
    pending.push({ map, key, locs: list });
    return 16;
  }
  if (prev[0]!.block !== loc.block) {
    map.set(key, "AMBIGUOUS");
    return 0;
  }
  if (prev[prev.length - 1]!.key === loc.key) return 0;
  prev.push(loc);
  return 16;
};

export const inspectIndexSlot = (
  map: Map<string, IndexSlot> | undefined,
  key: string,
): StepLookupOutcome => {
  if (map === undefined) return { kind: "resolved", loc: null };
  const slot = map.get(key);
  if (slot === undefined || slot === "AMBIGUOUS" || slot === "RESOLVING") {
    return { kind: "resolved", loc: null };
  }
  if (Array.isArray(slot)) {
    return { kind: "need_slot", dep: { map, key, locs: slot } };
  }
  return { kind: "resolved", loc: slot };
};

export const pickFinalizedLoc = (
  slot: IndexSlot | undefined,
): EnumBlockLoc | null =>
  slot === undefined ||
  slot === "AMBIGUOUS" ||
  slot === "RESOLVING" ||
  Array.isArray(slot)
    ? null
    : slot;

export interface EnumIndexSink {
  readonly globalBy1Part: Map<string, IndexSlot>;
  readonly globalBy3Part: Map<string, IndexSlot>;
  readonly pendingSharedSlots: PendingSharedSlot[];
  readonly budget: SvdCharBudget;
  steps: number;
}

const recordNamedEnumLoc = (
  sink: EnumIndexSink,
  pIdx: PeriphEnumIndex,
  loc: EnumBlockLoc,
  flags: {
    readonly inPeriph: boolean;
    readonly inGlobal1: boolean;
    readonly inGlobal3: boolean;
  },
): ParseFailureError<"limit"> | null => {
  const eName = loc.block.name!;
  const pending = sink.pendingSharedSlots;
  let extra = 0;
  if (flags.inPeriph) {
    extra += recordIndexSlotLoc(
      pIdx.by2Part,
      compositeKey([loc.fName, eName]),
      loc,
      pending,
    );
    extra += recordIndexSlotLoc(pIdx.by1Part, eName, loc, pending);
    if (flags.inGlobal1) {
      extra += recordIndexSlotLoc(sink.globalBy1Part, eName, loc, pending);
    }
  }
  if (flags.inGlobal3) {
    extra += recordIndexSlotLoc(
      sink.globalBy3Part,
      compositeKey([loc.reg.regKey, loc.fName, eName]),
      loc,
      pending,
    );
  }
  return extra > 0 ? chargeSvdChars(sink.budget, extra) : null;
};

function* indexBlockSliceSteps(
  sink: EnumIndexSink,
  ctx: {
    readonly pName: string;
    readonly pIdx: PeriphEnumIndex;
    readonly reg: ResolvedRegisterEntry;
  },
  blocks: readonly FoundEnumBlock[],
  flags: {
    readonly inPeriph: boolean;
    readonly inGlobal1: boolean;
    readonly inGlobal3: boolean;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  for (const found of blocks) {
    if ((++sink.steps & 0x3ff) === 0) yield "step";
    const lim = chargeSvdChars(
      sink.budget,
      ctx.pName.length + found.fName.length + found.block.name!.length + 8,
    );
    if (lim !== null) return lim;
    const slotLim = recordNamedEnumLoc(
      sink,
      ctx.pIdx,
      toEnumBlockLoc(ctx.pName, ctx.reg, found),
      flags,
    );
    if (slotLim !== null) return slotLim;
  }
  return null;
}

export function* indexRegisterEnumSummarySteps(
  sink: EnumIndexSink,
  ctx: {
    readonly pName: string;
    readonly pIdx: PeriphEnumIndex;
    readonly reg: ResolvedRegisterEntry;
    readonly seenPeriphArrays: WeakSet<readonly SvdBitfieldSpec[]>;
    readonly seenGlobalArrays: WeakSet<readonly SvdBitfieldSpec[]>;
    readonly seenGlobalByRegKey: Map<
      string,
      WeakSet<readonly SvdBitfieldSpec[]>
    >;
  },
  lists: {
    readonly concreteNamedBlocks: readonly FoundEnumBlock[];
    readonly derivedNamedBlocks: readonly FoundEnumBlock[];
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { reg } = ctx;
  if (lists.concreteNamedBlocks.length > 0) {
    const inPeriph = !ctx.seenPeriphArrays.has(reg.fields);
    ctx.seenPeriphArrays.add(reg.fields);
    const inGlobal3 = markNewGlobalRegFields(
      ctx.seenGlobalByRegKey,
      reg.regKey,
      reg.fields,
    );
    if (inPeriph || inGlobal3) {
      const inGlobal1 = inPeriph && !ctx.seenGlobalArrays.has(reg.fields);
      ctx.seenGlobalArrays.add(reg.fields);
      const lim = yield* indexBlockSliceSteps(
        sink,
        ctx,
        lists.concreteNamedBlocks,
        { inPeriph, inGlobal1, inGlobal3 },
      );
      if (lim !== null) return lim;
    }
  }
  if (lists.derivedNamedBlocks.length === 0) return null;
  return yield* indexBlockSliceSteps(sink, ctx, lists.derivedNamedBlocks, {
    inPeriph: true,
    inGlobal1: true,
    inGlobal3: true,
  });
}

type CompareOutcome =
  | { readonly kind: "done"; readonly unambiguous: boolean }
  | { readonly kind: "need_slot"; readonly dep: PendingSharedSlot };

function* comparePairChainsSteps(
  loc0: EnumBlockLoc,
  locK: EnumBlockLoc,
  budget: SvdCharBudget,
  stepLookup: (origin: EnumBlockLoc, ref: string) => StepLookupOutcome,
): Generator<"step", Result<CompareOutcome, ParseFailureError<"limit">>, void> {
  let cur0 = loc0;
  let curK = locK;
  const seen0 = new Set<string>();
  const seenK = new Set<string>();
  let hops = 0;

  while (cur0.block.derivedFrom !== null) {
    if (cur0.key === curK.key) return ok({ kind: "done", unambiguous: true });
    if ((++hops & 0x3ff) === 0) yield "step";
    const ref = cur0.block.derivedFrom;
    const lim = chargeSvdChars(budget, ref.length + 16);
    if (lim !== null) return err(lim);
    if (seen0.has(cur0.key) || seenK.has(curK.key)) {
      return ok({ kind: "done", unambiguous: false });
    }
    seen0.add(cur0.key);
    seenK.add(curK.key);
    const r0 = stepLookup(cur0, ref);
    if (r0.kind === "need_slot") return ok(r0);
    const rK = stepLookup(curK, curK.block.derivedFrom!);
    if (rK.kind === "need_slot") return ok(rK);
    if (r0.loc === null || rK.loc === null || r0.loc.block !== rK.loc.block) {
      return ok({ kind: "done", unambiguous: false });
    }
    cur0 = r0.loc;
    curK = rK.loc;
  }
  return ok({ kind: "done", unambiguous: true });
}

function* compareSharedLocsSteps(
  locs: readonly EnumBlockLoc[],
  budget: SvdCharBudget,
  stepLookup: (origin: EnumBlockLoc, ref: string) => StepLookupOutcome,
): Generator<"step", Result<CompareOutcome, ParseFailureError<"limit">>, void> {
  const first = locs[0]!;
  for (let i = 1; i < locs.length; i += 1) {
    if ((i & 0x3ff) === 0) yield "step";
    const cmp = yield* comparePairChainsSteps(
      first,
      locs[i]!,
      budget,
      stepLookup,
    );
    if (!cmp.ok) return cmp;
    if (cmp.value.kind === "need_slot" || !cmp.value.unambiguous) return cmp;
  }
  return ok({ kind: "done", unambiguous: true });
}

export function* finalizeSharedDerivedSlotsSteps(
  pending: readonly PendingSharedSlot[],
  budget: SvdCharBudget,
  stepLookup: (origin: EnumBlockLoc, ref: string) => StepLookupOutcome,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (pending.length === 0) return null;
  const stack: PendingSharedSlot[] = [];
  let steps = 0;

  for (const root of pending) {
    if (!Array.isArray(root.map.get(root.key))) continue;
    stack.push(root);
    while (stack.length > 0) {
      if ((++steps & 0x3ff) === 0) yield "step";
      const top = stack[stack.length - 1]!;
      const curSlot = top.map.get(top.key);
      if (
        curSlot !== undefined &&
        curSlot !== "RESOLVING" &&
        !Array.isArray(curSlot)
      ) {
        stack.pop();
        continue;
      }
      top.map.set(top.key, "RESOLVING");
      const cmp = yield* compareSharedLocsSteps(top.locs, budget, stepLookup);
      if (!cmp.ok) return cmp.error;
      if (cmp.value.kind === "need_slot") {
        stack.push(cmp.value.dep);
        continue;
      }
      top.map.set(top.key, cmp.value.unambiguous ? top.locs[0]! : "AMBIGUOUS");
      stack.pop();
    }
  }
  return null;
}

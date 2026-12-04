import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdBitfieldSpec,
  SvdClusterTemplate,
  SvdRegisterBitfieldSpec,
  SvdRegisterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type PeriphDefaults,
  type RawPeriph,
  type RawRegisterEntry,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import type { SvdFieldItem } from "./firmwareSvdFieldResolve.js";
import {
  mergeFieldItemsMapSteps,
  regLookupKey,
  summarizeConcreteFields,
} from "./firmwareSvdFieldXml.js";
import { chargeBulkChars } from "./firmwareSvdValueParsers.js";

export const copyFilteredFieldSliceSteps = function* (
  budget: SvdCharBudget,
  source: readonly SvdBitfieldSpec[],
  dst: {
    readonly maxBit: number;
    readonly regAccess: SvdAccessMode;
    readonly byName: Map<string, SvdBitfieldSpec>;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  let steps = 0;
  for (const f of source) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const cost = f.msb >= dst.maxBit ? 4 : f.name.length + 16;
    const lim = chargeSvdChars(budget, cost);
    if (lim !== null) return lim;
    if (f.msb < dst.maxBit) {
      dst.byName.set(f.name, { ...f, access: f.ownAccess ?? dst.regAccess });
    }
  }
  return null;
};

export function* getOrBuildLocalRawMapSteps(
  cache: WeakMap<
    readonly RawRegisterEntry[],
    ReadonlyMap<string, RawRegisterEntry>
  >,
  ownRegisters: readonly RawRegisterEntry[],
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ReadonlyMap<string, RawRegisterEntry>, ParseFailureError<"limit">>,
  void
> {
  const hit = cache.get(ownRegisters);
  if (hit !== undefined) return ok(hit);
  const localRawByKey = new Map<string, RawRegisterEntry>();
  for (let i = 0; i < ownRegisters.length; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const r = ownRegisters[i]!;
    const lim = chargeSvdChars(budget, r.regKey.length + 8);
    if (lim !== null) return err(lim);
    localRawByKey.set(r.regKey, r);
  }
  cache.set(ownRegisters, localRawByKey);
  return ok(localRawByKey);
}

export interface MergedFieldsSummary {
  readonly fields: readonly SvdBitfieldSpec[];
  readonly fieldItems?: readonly SvdFieldItem[];
  readonly definedMask: bigint;
  readonly maxFieldMsb: number;
  readonly allFieldsHaveExplicitAccess: boolean;
}

export function* mergeRegisterFieldsSteps(
  budget: SvdCharBudget,
  baseResolved: ResolvedRegisterEntry | null,
  raw: RawRegisterEntry,
  spec: { readonly bitWidth: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<MergedFieldsSummary, ParseFailureError<"limit">>,
  void
> {
  const maxBit = spec.bitWidth;
  const ownFields = raw.hasOwnFields ? raw.ownFields : [];
  const ownItems = raw.hasOwnFields ? raw.ownFieldItems : undefined;
  const hasPendingDerived =
    baseResolved?.fieldItems !== undefined || ownItems !== undefined;
  if (
    !hasPendingDerived &&
    ownFields.length === 0 &&
    baseResolved !== null &&
    baseResolved.maxFieldMsb < maxBit &&
    (baseResolved.regAccess === spec.regAccess ||
      baseResolved.allFieldsHaveExplicitAccess)
  ) {
    return ok(baseResolved);
  }
  let mergedItems: readonly SvdFieldItem[] | undefined;
  if (hasPendingDerived) {
    const itemsRes = yield* mergeFieldItemsMapSteps(
      budget,
      { baseResolved, ownItems, ownFields },
      { maxBit, regAccess: spec.regAccess },
    );
    if (!itemsRes.ok) return itemsRes;
    mergedItems = itemsRes.value;
  }
  const dst = {
    maxBit,
    regAccess: spec.regAccess,
    byName: new Map<string, SvdBitfieldSpec>(),
  };
  const baseLim = yield* copyFilteredFieldSliceSteps(
    budget,
    baseResolved?.fields ?? [],
    dst,
  );
  if (baseLim !== null) return err(baseLim);
  const ownLim = yield* copyFilteredFieldSliceSteps(budget, ownFields, dst);
  if (ownLim !== null) return err(ownLim);
  return ok({
    ...summarizeConcreteFields(dst.byName, hasPendingDerived),
    ...(mergedItems === undefined ? {} : { fieldItems: mergedItems }),
  });
}

const cacheCyclePeriphDefaults = (
  chain: readonly RawPeriph[],
  cycleStart: number,
  ctx: {
    readonly periphDefaults: Map<string, PeriphDefaults>;
    readonly deviceAccess: SvdAccessMode;
    readonly deviceBitWidth: number;
  },
): PeriphDefaults => {
  const cycleLen = chain.length - cycleStart;
  let access: SvdAccessMode = ctx.deviceAccess;
  let bitWidth = ctx.deviceBitWidth;
  for (let k = 2 * cycleLen - 1; k >= 0; k -= 1) {
    const node = chain[cycleStart + (k % cycleLen)]!;
    if (node.ownAccess !== null) access = node.ownAccess;
    if (node.ownBitWidth !== null) bitWidth = node.ownBitWidth;
    if (k < cycleLen) {
      ctx.periphDefaults.set(node.name, { access, bitWidth });
    }
  }
  return ctx.periphDefaults.get(chain[cycleStart]!.name)!;
};

const propagatePeriphChainDefaults = (
  chain: readonly RawPeriph[],
  prefixEnd: number,
  initialTail: PeriphDefaults,
  periphDefaults: Map<string, PeriphDefaults>,
): PeriphDefaults => {
  let tail = initialTail;
  for (let i = prefixEnd - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    tail = {
      access: node.ownAccess ?? tail.access,
      bitWidth: node.ownBitWidth ?? tail.bitWidth,
    };
    periphDefaults.set(node.name, tail);
  }
  return tail;
};

export function* resolvePeriphDefaultsSteps(
  ctx: {
    readonly rawByName: ReadonlyMap<string, RawPeriph>;
    readonly periphDefaults: Map<string, PeriphDefaults>;
    readonly deviceAccess: SvdAccessMode;
    readonly deviceBitWidth: number;
    readonly budget: SvdCharBudget;
    steps: number;
  },
  periphName: string,
): Generator<"step", Result<PeriphDefaults, ParseFailureError<"limit">>, void> {
  const cached = ctx.periphDefaults.get(periphName);
  if (cached !== undefined) return ok(cached);

  const chain: RawPeriph[] = [];
  const indexByName = new Map<string, number>();
  let curr = ctx.rawByName.get(periphName);
  let tail: PeriphDefaults = {
    access: ctx.deviceAccess,
    bitWidth: ctx.deviceBitWidth,
  };
  let prefixEnd = 0;

  while (curr !== undefined) {
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
    const memoHit = ctx.periphDefaults.get(curr.name);
    if (memoHit !== undefined) {
      tail = memoHit;
      prefixEnd = chain.length;
      break;
    }
    const cycleStart = indexByName.get(curr.name);
    if (cycleStart !== undefined) {
      tail = cacheCyclePeriphDefaults(chain, cycleStart, ctx);
      prefixEnd = cycleStart;
      break;
    }
    const lim = chargeSvdChars(ctx.budget, curr.name.length + 8);
    if (lim !== null) return err(lim);
    indexByName.set(curr.name, chain.length);
    chain.push(curr);
    curr =
      curr.derivedFrom === null
        ? undefined
        : ctx.rawByName.get(curr.derivedFrom);
    prefixEnd = chain.length;
  }

  const resolved = propagatePeriphChainDefaults(
    chain,
    prefixEnd,
    tail,
    ctx.periphDefaults,
  );
  ctx.periphDefaults.set(periphName, resolved);
  return ok(resolved);
}

const hasRegInPeriph = (
  localRawByKey: ReadonlyMap<string, RawRegisterEntry>,
  inheritedRegs: ReadonlyMap<string, ResolvedRegisterEntry> | undefined,
  rKey: string,
): boolean => localRawByKey.has(rKey) || inheritedRegs?.has(rKey) === true;

export const resolveDerivedRegTarget = (
  ctx: {
    readonly rawByName: ReadonlyMap<string, RawPeriph>;
    readonly periphMemo: ReadonlyMap<
      string,
      ReadonlyMap<string, ResolvedRegisterEntry>
    >;
  },
  scope: {
    readonly periphName: string;
    readonly localRawByKey: ReadonlyMap<string, RawRegisterEntry>;
  },
  raw: RawRegisterEntry,
): { readonly pName: string; readonly rKey: string } => {
  const parentName = ctx.rawByName.get(scope.periphName)?.derivedFrom ?? null;
  const inheritedRegs =
    parentName === null ? undefined : ctx.periphMemo.get(parentName);
  const parts = raw.derivedFrom!.split(".");
  if (raw.clusterPath.length > 0) {
    const relKey = regLookupKey([...raw.clusterPath, ...parts]);
    if (
      relKey !== raw.regKey &&
      hasRegInPeriph(scope.localRawByKey, inheritedRegs, relKey)
    ) {
      return { pName: scope.periphName, rKey: relKey };
    }
  }
  if (parts.length === 1) {
    return { pName: scope.periphName, rKey: regLookupKey(parts) };
  }
  const samePeriphKey = regLookupKey(parts);
  if (
    hasRegInPeriph(scope.localRawByKey, inheritedRegs, samePeriphKey) ||
    !ctx.rawByName.has(parts[0]!)
  ) {
    return { pName: scope.periphName, rKey: samePeriphKey };
  }
  return { pName: parts[0]!, rKey: regLookupKey(parts.slice(1)) };
};

export const buildClusterOwnerLinks = <T>(
  byPeriph: ReadonlyMap<string, ReadonlyMap<string, T>>,
  periphDerivedFrom: ReadonlyMap<string, string | null>,
): {
  readonly firstOwner: Map<string, string | null>;
  readonly nextOwner: Map<string, string | null>;
} => {
  const firstOwner = new Map<string, string | null>();
  for (const start of byPeriph.keys()) {
    if (firstOwner.has(start)) continue;
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: string | null | undefined = start;
    let owner: string | null = null;
    while (cur != null && !seen.has(cur)) {
      if (firstOwner.has(cur)) {
        owner = firstOwner.get(cur) ?? null;
        break;
      }
      seen.add(cur);
      chain.push(cur);
      if ((byPeriph.get(cur)?.size ?? 0) > 0) {
        owner = cur;
        break;
      }
      cur = periphDerivedFrom.get(cur);
    }
    for (const p of chain) firstOwner.set(p, owner);
  }
  const nextOwner = new Map<string, string | null>();
  for (const [p, map] of byPeriph) {
    if (map.size === 0) continue;
    const parent = periphDerivedFrom.get(p);
    nextOwner.set(p, parent == null ? null : (firstOwner.get(parent) ?? null));
  }
  return { firstOwner, nextOwner };
};

export function* findRootClusterInPeriphSteps<T>(
  index: {
    readonly byPeriph: ReadonlyMap<string, ReadonlyMap<string, T>>;
    readonly firstOwner: ReadonlyMap<string, string | null>;
    readonly nextOwner: ReadonlyMap<string, string | null>;
    readonly rootCache: Map<string, T | null>;
  },
  startPeriph: string,
  seg0: string,
  budget: SvdCharBudget,
): Generator<"step", Result<T | null, ParseFailureError<"limit">>, void> {
  let cur: string | null | undefined = index.firstOwner.get(startPeriph);
  if (cur == null) return ok(null);
  const startKey = compositeKey([cur, seg0]);
  if (index.rootCache.has(startKey)) {
    return ok(index.rootCache.get(startKey) ?? null);
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  let found: T | null = null;
  let hops = 0;
  while (cur != null && !seen.has(cur)) {
    if ((++hops & 0x1ff) === 0) yield "step";
    const curKey = compositeKey([cur, seg0]);
    if (index.rootCache.has(curKey)) {
      found = index.rootCache.get(curKey) ?? null;
      break;
    }
    const lim = chargeSvdChars(budget, cur.length + seg0.length + 4);
    if (lim !== null) return err(lim);
    seen.add(cur);
    chain.push(curKey);
    const hit = index.byPeriph.get(cur)?.get(seg0);
    if (hit !== undefined) {
      found = hit;
      break;
    }
    cur = index.nextOwner.get(cur);
  }
  for (const k of chain) index.rootCache.set(k, found);
  return ok(found);
}

export const mergeClusterScopes = (
  base: SvdScopeTemplate,
  own: SvdScopeTemplate,
  budget: SvdCharBudget,
): Result<SvdScopeTemplate, ParseFailureError<"limit">> => {
  const lim = chargeBulkChars(
    budget,
    base.registers.length +
      own.registers.length +
      base.clusters.length +
      own.clusters.length,
    12,
  );
  if (lim !== null) return err(lim);
  const regsByName = new Map<string, SvdRegisterTemplate>();
  for (const r of base.registers) regsByName.set(r.dim.nameAt(0), r);
  for (const r of own.registers) regsByName.set(r.dim.nameAt(0), r);
  const clustersByName = new Map<string, SvdClusterTemplate>();
  for (const c of base.clusters) clustersByName.set(c.dim.nameAt(0), c);
  for (const c of own.clusters) clustersByName.set(c.dim.nameAt(0), c);
  return ok({
    registers: [...regsByName.values()],
    clusters: [...clustersByName.values()],
  });
};

type RawAddrEntry =
  | {
      readonly ambiguous: false;
      readonly regIdentity: string;
      readonly candidateLabel: string;
      readonly spec: SvdRegisterBitfieldSpec;
    }
  | {
      readonly ambiguous: true;
      byteWidth: number;
      readonly seenIdentities: Set<string>;
      readonly candidateSet: Set<string>;
    };

const insertRegisterIntoAddressMap = (
  rawByAddress: Map<bigint, RawAddrEntry>,
  p: RawPeriph,
  r: ResolvedRegisterEntry,
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const addr = p.base + r.relOffset;
  const regIdentity = compositeKey([p.name, r.regKey]);
  const candidateLabel = `${p.name}.${r.svdPath}`;
  const prev = rawByAddress.get(addr);
  if (prev === undefined) {
    const lim = chargeSvdChars(budget, candidateLabel.length + 8);
    if (lim !== null) return lim;
    rawByAddress.set(addr, {
      ambiguous: false,
      regIdentity,
      candidateLabel,
      spec: {
        peripheralName: p.name,
        registerName: r.displayName,
        address: addr,
        byteWidth: r.byteWidth,
        registerAccess: r.regAccess,
        definedMask: r.definedMask,
        fields: r.fields,
      },
    });
    return null;
  }
  if (!prev.ambiguous) {
    if (prev.regIdentity === regIdentity) return null;
    const lim = chargeSvdChars(
      budget,
      prev.candidateLabel.length + candidateLabel.length + 4,
    );
    if (lim !== null) return lim;
    rawByAddress.set(addr, {
      ambiguous: true,
      byteWidth: Math.max(prev.spec.byteWidth, r.byteWidth),
      seenIdentities: new Set([prev.regIdentity, regIdentity]),
      candidateSet: new Set([prev.candidateLabel, candidateLabel]),
    });
    return null;
  }
  if (r.byteWidth > prev.byteWidth) prev.byteWidth = r.byteWidth;
  prev.seenIdentities.add(regIdentity);
  if (!prev.candidateSet.has(candidateLabel)) {
    const lim = chargeSvdChars(budget, candidateLabel.length + 2);
    if (lim !== null) return lim;
    prev.candidateSet.add(candidateLabel);
  }
  return null;
};

export function* assembleCatalogAddressMapSteps(
  rawList: readonly RawPeriph[],
  periphMemo: ReadonlyMap<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
  unresolved: ReadonlySet<string>,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ParsedSvdBitfieldCatalog, ParseFailureError<"limit">>,
  void
> {
  const rawByAddress = new Map<bigint, RawAddrEntry>();
  // not-an-allowance: count of parsed SVD register descriptors
  let totalRegistersParsed = 0;
  let steps = 0;
  for (const p of rawList) {
    const regMap = periphMemo.get(p.name);
    if (regMap === undefined) continue;
    for (const r of regMap.values()) {
      totalRegistersParsed += 1;
      if ((++steps & 0x3ff) === 0) yield "step";
      const lim = insertRegisterIntoAddressMap(rawByAddress, p, r, budget);
      if (lim !== null) return err(lim);
    }
  }
  const lexSort = (s: ReadonlySet<string>): string[] =>
    [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const byAddress = new Map<
    bigint,
    ParsedSvdBitfieldCatalog["byAddress"] extends ReadonlyMap<bigint, infer V>
      ? V
      : never
  >();
  for (const [addr, entry] of rawByAddress) {
    if ((++steps & 0x3ff) === 0) yield "step";
    byAddress.set(
      addr,
      entry.ambiguous
        ? {
            ambiguous: true,
            byteWidth: entry.byteWidth,
            candidates: lexSort(entry.candidateSet),
          }
        : { ambiguous: false, spec: entry.spec },
    );
  }
  return ok({
    totalRegistersParsed,
    byAddress,
    unresolvedDerivedFrom: lexSort(unresolved),
  });
}

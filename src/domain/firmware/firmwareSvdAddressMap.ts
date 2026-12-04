import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdBitfieldSpec,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type PeriphDefaults,
  type RawPeriph,
  type RawRegisterEntry,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { regLookupKey } from "./firmwareSvdFieldXml.js";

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

const cacheCyclePeriphDefaults = (
  chain: readonly RawPeriph[],
  cycleStart: number,
  ctx: {
    readonly periphDefaults: Map<string, PeriphDefaults>;
    readonly deviceAccess: SvdAccessMode;
    readonly deviceByteWidth: number;
  },
): PeriphDefaults => {
  const cycleLen = chain.length - cycleStart;
  let access: SvdAccessMode = ctx.deviceAccess;
  let byteWidth = ctx.deviceByteWidth;
  for (let k = 2 * cycleLen - 1; k >= 0; k -= 1) {
    const node = chain[cycleStart + (k % cycleLen)]!;
    if (node.ownAccess !== null) access = node.ownAccess;
    if (node.ownByteWidth !== null) byteWidth = node.ownByteWidth;
    if (k < cycleLen) {
      ctx.periphDefaults.set(node.name, { access, byteWidth });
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
      byteWidth: node.ownByteWidth ?? tail.byteWidth,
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
    readonly deviceByteWidth: number;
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
    byteWidth: ctx.deviceByteWidth,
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

export const resolveDerivedRegTarget = (
  rawByName: ReadonlyMap<string, RawPeriph>,
  periphName: string,
  localRawByKey: ReadonlyMap<string, RawRegisterEntry>,
  raw: RawRegisterEntry,
): { readonly pName: string; readonly rKey: string } => {
  const parts = raw.derivedFrom!.split(".");
  if (parts.length === 1) {
    if (raw.clusterPath.length > 0) {
      const sibKey = regLookupKey([...raw.clusterPath, parts[0]!]);
      if (localRawByKey.has(sibKey)) {
        return { pName: periphName, rKey: sibKey };
      }
    }
    return { pName: periphName, rKey: regLookupKey(parts) };
  }
  const samePeriphKey = regLookupKey(parts);
  if (localRawByKey.has(samePeriphKey) || !rawByName.has(parts[0]!)) {
    return { pName: periphName, rKey: samePeriphKey };
  }
  return { pName: parts[0]!, rKey: regLookupKey(parts.slice(1)) };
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

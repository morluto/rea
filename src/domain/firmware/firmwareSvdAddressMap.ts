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

export const resolvePeriphDefaults = (
  ctx: {
    readonly rawByName: ReadonlyMap<string, RawPeriph>;
    readonly periphDefaults: Map<string, PeriphDefaults>;
    readonly deviceAccess: SvdAccessMode;
    readonly deviceByteWidth: number;
  },
  periphName: string,
): PeriphDefaults => {
  const cached = ctx.periphDefaults.get(periphName);
  if (cached !== undefined) return cached;
  let access: SvdAccessMode = null;
  let width: number | null = null;
  const seen = new Set<string>();
  let curr = ctx.rawByName.get(periphName);
  while (curr !== undefined && !seen.has(curr.name)) {
    seen.add(curr.name);
    if (access === null && curr.ownAccess !== null) access = curr.ownAccess;
    if (width === null && curr.ownByteWidth !== null) width = curr.ownByteWidth;
    if (access !== null && width !== null) break;
    curr =
      curr.derivedFrom === null
        ? undefined
        : ctx.rawByName.get(curr.derivedFrom);
  }
  const res: PeriphDefaults = {
    access: access ?? ctx.deviceAccess,
    byteWidth: width ?? ctx.deviceByteWidth,
  };
  ctx.periphDefaults.set(periphName, res);
  return res;
};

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

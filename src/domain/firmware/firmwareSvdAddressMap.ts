import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";

type RawAddrEntry =
  | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
  | {
      readonly ambiguous: true;
      byteWidth: number;
      readonly candidateSet: Set<string>;
    };

const insertRegisterIntoAddressMap = (
  rawByAddress: Map<bigint, RawAddrEntry>,
  p: RawPeriph,
  r: ResolvedRegisterEntry,
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const addr = p.base + r.relOffset;
  const label = `${p.name}.${r.regName}`;
  const prev = rawByAddress.get(addr);
  if (prev === undefined) {
    const lim = chargeSvdChars(budget, label.length + 8);
    if (lim !== null) return lim;
    rawByAddress.set(addr, {
      ambiguous: false,
      spec: {
        peripheralName: p.name,
        registerName: r.regName,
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
    const prevLabel = `${prev.spec.peripheralName}.${prev.spec.registerName}`;
    if (prevLabel === label) return null;
    const lim = chargeSvdChars(budget, prevLabel.length + label.length + 4);
    if (lim !== null) return lim;
    rawByAddress.set(addr, {
      ambiguous: true,
      byteWidth: Math.max(prev.spec.byteWidth, r.byteWidth),
      candidateSet: new Set([prevLabel, label]),
    });
    return null;
  }
  if (r.byteWidth > prev.byteWidth) prev.byteWidth = r.byteWidth;
  if (!prev.candidateSet.has(label)) {
    const lim = chargeSvdChars(budget, label.length + 2);
    if (lim !== null) return lim;
    prev.candidateSet.add(label);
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
        : entry,
    );
  }
  return ok({
    totalRegistersParsed,
    byAddress,
    unresolvedDerivedFrom: lexSort(unresolved),
  });
}

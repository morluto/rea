import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdAddressBinding,
  SvdBitfieldSpec,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";

export const lookupSvdAddressBinding = (
  catalog: ParsedSvdBitfieldCatalog,
  targetAddress: bigint,
  accessBytes: number,
): SvdAddressBinding | undefined => {
  for (let back = 0; back < 8; back += 1) {
    if (targetAddress < BigInt(back)) break;
    const cand = targetAddress - BigInt(back);
    const entry = catalog.byAddress.get(cand);
    if (entry === undefined) continue;
    const regBytes = entry.ambiguous ? entry.byteWidth : entry.spec.byteWidth;
    if (back + accessBytes <= regBytes) {
      return entry.ambiguous
        ? {
            ambiguous: true,
            registerAddress: cand,
            candidates: entry.candidates,
          }
        : { ambiguous: false, spec: entry.spec, byteLaneOffset: back };
    }
  }
  return undefined;
};

export interface SvdCharBudget {
  readonly maxExpandedChars: number;
  usedChars: number;
}

export const chargeSvdChars = (
  budget: SvdCharBudget,
  delta: number,
): ParseFailureError<"limit"> | null => {
  const next = budget.usedChars + delta;
  if (next > budget.maxExpandedChars) {
    return decodeLimit(
      "cmsis-svd",
      `CMSIS-SVD bitfield metadata exceeded max_svd_expanded_chars (${String(budget.maxExpandedChars)}).`,
      {
        name: "max_svd_expanded_chars",
        maximum: budget.maxExpandedChars,
        required: next,
      },
    );
  }
  budget.usedChars = next;
  return null;
};

export const maskRange64 = (lsb: number, msb: number): bigint => {
  const width = msb - lsb + 1;
  if (width <= 0) return 0n;
  return ((1n << BigInt(width)) - 1n) << BigInt(lsb);
};

const HEX_RE = /^0[xX]([0-9a-fA-F]{1,16})$/u;
const BIN_0B_RE = /^0[bB]([01]{1,64})$/u;
const BIN_HASH_RE = /^#([01]{1,64})$/u;
const BIN_HASH_X_RE = /^#([01xX]{1,16})$/u;
const DEC_RE = /^([0-9]{1,19})$/u;

export const parseSvdUint = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const h = HEX_RE.exec(raw);
  if (h !== null) return BigInt(`0x${h[1]!}`);
  const b0 = BIN_0B_RE.exec(raw);
  if (b0 !== null) return BigInt(`0b${b0[1]!}`);
  const bh = BIN_HASH_RE.exec(raw);
  if (bh !== null) return BigInt(`0b${bh[1]!}`);
  const d = DEC_RE.exec(raw);
  if (d !== null) return BigInt(d[1]!);
  return null;
};

export const expandBinaryDontCare = (raw: string | null): readonly bigint[] => {
  const exact = parseSvdUint(raw);
  if (exact !== null) return [exact];
  if (raw === null) return [];
  const m = BIN_HASH_X_RE.exec(raw);
  if (m === null) return [];
  const pat = m[1]!.toLowerCase();
  const xPositions: number[] = [];
  let base = 0n;
  for (let i = 0; i < pat.length; i += 1) {
    base <<= 1n;
    const ch = pat[i];
    if (ch === "1") base |= 1n;
    else if (ch === "x") xPositions.push(pat.length - 1 - i);
  }
  if (xPositions.length > 4) return [];
  const total = 1 << xPositions.length;
  const out: bigint[] = [];
  for (let combo = 0; combo < total; combo += 1) {
    let v = base;
    for (let b = 0; b < xPositions.length; b += 1) {
      if (((combo >>> b) & 1) !== 0) v |= 1n << BigInt(xPositions[b]!);
    }
    out.push(v);
  }
  return out;
};

export const parseSvdAccess = (raw: string | null): SvdAccessMode => {
  if (raw === "read-only") return "read-only";
  if (raw === "write-only" || raw === "writeOnce") return "write-only";
  if (raw === "read-write" || raw === "read-writeOnce") return "read-write";
  return null;
};

export interface RawRegisterEntry {
  readonly regName: string;
  readonly relOffset: bigint;
  readonly ownByteWidth: number | null;
  readonly inheritedByteWidth: number;
  readonly ownAccess: SvdAccessMode;
  readonly inheritedAccess: SvdAccessMode;
  readonly derivedFrom: string | null;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
}

export interface ResolvedRegisterEntry {
  readonly regName: string;
  readonly relOffset: bigint;
  readonly byteWidth: number;
  readonly regAccess: SvdAccessMode;
  readonly definedMask: bigint;
  readonly fields: readonly SvdBitfieldSpec[];
}

export interface RawPeriph {
  readonly name: string;
  readonly base: bigint;
  readonly derivedFrom: string | null;
  readonly ownRegisters: readonly RawRegisterEntry[];
}

interface ResolveContext {
  readonly rawByName: ReadonlyMap<string, RawPeriph>;
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly periphVisiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
}

interface PeriphScopeState {
  readonly periphName: string;
  readonly localRawByName: ReadonlyMap<string, RawRegisterEntry>;
  readonly localResolved: Map<string, ResolvedRegisterEntry>;
  readonly regVisiting: Set<string>;
}

const mergeRegisterFields = (
  baseResolved: ResolvedRegisterEntry | null,
  ownFields: readonly SvdBitfieldSpec[],
  spec: {
    readonly byteWidth: number;
    readonly regAccess: SvdAccessMode;
    readonly budget: SvdCharBudget;
  },
): Result<
  {
    readonly fields: readonly SvdBitfieldSpec[];
    readonly definedMask: bigint;
  },
  ParseFailureError<"limit">
> => {
  const maxBit = spec.byteWidth * 8;
  const baseFields = baseResolved?.fields ?? [];
  if (
    ownFields.length === 0 &&
    baseResolved !== null &&
    baseFields.every(
      (f) => f.msb < maxBit && f.access === (f.ownAccess ?? spec.regAccess),
    )
  ) {
    return ok({ fields: baseFields, definedMask: baseResolved.definedMask });
  }
  const byName = new Map<string, SvdBitfieldSpec>();
  for (const f of baseFields) {
    if (f.msb >= maxBit) continue;
    const lim = chargeSvdChars(spec.budget, f.name.length + 16);
    if (lim !== null) return err(lim);
    byName.set(f.name, { ...f, access: f.ownAccess ?? spec.regAccess });
  }
  for (const f of ownFields) {
    if (f.msb >= maxBit) continue;
    const lim = chargeSvdChars(spec.budget, f.name.length + 16);
    if (lim !== null) return err(lim);
    byName.set(f.name, { ...f, access: f.ownAccess ?? spec.regAccess });
  }
  const fields = [...byName.values()].sort((a, b) => a.lsb - b.lsb);
  let definedMask = 0n;
  for (const f of fields) definedMask |= maskRange64(f.lsb, f.msb);
  return ok({ fields, definedMask });
};

const lookupDerivedBaseRegister = (
  ctx: ResolveContext,
  scope: PeriphScopeState,
  targetRef: string,
): Result<ResolvedRegisterEntry | null, ParseFailureError<"limit">> => {
  const lim = chargeSvdChars(ctx.budget, targetRef.length + 12);
  if (lim !== null) return err(lim);

  const dotIdx = targetRef.indexOf(".");
  if (dotIdx > 0) {
    const pName = targetRef.slice(0, dotIdx);
    const rName = targetRef.slice(dotIdx + 1);
    if (pName === scope.periphName) {
      const sibRaw = scope.localRawByName.get(rName);
      return sibRaw === undefined
        ? ok(null)
        : resolveOneRegister(ctx, scope, sibRaw);
    }
    const targetPeriph = ctx.rawByName.get(pName);
    if (targetPeriph === undefined) return ok(null);
    const pRes = resolvePeripheralMap(ctx, targetPeriph);
    if (!pRes.ok) return pRes;
    return ok(pRes.value.get(rName) ?? null);
  }

  const sibRaw = scope.localRawByName.get(targetRef);
  return sibRaw === undefined
    ? ok(null)
    : resolveOneRegister(ctx, scope, sibRaw);
};

function resolveOneRegister(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
): Result<ResolvedRegisterEntry | null, ParseFailureError<"limit">> {
  const existing = scope.localResolved.get(raw.regName);
  if (existing !== undefined) return ok(existing);
  const visitKey = `${scope.periphName}.${raw.regName}`;
  if (scope.regVisiting.has(visitKey)) {
    ctx.unresolved.add(visitKey);
    return ok(null);
  }

  let baseResolved: ResolvedRegisterEntry | null = null;
  if (raw.derivedFrom !== null) {
    scope.regVisiting.add(visitKey);
    const baseRes = lookupDerivedBaseRegister(ctx, scope, raw.derivedFrom);
    scope.regVisiting.delete(visitKey);
    if (!baseRes.ok) return baseRes;
    if (baseRes.value === null) {
      ctx.unresolved.add(`${visitKey}->${raw.derivedFrom}`);
      return ok(null);
    }
    baseResolved = baseRes.value;
  }

  const regAccess =
    raw.ownAccess ?? baseResolved?.regAccess ?? raw.inheritedAccess;
  const byteWidth =
    raw.ownByteWidth ?? baseResolved?.byteWidth ?? raw.inheritedByteWidth;
  const merged = mergeRegisterFields(
    baseResolved,
    raw.hasOwnFields ? raw.ownFields : [],
    { byteWidth, regAccess, budget: ctx.budget },
  );
  if (!merged.ok) return merged;
  const resolved: ResolvedRegisterEntry = {
    regName: raw.regName,
    relOffset: raw.relOffset,
    byteWidth,
    regAccess,
    definedMask: merged.value.definedMask,
    fields: merged.value.fields,
  };
  scope.localResolved.set(raw.regName, resolved);
  return ok(resolved);
}

export function resolvePeripheralMap(
  ctx: ResolveContext,
  p: RawPeriph,
): Result<
  ReadonlyMap<string, ResolvedRegisterEntry>,
  ParseFailureError<"limit">
> {
  const cached = ctx.periphMemo.get(p.name);
  if (cached !== undefined) return ok(cached);

  const hopLim = chargeSvdChars(ctx.budget, p.name.length + 16);
  if (hopLim !== null) return err(hopLim);

  if (ctx.periphVisiting.has(p.name)) {
    ctx.unresolved.add(p.name);
    return ok(new Map());
  }

  const mergedByName = new Map<string, ResolvedRegisterEntry>();
  if (p.derivedFrom !== null) {
    const parent = ctx.rawByName.get(p.derivedFrom);
    if (parent === undefined) {
      ctx.unresolved.add(`${p.name}->${p.derivedFrom}`);
      return ok(new Map());
    }
    ctx.periphVisiting.add(p.name);
    const parentRes = resolvePeripheralMap(ctx, parent);
    ctx.periphVisiting.delete(p.name);
    if (!parentRes.ok) return parentRes;
    for (const [rName, rEntry] of parentRes.value) {
      const copyLim = chargeSvdChars(
        ctx.budget,
        p.name.length + rName.length + 16,
      );
      if (copyLim !== null) return err(copyLim);
      mergedByName.set(rName, rEntry);
    }
  }

  const localRawByName = new Map<string, RawRegisterEntry>();
  for (const r of p.ownRegisters) localRawByName.set(r.regName, r);
  const scope: PeriphScopeState = {
    periphName: p.name,
    localRawByName,
    localResolved: new Map(),
    regVisiting: new Set(),
  };

  for (const r of p.ownRegisters) {
    const res = resolveOneRegister(ctx, scope, r);
    if (!res.ok) return res;
    if (res.value !== null) mergedByName.set(r.regName, res.value);
  }

  ctx.periphMemo.set(p.name, mergedByName);
  return ok(mergedByName);
}

type RawAddrEntry =
  | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
  | {
      readonly ambiguous: true;
      readonly byteWidth: number;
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
  if (!prev.candidateSet.has(label)) {
    const lim = chargeSvdChars(budget, label.length + 2);
    if (lim !== null) return lim;
    prev.candidateSet.add(label);
  }
  return null;
};

export const buildResolvedSvdCatalog = (
  rawList: readonly RawPeriph[],
  rawByName: ReadonlyMap<string, RawPeriph>,
  budget: SvdCharBudget,
): Result<ParsedSvdBitfieldCatalog, ParseFailureError<"limit">> => {
  const ctx: ResolveContext = {
    rawByName,
    periphMemo: new Map(),
    periphVisiting: new Set(),
    unresolved: new Set(),
    budget,
  };
  const rawByAddress = new Map<bigint, RawAddrEntry>();
  // not-an-allowance: count of parsed SVD register descriptors
  let totalRegistersParsed = 0;

  for (const p of rawList) {
    const merged = resolvePeripheralMap(ctx, p);
    if (!merged.ok) return merged;
    for (const r of merged.value.values()) {
      totalRegistersParsed += 1;
      const lim = insertRegisterIntoAddressMap(rawByAddress, p, r, budget);
      if (lim !== null) return err(lim);
    }
  }

  const byAddress = new Map<
    bigint,
    | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
    | {
        readonly ambiguous: true;
        readonly byteWidth: number;
        readonly candidates: readonly string[];
      }
  >();
  for (const [addr, entry] of rawByAddress) {
    byAddress.set(
      addr,
      entry.ambiguous
        ? {
            ambiguous: true,
            byteWidth: entry.byteWidth,
            candidates: [...entry.candidateSet].sort((a, b) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          }
        : entry,
    );
  }

  return ok({
    totalRegistersParsed,
    byAddress,
    unresolvedDerivedFrom: [...ctx.unresolved].sort(),
  });
};

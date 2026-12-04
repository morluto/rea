import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdBitfieldSpec,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import { maskRange64 } from "./firmwareSvdValueParsers.js";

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
  readonly maxFieldMsb: number;
  readonly allFieldsHaveExplicitAccess: boolean;
  readonly fields: readonly SvdBitfieldSpec[];
}

export interface RawPeriph {
  readonly name: string;
  readonly base: bigint;
  readonly derivedFrom: string | null;
  readonly ownRegisters: readonly RawRegisterEntry[];
}

interface PeriphScopeState {
  readonly periphName: string;
  readonly localRawByName: ReadonlyMap<string, RawRegisterEntry>;
  readonly localResolved: Map<string, ResolvedRegisterEntry | null>;
}

interface ResolveContext {
  readonly rawByName: ReadonlyMap<string, RawPeriph>;
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly scopeByPeriph: Map<string, PeriphScopeState>;
  readonly periphVisiting: Set<string>;
  readonly regVisiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
  steps: number;
}

interface MergedFieldsSummary {
  readonly fields: readonly SvdBitfieldSpec[];
  readonly definedMask: bigint;
  readonly maxFieldMsb: number;
  readonly allFieldsHaveExplicitAccess: boolean;
}

const copyFilteredFieldSliceSteps = function* (
  ctx: ResolveContext,
  source: readonly SvdBitfieldSpec[],
  dst: {
    readonly maxBit: number;
    readonly regAccess: SvdAccessMode;
    readonly byName: Map<string, SvdBitfieldSpec>;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  for (const f of source) {
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
    const cost = f.msb >= dst.maxBit ? 4 : f.name.length + 16;
    const lim = chargeSvdChars(ctx.budget, cost);
    if (lim !== null) return lim;
    if (f.msb < dst.maxBit) {
      dst.byName.set(f.name, { ...f, access: f.ownAccess ?? dst.regAccess });
    }
  }
  return null;
};

function* mergeRegisterFieldsSteps(
  ctx: ResolveContext,
  baseResolved: ResolvedRegisterEntry | null,
  ownFields: readonly SvdBitfieldSpec[],
  spec: { readonly byteWidth: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<MergedFieldsSummary, ParseFailureError<"limit">>,
  void
> {
  const maxBit = spec.byteWidth * 8;
  if (
    ownFields.length === 0 &&
    baseResolved !== null &&
    baseResolved.maxFieldMsb < maxBit &&
    (baseResolved.regAccess === spec.regAccess ||
      baseResolved.allFieldsHaveExplicitAccess)
  ) {
    return ok(baseResolved);
  }
  const dst = {
    maxBit,
    regAccess: spec.regAccess,
    byName: new Map<string, SvdBitfieldSpec>(),
  };
  const baseLim = yield* copyFilteredFieldSliceSteps(
    ctx,
    baseResolved?.fields ?? [],
    dst,
  );
  if (baseLim !== null) return err(baseLim);
  const ownLim = yield* copyFilteredFieldSliceSteps(ctx, ownFields, dst);
  if (ownLim !== null) return err(ownLim);

  const fields = [...dst.byName.values()].sort((a, b) => a.lsb - b.lsb);
  let definedMask = 0n;
  let maxFieldMsb = -1;
  let allFieldsHaveExplicitAccess = true;
  for (const f of fields) {
    definedMask |= maskRange64(f.lsb, f.msb);
    if (f.msb > maxFieldMsb) maxFieldMsb = f.msb;
    if (f.ownAccess === null) allFieldsHaveExplicitAccess = false;
  }
  return ok({ fields, definedMask, maxFieldMsb, allFieldsHaveExplicitAccess });
}

type ResolveTask =
  | {
      readonly kind: "periph";
      readonly p: RawPeriph;
      readonly stage: "enter" | "build";
    }
  | {
      readonly kind: "reg";
      readonly scope: PeriphScopeState;
      readonly raw: RawRegisterEntry;
      readonly stage: "enter" | "finish";
    };

const getOrCreateScope = (
  ctx: ResolveContext,
  p: RawPeriph,
): PeriphScopeState => {
  const existing = ctx.scopeByPeriph.get(p.name);
  if (existing !== undefined) return existing;
  const localRawByName = new Map<string, RawRegisterEntry>();
  for (const r of p.ownRegisters) localRawByName.set(r.regName, r);
  const created: PeriphScopeState = {
    periphName: p.name,
    localRawByName,
    localResolved: new Map(),
  };
  ctx.scopeByPeriph.set(p.name, created);
  return created;
};

function* finalizeResolvedRegisterSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  baseResolved: ResolvedRegisterEntry | null,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const regAccess =
    raw.ownAccess ?? baseResolved?.regAccess ?? raw.inheritedAccess;
  const byteWidth =
    raw.ownByteWidth ?? baseResolved?.byteWidth ?? raw.inheritedByteWidth;
  const merged = yield* mergeRegisterFieldsSteps(
    ctx,
    baseResolved,
    raw.hasOwnFields ? raw.ownFields : [],
    { byteWidth, regAccess },
  );
  if (!merged.ok) return merged.error;
  scope.localResolved.set(raw.regName, {
    regName: raw.regName,
    relOffset: raw.relOffset,
    byteWidth,
    regAccess,
    definedMask: merged.value.definedMask,
    maxFieldMsb: merged.value.maxFieldMsb,
    allFieldsHaveExplicitAccess: merged.value.allFieldsHaveExplicitAccess,
    fields: merged.value.fields,
  });
  return null;
}

const parseDerivedRegRef = (scopeName: string, targetRef: string) => {
  const dotIdx = targetRef.indexOf(".");
  return dotIdx > 0
    ? { pName: targetRef.slice(0, dotIdx), rName: targetRef.slice(dotIdx + 1) }
    : { pName: scopeName, rName: targetRef };
};

function* finishRegTaskSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  visitKey: string,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  ctx.regVisiting.delete(visitKey);
  const { pName, rName } = parseDerivedRegRef(
    scope.periphName,
    raw.derivedFrom!,
  );
  const baseResolved =
    pName === scope.periphName
      ? (scope.localResolved.get(rName) ?? null)
      : (ctx.periphMemo.get(pName)?.get(rName) ??
        ctx.scopeByPeriph.get(pName)?.localResolved.get(rName) ??
        null);
  if (baseResolved === null) {
    ctx.unresolved.add(`${visitKey}->${raw.derivedFrom!}`);
    scope.localResolved.set(raw.regName, null);
    return null;
  }
  return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, baseResolved);
}

function* stepRegTaskSteps(
  ctx: ResolveContext,
  stack: ResolveTask[],
  task: Extract<ResolveTask, { readonly kind: "reg" }>,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { scope, raw } = task;
  const visitKey = `${scope.periphName}.${raw.regName}`;
  if (task.stage === "finish") {
    return yield* finishRegTaskSteps(ctx, scope, raw, visitKey);
  }
  if (scope.localResolved.has(raw.regName)) return null;
  if (ctx.regVisiting.has(visitKey)) {
    ctx.unresolved.add(visitKey);
    scope.localResolved.set(raw.regName, null);
    return null;
  }
  if (raw.derivedFrom === null) {
    return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, null);
  }
  const lim = chargeSvdChars(ctx.budget, raw.derivedFrom.length + 12);
  if (lim !== null) return lim;

  const { pName, rName } = parseDerivedRegRef(
    scope.periphName,
    raw.derivedFrom,
  );
  const targetPeriph = ctx.rawByName.get(pName);
  const targetScope =
    pName === scope.periphName
      ? scope
      : targetPeriph !== undefined
        ? getOrCreateScope(ctx, targetPeriph)
        : undefined;
  const sibRaw = targetScope?.localRawByName.get(rName);
  if (
    targetPeriph === undefined ||
    (pName === scope.periphName && sibRaw === undefined)
  ) {
    ctx.unresolved.add(`${visitKey}->${raw.derivedFrom}`);
    scope.localResolved.set(raw.regName, null);
    return null;
  }
  ctx.regVisiting.add(visitKey);
  stack.push({ kind: "reg", scope, raw, stage: "finish" });
  if (pName === scope.periphName) {
    stack.push({ kind: "reg", scope, raw: sibRaw!, stage: "enter" });
  } else if (!ctx.periphMemo.has(pName) && !ctx.periphVisiting.has(pName)) {
    stack.push({ kind: "periph", p: targetPeriph, stage: "enter" });
  } else if (ctx.periphVisiting.has(pName) && sibRaw !== undefined) {
    stack.push({
      kind: "reg",
      scope: targetScope!,
      raw: sibRaw,
      stage: "enter",
    });
  }
  return null;
}

function* stepPeriphBuildSteps(
  ctx: ResolveContext,
  p: RawPeriph,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (!ctx.periphVisiting.has(p.name)) return null;
  ctx.periphVisiting.delete(p.name);
  const mergedByName = new Map<string, ResolvedRegisterEntry>();
  const parentMap =
    p.derivedFrom === null ? undefined : ctx.periphMemo.get(p.derivedFrom);
  if (parentMap !== undefined) {
    for (const [rName, rEntry] of parentMap) {
      ctx.steps += 1;
      if ((ctx.steps & 0x3ff) === 0) yield "step";
      const copyLim = chargeSvdChars(
        ctx.budget,
        p.name.length + rName.length + 16,
      );
      if (copyLim !== null) return copyLim;
      mergedByName.set(rName, rEntry);
    }
  }
  const scope = getOrCreateScope(ctx, p);
  for (const r of p.ownRegisters) {
    const val = scope.localResolved.get(r.regName);
    if (val !== null && val !== undefined) mergedByName.set(r.regName, val);
  }
  ctx.periphMemo.set(p.name, mergedByName);
  return null;
}

function* stepPeriphTaskSteps(
  ctx: ResolveContext,
  stack: ResolveTask[],
  task: Extract<ResolveTask, { readonly kind: "periph" }>,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { p } = task;
  if (task.stage === "build") return yield* stepPeriphBuildSteps(ctx, p);
  if (ctx.periphMemo.has(p.name)) return null;

  const hopLim = chargeSvdChars(ctx.budget, p.name.length + 16);
  if (hopLim !== null) return hopLim;
  if (ctx.periphVisiting.has(p.name)) {
    ctx.unresolved.add(p.name);
    ctx.periphMemo.set(p.name, new Map());
    return null;
  }
  if (p.derivedFrom !== null && !ctx.rawByName.has(p.derivedFrom)) {
    ctx.unresolved.add(`${p.name}->${p.derivedFrom}`);
    ctx.periphMemo.set(p.name, new Map());
    return null;
  }

  ctx.periphVisiting.add(p.name);
  stack.push({ kind: "periph", p, stage: "build" });
  const scope = getOrCreateScope(ctx, p);
  for (let i = p.ownRegisters.length - 1; i >= 0; i -= 1) {
    stack.push({
      kind: "reg",
      scope,
      raw: p.ownRegisters[i]!,
      stage: "enter",
    });
  }
  if (p.derivedFrom !== null && !ctx.periphMemo.has(p.derivedFrom)) {
    stack.push({
      kind: "periph",
      p: ctx.rawByName.get(p.derivedFrom)!,
      stage: "enter",
    });
  }
  return null;
}

function* resolvePeripheralMapSteps(
  ctx: ResolveContext,
  startP: RawPeriph,
): Generator<
  "step",
  Result<
    ReadonlyMap<string, ResolvedRegisterEntry>,
    ParseFailureError<"limit">
  >,
  void
> {
  const stack: ResolveTask[] = [{ kind: "periph", p: startP, stage: "enter" }];
  while (stack.length > 0) {
    ctx.steps += 1;
    if ((ctx.steps & 0x3ff) === 0) yield "step";
    const task = stack.pop()!;
    const lim =
      task.kind === "periph"
        ? yield* stepPeriphTaskSteps(ctx, stack, task)
        : yield* stepRegTaskSteps(ctx, stack, task);
    if (lim !== null) return err(lim);
  }
  return ok(ctx.periphMemo.get(startP.name) ?? new Map());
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

export function* buildResolvedSvdCatalogSteps(
  rawList: readonly RawPeriph[],
  rawByName: ReadonlyMap<string, RawPeriph>,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ParsedSvdBitfieldCatalog, ParseFailureError<"limit">>,
  void
> {
  const ctx: ResolveContext = {
    rawByName,
    periphMemo: new Map(),
    scopeByPeriph: new Map(),
    periphVisiting: new Set(),
    regVisiting: new Set(),
    unresolved: new Set(),
    budget,
    steps: 0,
  };
  const rawByAddress = new Map<bigint, RawAddrEntry>();
  // not-an-allowance: count of parsed SVD register descriptors
  let totalRegistersParsed = 0;
  for (const p of rawList) {
    const merged = yield* resolvePeripheralMapSteps(ctx, p);
    if (!merged.ok) return merged;
    for (const r of merged.value.values()) {
      totalRegistersParsed += 1;
      ctx.steps += 1;
      if ((ctx.steps & 0x3ff) === 0) yield "step";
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
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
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
    unresolvedDerivedFrom: lexSort(ctx.unresolved),
  });
}

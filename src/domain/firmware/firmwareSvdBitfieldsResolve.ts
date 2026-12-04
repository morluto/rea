import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import { assembleCatalogAddressMapSteps } from "./firmwareSvdAddressMap.js";
import { resolveCatalogFieldEnumsSteps } from "./firmwareSvdEnumResolve.js";
import {
  resolveCatalogDerivedFieldsSteps,
  type SvdFieldItem,
} from "./firmwareSvdFieldResolve.js";
import {
  mergeFieldItemsMapSteps,
  summarizeConcreteFields,
} from "./firmwareSvdFieldXml.js";

interface PeriphDefaults {
  readonly access: SvdAccessMode;
  readonly byteWidth: number;
}

export interface SvdCharBudget {
  readonly maxExpandedChars: number;
  usedChars: number;
  hasDerivedEnum?: boolean;
  hasDerivedField?: boolean;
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
  readonly clusterByteWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly clusterAccess: SvdAccessMode;
  readonly derivedFrom: string | null;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
  readonly ownFieldItems?: readonly SvdFieldItem[];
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
  readonly fieldItems?: readonly SvdFieldItem[];
}

export interface RawPeriph {
  readonly name: string;
  readonly base: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownByteWidth: number | null;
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
  readonly periphDefaults: Map<string, PeriphDefaults>;
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly scopeByPeriph: Map<string, PeriphScopeState>;
  readonly periphVisiting: Set<string>;
  readonly regVisiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly deviceAccess: SvdAccessMode;
  readonly deviceByteWidth: number;
  readonly budget: SvdCharBudget;
  steps: number;
}

interface MergedFieldsSummary {
  readonly fields: readonly SvdBitfieldSpec[];
  readonly fieldItems?: readonly SvdFieldItem[];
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
  raw: RawRegisterEntry,
  spec: { readonly byteWidth: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<MergedFieldsSummary, ParseFailureError<"limit">>,
  void
> {
  const maxBit = spec.byteWidth * 8;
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
      ctx.budget,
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
    ctx,
    baseResolved?.fields ?? [],
    dst,
  );
  if (baseLim !== null) return err(baseLim);
  const ownLim = yield* copyFilteredFieldSliceSteps(ctx, ownFields, dst);
  if (ownLim !== null) return err(ownLim);
  return ok({
    ...summarizeConcreteFields(dst.byName, hasPendingDerived),
    ...(mergedItems === undefined ? {} : { fieldItems: mergedItems }),
  });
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

const resolvePeriphDefaults = (
  ctx: ResolveContext,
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

function* finalizeResolvedRegisterSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  baseResolved: ResolvedRegisterEntry | null,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const pDef = resolvePeriphDefaults(ctx, scope.periphName);
  const regAccess =
    raw.ownAccess ??
    baseResolved?.regAccess ??
    raw.clusterAccess ??
    pDef.access;
  const byteWidth =
    raw.ownByteWidth ??
    baseResolved?.byteWidth ??
    raw.clusterByteWidth ??
    pDef.byteWidth;
  const merged = yield* mergeRegisterFieldsSteps(ctx, baseResolved, raw, {
    byteWidth,
    regAccess,
  });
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
    ...(merged.value.fieldItems === undefined
      ? {}
      : { fieldItems: merged.value.fieldItems }),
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

export function* buildResolvedSvdCatalogSteps(
  rawList: readonly RawPeriph[],
  rawByName: ReadonlyMap<string, RawPeriph>,
  defaults: {
    readonly deviceAccess: SvdAccessMode;
    readonly deviceByteWidth: number;
    readonly budget: SvdCharBudget;
  },
): Generator<
  "step",
  Result<ParsedSvdBitfieldCatalog, ParseFailureError<"limit">>,
  void
> {
  const ctx: ResolveContext = {
    rawByName,
    periphDefaults: new Map(),
    periphMemo: new Map(),
    scopeByPeriph: new Map(),
    periphVisiting: new Set(),
    regVisiting: new Set(),
    unresolved: new Set(),
    deviceAccess: defaults.deviceAccess,
    deviceByteWidth: defaults.deviceByteWidth,
    budget: defaults.budget,
    steps: 0,
  };
  for (const p of rawList) {
    const merged = yield* resolvePeripheralMapSteps(ctx, p);
    if (!merged.ok) return merged;
  }
  const fieldLim = yield* resolveCatalogDerivedFieldsSteps(
    rawList,
    ctx.periphMemo,
    ctx.unresolved,
    ctx.budget,
  );
  if (fieldLim !== null) return err(fieldLim);
  const enumLim = yield* resolveCatalogFieldEnumsSteps(
    rawList,
    ctx.periphMemo,
    ctx.unresolved,
    ctx.budget,
  );
  if (enumLim !== null) return err(enumLim);
  return yield* assembleCatalogAddressMapSteps(
    rawList,
    ctx.periphMemo,
    ctx.unresolved,
    ctx.budget,
  );
}

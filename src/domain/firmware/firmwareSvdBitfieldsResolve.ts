import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import {
  assembleCatalogAddressMapSteps,
  copyFilteredFieldSliceSteps,
  resolveDerivedRegTarget,
  resolvePeriphDefaultsSteps,
} from "./firmwareSvdAddressMap.js";
import { resolveCatalogFieldEnumsSteps } from "./firmwareSvdEnumResolve.js";
import {
  resolveCatalogDerivedFieldsSteps,
  type SvdFieldItem,
} from "./firmwareSvdFieldResolve.js";
import {
  mergeFieldItemsMapSteps,
  summarizeConcreteFields,
} from "./firmwareSvdFieldXml.js";

export interface PeriphDefaults {
  readonly access: SvdAccessMode;
  readonly bitWidth: number;
}

export interface SvdCharBudget {
  readonly maxExpandedChars: number;
  usedChars: number;
  hasDerivedCluster?: boolean;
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
  readonly regKey: string;
  readonly displayName: string;
  readonly svdPath: string;
  readonly clusterPath: readonly string[];
  readonly relOffset: bigint;
  readonly ownBitWidth: number | null;
  readonly clusterBitWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly clusterAccess: SvdAccessMode;
  readonly derivedFrom: string | null;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
  readonly ownFieldItems?: readonly SvdFieldItem[];
}

export interface ResolvedRegisterEntry {
  readonly regKey: string;
  readonly displayName: string;
  readonly svdPath: string;
  readonly clusterPath: readonly string[];
  readonly relOffset: bigint;
  readonly bitWidth: number;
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
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly ownRegisters: readonly RawRegisterEntry[];
}

interface PeriphScopeState {
  readonly periphName: string;
  readonly localRawByKey: ReadonlyMap<string, RawRegisterEntry>;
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
  readonly deviceBitWidth: number;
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

function* mergeRegisterFieldsSteps(
  ctx: ResolveContext,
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
    ctx.budget,
    baseResolved?.fields ?? [],
    dst,
  );
  if (baseLim !== null) return err(baseLim);
  const ownLim = yield* copyFilteredFieldSliceSteps(ctx.budget, ownFields, dst);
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
  const localRawByKey = new Map<string, RawRegisterEntry>();
  for (const r of p.ownRegisters) localRawByKey.set(r.regKey, r);
  const created: PeriphScopeState = {
    periphName: p.name,
    localRawByKey,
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
  const pDefRes = yield* resolvePeriphDefaultsSteps(ctx, scope.periphName);
  if (!pDefRes.ok) return pDefRes.error;
  const pDef = pDefRes.value;
  const regAccess =
    raw.ownAccess ??
    baseResolved?.regAccess ??
    raw.clusterAccess ??
    pDef.access;
  const bitWidth =
    raw.ownBitWidth ??
    baseResolved?.bitWidth ??
    raw.clusterBitWidth ??
    pDef.bitWidth;
  const byteWidth = (bitWidth + 7) >> 3;
  const merged = yield* mergeRegisterFieldsSteps(ctx, baseResolved, raw, {
    bitWidth,
    regAccess,
  });
  if (!merged.ok) return merged.error;
  scope.localResolved.set(raw.regKey, {
    regKey: raw.regKey,
    displayName: raw.displayName,
    svdPath: raw.svdPath,
    clusterPath: raw.clusterPath,
    relOffset: raw.relOffset,
    bitWidth,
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

const lookupSamePeriphInheritedReg = (
  ctx: ResolveContext,
  periphName: string,
  rKey: string,
): ResolvedRegisterEntry | null => {
  const ownP = ctx.rawByName.get(periphName);
  return ownP?.derivedFrom != null
    ? (ctx.periphMemo.get(ownP.derivedFrom)?.get(rKey) ?? null)
    : null;
};

function* finishRegTaskSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  visitKey: string,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  ctx.regVisiting.delete(visitKey);
  const { pName, rKey } = resolveDerivedRegTarget(
    ctx.rawByName,
    scope.periphName,
    scope.localRawByKey,
    raw,
  );
  const baseResolved =
    pName === scope.periphName
      ? (scope.localResolved.get(rKey) ??
        lookupSamePeriphInheritedReg(ctx, scope.periphName, rKey))
      : (ctx.periphMemo.get(pName)?.get(rKey) ??
        ctx.scopeByPeriph.get(pName)?.localResolved.get(rKey) ??
        null);
  if (baseResolved === null) {
    ctx.unresolved.add(
      `${scope.periphName}.${raw.svdPath}->${raw.derivedFrom!}`,
    );
    scope.localResolved.set(raw.regKey, null);
    return null;
  }
  return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, baseResolved);
}

const pushDerivedRegDependency = (
  ctx: ResolveContext,
  stack: ResolveTask[],
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
): boolean => {
  const { pName, rKey } = resolveDerivedRegTarget(
    ctx.rawByName,
    scope.periphName,
    scope.localRawByKey,
    raw,
  );
  const targetPeriph = ctx.rawByName.get(pName);
  if (targetPeriph === undefined) return false;
  if (pName === scope.periphName) {
    const sibRaw = scope.localRawByKey.get(rKey);
    if (
      sibRaw === undefined &&
      lookupSamePeriphInheritedReg(ctx, pName, rKey) === null
    ) {
      return false;
    }
    stack.push({ kind: "reg", scope, raw, stage: "finish" });
    if (sibRaw !== undefined) {
      stack.push({ kind: "reg", scope, raw: sibRaw, stage: "enter" });
    }
    return true;
  }
  const targetScope = getOrCreateScope(ctx, targetPeriph);
  const sibRaw = targetScope.localRawByKey.get(rKey);
  stack.push({ kind: "reg", scope, raw, stage: "finish" });
  if (!ctx.periphMemo.has(pName) && !ctx.periphVisiting.has(pName)) {
    stack.push({ kind: "periph", p: targetPeriph, stage: "enter" });
  } else if (ctx.periphVisiting.has(pName) && sibRaw !== undefined) {
    stack.push({
      kind: "reg",
      scope: targetScope,
      raw: sibRaw,
      stage: "enter",
    });
  }
  return true;
};

function* stepRegTaskSteps(
  ctx: ResolveContext,
  stack: ResolveTask[],
  task: Extract<ResolveTask, { readonly kind: "reg" }>,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { scope, raw } = task;
  const visitKey = compositeKey([scope.periphName, raw.regKey]);
  if (task.stage === "finish") {
    return yield* finishRegTaskSteps(ctx, scope, raw, visitKey);
  }
  if (scope.localResolved.has(raw.regKey)) return null;
  if (ctx.regVisiting.has(visitKey)) {
    ctx.unresolved.add(`${scope.periphName}.${raw.svdPath}`);
    scope.localResolved.set(raw.regKey, null);
    return null;
  }
  if (raw.derivedFrom === null) {
    return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, null);
  }
  const lim = chargeSvdChars(ctx.budget, raw.derivedFrom.length + 12);
  if (lim !== null) return lim;
  if (!pushDerivedRegDependency(ctx, stack, scope, raw)) {
    ctx.unresolved.add(
      `${scope.periphName}.${raw.svdPath}->${raw.derivedFrom}`,
    );
    scope.localResolved.set(raw.regKey, null);
    return null;
  }
  ctx.regVisiting.add(visitKey);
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
    for (const [rKey, rEntry] of parentMap) {
      ctx.steps += 1;
      if ((ctx.steps & 0x3ff) === 0) yield "step";
      const copyLim = chargeSvdChars(
        ctx.budget,
        p.name.length + rEntry.displayName.length + 16,
      );
      if (copyLim !== null) return copyLim;
      mergedByName.set(rKey, rEntry);
    }
  }
  const scope = getOrCreateScope(ctx, p);
  for (const r of p.ownRegisters) {
    const val = scope.localResolved.get(r.regKey);
    if (val !== null && val !== undefined) mergedByName.set(r.regKey, val);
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
    readonly deviceBitWidth: number;
    readonly budget: SvdCharBudget;
    readonly initialUnresolved?: ReadonlySet<string>;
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
    unresolved: new Set(defaults.initialUnresolved),
    deviceAccess: defaults.deviceAccess,
    deviceBitWidth: defaults.deviceBitWidth,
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

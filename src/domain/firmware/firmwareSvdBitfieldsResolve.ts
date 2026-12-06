import type { Budget } from "../budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAccessMode,
  SvdAddressBlockRange,
  SvdBitfieldSpec,
  SvdFieldItem,
} from "./firmwareSvdBitfieldTypes.js";
import {
  assembleCatalogAddressMapSteps,
  getOrBuildLocalRawMapSteps,
  resolveDerivedRegTarget,
  resolvePeriphDefaultsSteps,
} from "./firmwareSvdAddressMap.js";
import { resolveCatalogFieldEnumsSteps } from "./firmwareSvdEnumResolve.js";
import { resolveCatalogDerivedFieldsSteps } from "./firmwareSvdFieldResolve.js";
import {
  type ReboundFieldsMemo,
  copyInheritedParentMapSteps,
  mergeRegisterFieldsSteps,
  rebindInheritedRegisterSteps,
} from "./firmwareSvdScopeMerge.js";
import { chargeBulkChars } from "./firmwareSvdValueParsers.js";

export interface PeriphDefaults {
  readonly access: SvdAccessMode;
  readonly bitWidth: number;
}

export interface SvdCharBudget {
  readonly budget: Budget;
  readonly chargePerItemPadding?: boolean;
  readonly skipPerHopOverhead?: boolean;
  hasDerivedCluster?: boolean;
  hasDerivedEnum?: boolean;
  hasDerivedField?: boolean;
}

export const chargeSvdChars = (
  budget: SvdCharBudget,
  delta: number,
): ParseFailureError<"limit"> | null => {
  if (!budget.budget.tryCharge(delta)) {
    return decodeLimit(
      "cmsis-svd",
      `CMSIS-SVD bitfield metadata exceeded max_svd_expanded_chars (${String(budget.budget.maximum)}).`,
      {
        name: "max_svd_expanded_chars",
        maximum: budget.budget.maximum,
      },
    );
  }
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
  readonly explicitBitWidth: number | null;
  readonly bitWidth: number;
  readonly byteWidth: number;
  readonly explicitAccess: SvdAccessMode;
  readonly regAccess: SvdAccessMode;
  readonly definedMask: bigint;
  readonly maxFieldMsb: number;
  readonly allFieldsHaveExplicitAccess: boolean;
  readonly fields: readonly SvdBitfieldSpec[];
  readonly fieldItems?: readonly SvdFieldItem[];
  readonly rawFields64: readonly SvdBitfieldSpec[];
  readonly rawFieldItems64?: readonly SvdFieldItem[];
}

export interface RawPeriph {
  readonly name: string;
  readonly base: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly ownAddressBlocks?: readonly SvdAddressBlockRange[] | null;
  readonly ownRegisters: readonly RawRegisterEntry[];
}

interface PeriphScopeState {
  readonly periphName: string;
  readonly localRawByKey: ReadonlyMap<string, RawRegisterEntry>;
  readonly localResolved: Map<string, ResolvedRegisterEntry | null>;
}

interface ResolveContext {
  readonly rawByName: ReadonlyMap<string, RawPeriph>;
  readonly rawKeyMapCache: WeakMap<
    readonly RawRegisterEntry[],
    ReadonlyMap<string, RawRegisterEntry>
  >;
  readonly rebindMemo: ReboundFieldsMemo;
  readonly periphDefaults: Map<string, PeriphDefaults>;
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly scopeByPeriph: Map<string, PeriphScopeState>;
  readonly periphVisiting: Set<string>;
  readonly regVisiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly deviceAccess: SvdAccessMode;
  readonly deviceBitWidth: number;
  readonly budget: SvdCharBudget;
  readonly strictDerivedFrom: boolean;
  steps: number;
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

function* getOrCreateScopeSteps(
  ctx: ResolveContext,
  p: RawPeriph,
): Generator<
  "step",
  Result<PeriphScopeState, ParseFailureError<"limit">>,
  void
> {
  const existing = ctx.scopeByPeriph.get(p.name);
  if (existing !== undefined) return ok(existing);
  const mapRes = yield* getOrBuildLocalRawMapSteps(
    ctx.rawKeyMapCache,
    p.ownRegisters,
    ctx.budget,
  );
  if (!mapRes.ok) return mapRes;
  const created: PeriphScopeState = {
    periphName: p.name,
    localRawByKey: mapRes.value,
    localResolved: new Map(),
  };
  ctx.scopeByPeriph.set(p.name, created);
  return ok(created);
}

function* finalizeResolvedRegisterSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  base: {
    readonly resolved: ResolvedRegisterEntry | null;
    readonly samePeriph: boolean;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (!ctx.budget.skipPerHopOverhead) {
    const entryLim = chargeSvdChars(
      ctx.budget,
      scope.periphName.length + raw.svdPath.length + 16,
    );
    if (entryLim !== null) return entryLim;
  }
  const pDefRes = yield* resolvePeriphDefaultsSteps(ctx, scope.periphName);
  if (!pDefRes.ok) return pDefRes.error;
  const pDef = pDefRes.value;
  const baseResolved = base.resolved;
  const explicitAccess =
    raw.ownAccess ?? baseResolved?.explicitAccess ?? raw.clusterAccess;
  const regAccess =
    explicitAccess ??
    (base.samePeriph ? pDef.access : (baseResolved?.regAccess ?? pDef.access));
  const explicitBitWidth =
    raw.ownBitWidth ?? baseResolved?.explicitBitWidth ?? raw.clusterBitWidth;
  const bitWidth =
    explicitBitWidth ??
    (base.samePeriph
      ? pDef.bitWidth
      : (baseResolved?.bitWidth ?? pDef.bitWidth));
  const byteWidth = (bitWidth + 7) >> 3;
  const merged = yield* mergeRegisterFieldsSteps(
    ctx.budget,
    baseResolved,
    raw,
    {
      bitWidth,
      explicitBitWidth,
      regAccess,
    },
  );
  if (!merged.ok) return merged.error;
  scope.localResolved.set(raw.regKey, {
    regKey: raw.regKey,
    displayName: raw.displayName,
    svdPath: raw.svdPath,
    clusterPath: raw.clusterPath,
    relOffset: raw.relOffset,
    explicitBitWidth,
    bitWidth,
    byteWidth,
    explicitAccess,
    regAccess,
    definedMask: merged.value.definedMask,
    maxFieldMsb: merged.value.maxFieldMsb,
    allFieldsHaveExplicitAccess: merged.value.allFieldsHaveExplicitAccess,
    fields: merged.value.fields,
    rawFields64: merged.value.rawFields64,
    ...(merged.value.fieldItems === undefined
      ? {}
      : { fieldItems: merged.value.fieldItems }),
    ...(merged.value.rawFieldItems64 === undefined
      ? {}
      : { rawFieldItems64: merged.value.rawFieldItems64 }),
  });
  return null;
}

type RegTargetLookup =
  | { readonly kind: "missing" }
  | {
      readonly kind: "memo";
      readonly entry: ResolvedRegisterEntry;
      readonly ownerName: string;
    }
  | {
      readonly kind: "raw";
      readonly scope: PeriphScopeState;
      readonly raw: RawRegisterEntry;
      readonly ownerName: string;
    };

function* findDeclaringRegisterTargetSteps(
  ctx: ResolveContext,
  startPeriphName: string,
  rKey: string,
  chargeHops: boolean,
): Generator<
  "step",
  Result<RegTargetLookup, ParseFailureError<"limit">>,
  void
> {
  const seen = new Set<string>();
  let curr = ctx.rawByName.get(startPeriphName);
  while (curr !== undefined) {
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
    if (seen.has(curr.name)) return ok({ kind: "missing" });
    seen.add(curr.name);
    if (ctx.periphMemo.has(curr.name)) {
      const entry = ctx.periphMemo.get(curr.name)!.get(rKey);
      return ok(
        entry !== undefined
          ? { kind: "memo", entry, ownerName: curr.name }
          : { kind: "missing" },
      );
    }
    if (chargeHops) {
      const hopLim = chargeSvdChars(ctx.budget, curr.name.length + 4);
      if (hopLim !== null) return err(hopLim);
    }
    const scopeRes = yield* getOrCreateScopeSteps(ctx, curr);
    if (!scopeRes.ok) return scopeRes;
    const rawTarget = scopeRes.value.localRawByKey.get(rKey);
    if (rawTarget !== undefined) {
      return ok({
        kind: "raw",
        scope: scopeRes.value,
        raw: rawTarget,
        ownerName: curr.name,
      });
    }
    curr =
      curr.derivedFrom === null
        ? undefined
        : ctx.rawByName.get(curr.derivedFrom);
  }
  return ok({ kind: "missing" });
}

function* finishRegTaskSteps(
  ctx: ResolveContext,
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
  visitKey: string,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  ctx.regVisiting.delete(visitKey);
  const { pName, rKey } = resolveDerivedRegTarget(ctx, scope, raw);
  const samePeriph = pName === scope.periphName;
  const targetRes = yield* findDeclaringRegisterTargetSteps(
    ctx,
    pName,
    rKey,
    false,
  );
  if (!targetRes.ok) return targetRes.error;
  const target = targetRes.value;
  const rawBase =
    target.kind === "memo"
      ? target.entry
      : target.kind === "raw"
        ? (target.scope.localResolved.get(target.raw.regKey) ?? null)
        : null;
  if (rawBase === null || target.kind === "missing") {
    ctx.unresolved.add(
      `${scope.periphName}.${raw.svdPath}->${raw.derivedFrom!}`,
    );
    scope.localResolved.set(raw.regKey, null);
    return null;
  }
  let effectiveBase = rawBase;
  if (target.ownerName !== pName) {
    const defRes = yield* resolvePeriphDefaultsSteps(ctx, pName);
    if (!defRes.ok) return defRes.error;
    const reboundRes = yield* rebindInheritedRegisterSteps(
      ctx.budget,
      ctx.rebindMemo,
      rawBase,
      {
        bitWidth: rawBase.explicitBitWidth ?? defRes.value.bitWidth,
        regAccess: rawBase.explicitAccess ?? defRes.value.access,
      },
    );
    if (!reboundRes.ok) return reboundRes.error;
    effectiveBase = reboundRes.value;
  }
  return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, {
    resolved: effectiveBase,
    samePeriph,
  });
}

function* pushDerivedRegDependencySteps(
  ctx: ResolveContext,
  stack: ResolveTask[],
  scope: PeriphScopeState,
  raw: RawRegisterEntry,
): Generator<"step", Result<boolean, ParseFailureError<"limit">>, void> {
  const { pName, rKey } = resolveDerivedRegTarget(ctx, scope, raw);
  const targetRes = yield* findDeclaringRegisterTargetSteps(
    ctx,
    pName,
    rKey,
    true,
  );
  if (!targetRes.ok) return targetRes;
  const target = targetRes.value;
  if (target.kind === "missing") return ok(false);
  stack.push({ kind: "reg", scope, raw, stage: "finish" });
  if (
    target.kind === "raw" &&
    !target.scope.localResolved.has(target.raw.regKey)
  ) {
    stack.push({
      kind: "reg",
      scope: target.scope,
      raw: target.raw,
      stage: "enter",
    });
  }
  return ok(true);
}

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
    return yield* finalizeResolvedRegisterSteps(ctx, scope, raw, {
      resolved: null,
      samePeriph: true,
    });
  }
  const lim = chargeSvdChars(ctx.budget, raw.derivedFrom.length + 12);
  if (lim !== null) return lim;
  const pushedRes = yield* pushDerivedRegDependencySteps(
    ctx,
    stack,
    scope,
    raw,
  );
  if (!pushedRes.ok) return pushedRes.error;
  if (!pushedRes.value) {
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
  const parentMap =
    p.derivedFrom === null ? undefined : ctx.periphMemo.get(p.derivedFrom);
  if (
    ctx.strictDerivedFrom &&
    parentMap !== undefined &&
    p.ownRegisters.length === 0
  ) {
    ctx.periphMemo.set(p.name, parentMap);
    return null;
  }
  const mergedByName = new Map<string, ResolvedRegisterEntry>();
  if (parentMap !== undefined && parentMap.size > 0) {
    const pDefRes = yield* resolvePeriphDefaultsSteps(ctx, p.name);
    if (!pDefRes.ok) return pDefRes.error;
    const overriddenOffsets =
      ctx.strictDerivedFrom && p.ownRegisters.length > 0
        ? new Set(p.ownRegisters.map((r) => r.relOffset))
        : undefined;
    const inhLim = yield* copyInheritedParentMapSteps(parentMap, mergedByName, {
      periphName: p.name,
      bitWidth: pDefRes.value.bitWidth,
      access: pDefRes.value.access,
      budget: ctx.budget,
      rebindMemo: ctx.rebindMemo,
      ...(overriddenOffsets === undefined ? {} : { overriddenOffsets }),
    });
    if (inhLim !== null) return inhLim;
  }
  const scopeRes = yield* getOrCreateScopeSteps(ctx, p);
  if (!scopeRes.ok) return scopeRes.error;
  const scope = scopeRes.value;
  for (const r of p.ownRegisters) {
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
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
): Generator<
  "step",
  ParseFailureError<"limit"> | ParseFailureError<"malformed"> | null,
  void
> {
  const { p } = task;
  if (task.stage === "build") return yield* stepPeriphBuildSteps(ctx, p);
  if (ctx.periphMemo.has(p.name)) return null;

  if (!ctx.budget.skipPerHopOverhead) {
    const hopLim = chargeSvdChars(ctx.budget, p.name.length + 16);
    if (hopLim !== null) return hopLim;
  }
  if (ctx.periphVisiting.has(p.name)) {
    if (ctx.strictDerivedFrom) {
      return malformedInput(
        "cmsis-svd",
        `CMSIS-SVD derivedFrom inheritance cycle detected at <peripheral> ${p.name}.`,
      );
    }
    ctx.unresolved.add(p.name);
    ctx.periphMemo.set(p.name, new Map());
    return null;
  }
  if (p.derivedFrom !== null && !ctx.rawByName.has(p.derivedFrom)) {
    if (ctx.strictDerivedFrom) {
      return malformedInput(
        "cmsis-svd",
        `CMSIS-SVD <peripheral> ${p.name} references missing derivedFrom peripheral ${p.derivedFrom}.`,
      );
    }
    ctx.unresolved.add(`${p.name}->${p.derivedFrom}`);
    ctx.periphMemo.set(p.name, new Map());
    return null;
  }

  if (!ctx.budget.skipPerHopOverhead) {
    const taskLim = chargeBulkChars(
      ctx.budget,
      p.ownRegisters.length,
      p.name.length + 12,
    );
    if (taskLim !== null) return taskLim;
  }
  const scopeRes = yield* getOrCreateScopeSteps(ctx, p);
  if (!scopeRes.ok) return scopeRes.error;
  const scope = scopeRes.value;
  ctx.periphVisiting.add(p.name);
  stack.push({ kind: "periph", p, stage: "build" });
  for (let i = p.ownRegisters.length - 1; i >= 0; i -= 1) {
    if ((++ctx.steps & 0x3ff) === 0) yield "step";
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
    ParseFailureError<"limit"> | ParseFailureError<"malformed">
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

export interface ResolvedSvdPeripheralLayouts {
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly unresolved: Set<string>;
}

/** Resolve peripheral/register `derivedFrom` layouts across a parsed SVD peripheral list. */
export function* resolveSvdPeripheralLayoutsSteps(
  rawList: readonly RawPeriph[],
  rawByName: ReadonlyMap<string, RawPeriph>,
  defaults: {
    readonly deviceAccess: SvdAccessMode;
    readonly deviceBitWidth: number;
    readonly budget: SvdCharBudget;
    readonly initialUnresolved?: ReadonlySet<string>;
    readonly strictDerivedFrom?: boolean;
  },
): Generator<
  "step",
  Result<
    ResolvedSvdPeripheralLayouts,
    ParseFailureError<"limit"> | ParseFailureError<"malformed">
  >,
  void
> {
  const ctx: ResolveContext = {
    rawByName,
    rawKeyMapCache: new WeakMap(),
    rebindMemo: new WeakMap(),
    periphDefaults: new Map(),
    periphMemo: new Map(),
    scopeByPeriph: new Map(),
    periphVisiting: new Set(),
    regVisiting: new Set(),
    unresolved: new Set(defaults.initialUnresolved),
    deviceAccess: defaults.deviceAccess,
    deviceBitWidth: defaults.deviceBitWidth,
    budget: defaults.budget,
    strictDerivedFrom: defaults.strictDerivedFrom === true,
    steps: 0,
  };
  for (const p of rawList) {
    const merged = yield* resolvePeripheralMapSteps(ctx, p);
    if (!merged.ok) return merged;
  }
  return ok({
    periphMemo: ctx.periphMemo,
    unresolved: ctx.unresolved,
  });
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
  Result<
    ParsedSvdBitfieldCatalog,
    ParseFailureError<"limit"> | ParseFailureError<"malformed">
  >,
  void
> {
  const layoutRes = yield* resolveSvdPeripheralLayoutsSteps(
    rawList,
    rawByName,
    defaults,
  );
  if (!layoutRes.ok) return layoutRes;
  const { periphMemo, unresolved } = layoutRes.value;
  const fieldLim = yield* resolveCatalogDerivedFieldsSteps(
    rawList,
    periphMemo,
    unresolved,
    defaults.budget,
  );
  if (fieldLim !== null) return err(fieldLim);
  const enumLim = yield* resolveCatalogFieldEnumsSteps(
    rawList,
    periphMemo,
    unresolved,
    defaults.budget,
  );
  if (enumLim !== null) return err(enumLim);
  return yield* assembleCatalogAddressMapSteps(
    rawList,
    periphMemo,
    unresolved,
    defaults.budget,
  );
}

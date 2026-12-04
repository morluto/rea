import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type { SvdAccessMode } from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import type { SvdFieldItem } from "./firmwareSvdFieldResolve.js";
import { regLookupKey } from "./firmwareSvdFieldXml.js";
import { chargeBulkChars, type SvdDimSpec } from "./firmwareSvdValueParsers.js";

export interface SvdRegisterTemplate {
  readonly dim: SvdDimSpec;
  readonly relOff: bigint;
  readonly ownBitWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly derivedAttr: string;
  readonly hasOwnFields: boolean;
  readonly ownFields: RawRegisterEntry["ownFields"];
  readonly ownFieldItems?: readonly SvdFieldItem[];
}

export interface SvdClusterTemplate {
  readonly rawName: string;
  readonly dim: SvdDimSpec;
  readonly cOff: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly scope: SvdScopeTemplate;
}

export interface SvdScopeTemplate {
  readonly registers: readonly SvdRegisterTemplate[];
  readonly clusters: readonly SvdClusterTemplate[];
}

export interface RawPeripheralTemplate {
  readonly pNameRaw: string;
  readonly pDim: SvdDimSpec;
  readonly baseVal: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly rootScope: SvdScopeTemplate | null;
}

interface ClusterNode {
  readonly pName: string;
  readonly enclosingPath: readonly string[];
  readonly svdPath: string;
  readonly key: string;
  readonly tpl: SvdClusterTemplate;
}

interface ClusterIndex {
  readonly byPeriph: Map<string, Map<string, ClusterNode>>;
  readonly periphDerivedFrom: Map<string, string | null>;
}

const findClusterInPeriph = (
  index: ClusterIndex,
  startPeriph: string,
  pathKey: string,
): ClusterNode | null => {
  const seen = new Set<string>();
  let cur: string | null | undefined = startPeriph;
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const hit = index.byPeriph.get(cur)?.get(pathKey);
    if (hit !== undefined) return hit;
    cur = index.periphDerivedFrom.get(cur);
  }
  return null;
};

const lookupDerivedClusterTarget = (
  index: ClusterIndex,
  origin: ClusterNode,
  ref: string,
): ClusterNode | null => {
  const parts = ref.split(".");
  const candidates: Array<readonly [string, readonly string[]]> = [];
  if (origin.enclosingPath.length > 0) {
    candidates.push([origin.pName, [...origin.enclosingPath, ...parts]]);
  }
  candidates.push([origin.pName, parts]);
  if (parts.length > 1) candidates.push([parts[0]!, parts.slice(1)]);
  for (const [pName, segs] of candidates) {
    const hit = findClusterInPeriph(index, pName, compositeKey(segs));
    if (hit !== null && hit.tpl !== origin.tpl) return hit;
  }
  return null;
};

function* indexClusterInstancesSteps(
  cl: SvdClusterTemplate,
  node: ClusterNode,
  pMap: Map<string, ClusterNode>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  for (let i = 0; i < cl.dim.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const lim = chargeSvdChars(budget, cl.rawName.length + 8);
    if (lim !== null) return lim;
    pMap.set(compositeKey([...node.enclosingPath, cl.dim.nameAt(i)]), node);
  }
  if (cl.dim.count > 1) {
    pMap.set(compositeKey([...node.enclosingPath, cl.rawName]), node);
  }
  return null;
}

const makeClusterNode = (
  pName: string,
  enclosingPath: readonly string[],
  tpl: SvdClusterTemplate,
): ClusterNode => {
  const firstPath = [...enclosingPath, tpl.dim.nameAt(0)];
  return {
    pName,
    enclosingPath,
    svdPath: firstPath.join("."),
    key: compositeKey([pName, ...firstPath]),
    tpl,
  };
};

function* indexPeripheralClustersSteps(
  pt: RawPeripheralTemplate,
  pMap: Map<string, ClusterNode>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (pt.rootScope === null) return null;
  const primaryName = pt.pDim.nameAt(0);
  const stack: Array<{
    readonly scope: SvdScopeTemplate;
    readonly path: readonly string[];
  }> = [{ scope: pt.rootScope, path: [] }];
  let steps = 0;
  while (stack.length > 0) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const cl of frame.scope.clusters) {
      const node = makeClusterNode(primaryName, frame.path, cl);
      const lim = yield* indexClusterInstancesSteps(cl, node, pMap, budget);
      if (lim !== null) return lim;
      stack.push({ scope: cl.scope, path: [...frame.path, cl.dim.nameAt(0)] });
    }
  }
  return null;
}

function* buildClusterIndexSteps(
  periphTpls: readonly RawPeripheralTemplate[],
  budget: SvdCharBudget,
): Generator<"step", Result<ClusterIndex, ParseFailureError<"limit">>, void> {
  const byPeriph = new Map<string, Map<string, ClusterNode>>();
  const periphDerivedFrom = new Map<string, string | null>();
  for (const pt of periphTpls) {
    const pMap = new Map<string, ClusterNode>();
    for (let i = 0; i < pt.pDim.count; i += 1) {
      const inst = pt.pDim.nameAt(i);
      byPeriph.set(inst, pMap);
      periphDerivedFrom.set(inst, pt.derivedFrom);
    }
    const lim = yield* indexPeripheralClustersSteps(pt, pMap, budget);
    if (lim !== null) return err(lim);
  }
  return ok({ byPeriph, periphDerivedFrom });
}

const mergeClusterScopes = (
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

type ClusterResolveTask =
  | {
      readonly kind: "scope";
      readonly pName: string;
      readonly path: readonly string[];
      readonly scope: SvdScopeTemplate;
      readonly stage: "enter" | "finish";
    }
  | {
      readonly kind: "cluster";
      readonly node: ClusterNode;
      readonly target: ClusterNode | null;
      readonly stage: "enter" | "finish";
    };

interface ClusterWorkState {
  readonly index: ClusterIndex;
  readonly scopeMemo: Map<string, SvdScopeTemplate>;
  readonly clusterMemo: Map<string, SvdClusterTemplate>;
  readonly visiting: Set<string>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
}

const stepClusterTask = (
  ws: ClusterWorkState,
  stack: ClusterResolveTask[],
  task: Extract<ClusterResolveTask, { readonly kind: "cluster" }>,
): ParseFailureError<"limit"> | null => {
  const { node } = task;
  const childPath = [...node.enclosingPath, node.tpl.dim.nameAt(0)];
  const scopeKey = compositeKey([node.pName, "__scope__", ...childPath]);
  if (task.stage === "finish") {
    ws.visiting.delete(node.key);
    const ownScope = ws.scopeMemo.get(scopeKey) ?? node.tpl.scope;
    const baseTpl =
      task.target === null ? undefined : ws.clusterMemo.get(task.target.key);
    if (baseTpl === undefined) {
      ws.clusterMemo.set(node.key, { ...node.tpl, scope: ownScope });
      return null;
    }
    const merged = mergeClusterScopes(baseTpl.scope, ownScope, ws.budget);
    if (!merged.ok) return merged.error;
    ws.clusterMemo.set(node.key, {
      ...node.tpl,
      ownAccess: node.tpl.ownAccess ?? baseTpl.ownAccess,
      ownBitWidth: node.tpl.ownBitWidth ?? baseTpl.ownBitWidth,
      scope: merged.value,
    });
    return null;
  }
  if (ws.clusterMemo.has(node.key)) return null;
  const ref = node.tpl.derivedFrom;
  if (ws.visiting.has(node.key)) {
    ws.unresolved.add(`${node.pName}.${node.svdPath}->${ref ?? node.svdPath}`);
    ws.clusterMemo.set(node.key, node.tpl);
    return null;
  }
  let target: ClusterNode | null = null;
  if (ref !== null) {
    const hopLim = chargeSvdChars(ws.budget, ref.length + 12);
    if (hopLim !== null) return hopLim;
    const found = lookupDerivedClusterTarget(ws.index, node, ref);
    if (found === null || ws.visiting.has(found.key)) {
      ws.unresolved.add(`${node.pName}.${node.svdPath}->${ref}`);
    } else {
      target = found;
    }
  }
  ws.visiting.add(node.key);
  stack.push(
    { kind: "cluster", node, target, stage: "finish" },
    {
      kind: "scope",
      pName: node.pName,
      path: childPath,
      scope: node.tpl.scope,
      stage: "enter",
    },
  );
  if (target !== null && !ws.clusterMemo.has(target.key)) {
    stack.push({ kind: "cluster", node: target, target: null, stage: "enter" });
  }
  return null;
};

type ResolvedRootMap = ReadonlyMap<SvdScopeTemplate, SvdScopeTemplate>;

function* resolvePeripheralRootScopesSteps(
  periphTpls: readonly RawPeripheralTemplate[],
  index: ClusterIndex,
  unresolved: Set<string>,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ResolvedRootMap, ParseFailureError<"limit">>,
  void
> {
  const ws: ClusterWorkState = {
    index,
    scopeMemo: new Map(),
    clusterMemo: new Map(),
    visiting: new Set(),
    unresolved,
    budget,
  };
  const resolvedRootByRaw = new Map<SvdScopeTemplate, SvdScopeTemplate>();
  const stack: ClusterResolveTask[] = [];
  let steps = 0;

  for (const pt of periphTpls) {
    if (pt.rootScope === null) continue;
    const pName = pt.pDim.nameAt(0);
    stack.push({
      kind: "scope",
      pName,
      path: [],
      scope: pt.rootScope,
      stage: "enter",
    });
    while (stack.length > 0) {
      if ((++steps & 0x3ff) === 0) yield "step";
      const task = stack.pop()!;
      if (task.kind === "cluster") {
        const lim = stepClusterTask(ws, stack, task);
        if (lim !== null) return err(lim);
        continue;
      }
      const sKey = compositeKey([task.pName, "__scope__", ...task.path]);
      if (task.stage === "finish") {
        const clusters = task.scope.clusters.map(
          (cl) =>
            ws.clusterMemo.get(
              makeClusterNode(task.pName, task.path, cl).key,
            ) ?? cl,
        );
        ws.scopeMemo.set(sKey, { registers: task.scope.registers, clusters });
        continue;
      }
      if (ws.scopeMemo.has(sKey)) continue;
      stack.push({ ...task, stage: "finish" });
      for (let i = task.scope.clusters.length - 1; i >= 0; i -= 1) {
        const node = makeClusterNode(
          task.pName,
          task.path,
          task.scope.clusters[i]!,
        );
        stack.push({ kind: "cluster", node, target: null, stage: "enter" });
      }
    }
    resolvedRootByRaw.set(
      pt.rootScope,
      ws.scopeMemo.get(compositeKey([pName, "__scope__"])) ?? pt.rootScope,
    );
  }
  return ok(resolvedRootByRaw);
}

interface ScopeFrame {
  readonly scope: SvdScopeTemplate;
  readonly clusterPath: readonly string[];
  readonly baseOffset: bigint;
  readonly clusterAccess: SvdAccessMode;
  readonly clusterBitWidth: number | null;
}

const instantiateRegisterTemplate = (
  reg: SvdRegisterTemplate,
  frame: ScopeFrame,
  out: RawRegisterEntry[],
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const rawDerived = reg.derivedAttr.length === 0 ? null : reg.derivedAttr;
  for (let i = 0; i < reg.dim.count; i += 1) {
    const pathSegments = [...frame.clusterPath, reg.dim.nameAt(i)];
    const displayName = pathSegments.join("_");
    const svdPath = pathSegments.join(".");
    const lim = chargeSvdChars(budget, displayName.length + 12);
    if (lim !== null) return lim;
    out.push({
      regKey: regLookupKey(pathSegments),
      displayName,
      svdPath,
      clusterPath: frame.clusterPath,
      relOffset: frame.baseOffset + reg.relOff + BigInt(i) * reg.dim.increment,
      ownBitWidth: reg.ownBitWidth,
      clusterBitWidth: frame.clusterBitWidth,
      ownAccess: reg.ownAccess,
      clusterAccess: frame.clusterAccess,
      derivedFrom: rawDerived,
      hasOwnFields: reg.hasOwnFields,
      ownFields: reg.ownFields,
      ...(reg.ownFieldItems === undefined
        ? {}
        : { ownFieldItems: reg.ownFieldItems }),
    });
  }
  return null;
};

const pushClusterInstances = (
  cl: SvdClusterTemplate,
  frame: ScopeFrame,
  stack: ScopeFrame[],
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const prefixChars = frame.clusterPath.reduce((s, p) => s + p.length + 1, 0);
  if (cl.scope.registers.length === 0 && cl.scope.clusters.length === 0) {
    return chargeBulkChars(
      budget,
      cl.dim.count,
      prefixChars + cl.rawName.length + 17,
    );
  }
  const cAcc = cl.ownAccess ?? frame.clusterAccess;
  const cWidth = cl.ownBitWidth ?? frame.clusterBitWidth;
  for (let i = cl.dim.count - 1; i >= 0; i -= 1) {
    const instName = cl.dim.nameAt(i);
    const visitLim = chargeSvdChars(budget, prefixChars + instName.length + 17);
    if (visitLim !== null) return visitLim;
    stack.push({
      scope: cl.scope,
      clusterPath: [...frame.clusterPath, instName],
      baseOffset: frame.baseOffset + cl.cOff + BigInt(i) * cl.dim.increment,
      clusterAccess: cAcc,
      clusterBitWidth: cWidth,
    });
  }
  return null;
};

function* expandScopeTemplateSteps(
  rootScope: SvdScopeTemplate,
  budget: SvdCharBudget,
  out: RawRegisterEntry[],
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const stack: ScopeFrame[] = [
    {
      scope: rootScope,
      clusterPath: [],
      baseOffset: 0n,
      clusterAccess: null,
      clusterBitWidth: null,
    },
  ];
  let steps = 0;
  while (stack.length > 0) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const reg of frame.scope.registers) {
      steps += reg.dim.count;
      if (steps >= 0x400) {
        steps &= 0x3ff;
        yield "step";
      }
      const lim = instantiateRegisterTemplate(reg, frame, out, budget);
      if (lim !== null) return lim;
    }
    for (let c = frame.scope.clusters.length - 1; c >= 0; c -= 1) {
      const cl = frame.scope.clusters[c]!;
      steps += cl.dim.count;
      if (steps >= 0x400) {
        steps &= 0x3ff;
        yield "step";
      }
      const clLim = pushClusterInstances(cl, frame, stack, budget);
      if (clLim !== null) return clLim;
    }
  }
  return null;
}

export function* instantiatePeripheralTemplatesSteps(
  periphTpls: readonly RawPeripheralTemplate[],
  budget: SvdCharBudget,
  out: {
    readonly rawByName: Map<string, RawPeriph>;
    readonly rawList: RawPeriph[];
    readonly unresolved: Set<string>;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  let resolvedRoots: ReadonlyMap<SvdScopeTemplate, SvdScopeTemplate> | null =
    null;
  if (budget.hasDerivedCluster) {
    const idxRes = yield* buildClusterIndexSteps(periphTpls, budget);
    if (!idxRes.ok) return idxRes.error;
    const res = yield* resolvePeripheralRootScopesSteps(
      periphTpls,
      idxRes.value,
      out.unresolved,
      budget,
    );
    if (!res.ok) return res.error;
    resolvedRoots = res.value;
  }

  for (const pt of periphTpls) {
    const ownRegs: RawRegisterEntry[] = [];
    if (pt.rootScope !== null) {
      const scope = resolvedRoots?.get(pt.rootScope) ?? pt.rootScope;
      const expandErr = yield* expandScopeTemplateSteps(scope, budget, ownRegs);
      if (expandErr !== null) return expandErr;
    }
    for (let i = 0; i < pt.pDim.count; i += 1) {
      if (i > 0 && (i & 0x3ff) === 0) yield "step";
      const instName = pt.pDim.nameAt(i);
      const pLim = chargeSvdChars(budget, instName.length + 16);
      if (pLim !== null) return pLim;
      const entry: RawPeriph = {
        name: instName,
        base: pt.baseVal + BigInt(i) * pt.pDim.increment,
        ownAccess: pt.ownAccess,
        ownBitWidth: pt.ownBitWidth,
        derivedFrom: pt.derivedFrom,
        ownRegisters: ownRegs,
      };
      out.rawByName.set(instName, entry);
      out.rawList.push(entry);
    }
  }
  return null;
}

import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import {
  buildClusterOwnerLinks,
  findRootClusterInPeriphSteps,
  mergeClusterScopes,
} from "./firmwareSvdAddressMap.js";
import type {
  RawPeripheralTemplate,
  SvdClusterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { expandScopeTemplateSteps } from "./firmwareSvdValueParsers.js";

interface ClusterNode {
  readonly pName: string;
  readonly enclosingPath: readonly string[];
  readonly svdPath: string;
  readonly key: string;
  readonly tpl: SvdClusterTemplate;
  readonly children: Map<string, ClusterNode>;
}

interface ClusterIndex {
  readonly byPeriph: Map<string, Map<string, ClusterNode>>;
  readonly firstOwner: Map<string, string | null>;
  readonly nextOwner: Map<string, string | null>;
  readonly rootCache: Map<string, ClusterNode | null>;
  readonly baseTargetCache: Map<string, ClusterNode | null>;
}

interface TargetLookupState {
  readonly index: ClusterIndex;
  readonly budget: SvdCharBudget;
  readonly active: Set<string>;
  hitCycle: boolean;
}

type ClusterLookupRes = Result<ClusterNode | null, ParseFailureError<"limit">>;

function* resolveClusterBaseNodeSteps(
  st: TargetLookupState,
  node: ClusterNode,
): Generator<"step", ClusterLookupRes, void> {
  const ref = node.tpl.derivedFrom;
  if (ref === null) return ok(null);
  if (st.active.has(node.key)) {
    st.hitCycle = true;
    return ok(null);
  }
  if (st.index.baseTargetCache.has(node.key)) {
    return ok(st.index.baseTargetCache.get(node.key) ?? null);
  }
  const lim = chargeSvdChars(st.budget, ref.length + 8);
  if (lim !== null) return err(lim);
  st.active.add(node.key);
  const sub: TargetLookupState = {
    index: st.index,
    budget: st.budget,
    active: st.active,
    hitCycle: false,
  };
  const res: ClusterLookupRes = yield* lookupDerivedClusterTargetInnerSteps(
    sub,
    node,
    ref,
  );
  st.active.delete(node.key);
  if (sub.hitCycle) st.hitCycle = true;
  if (!res.ok) return res;
  if (!sub.hitCycle) st.index.baseTargetCache.set(node.key, res.value);
  return res;
}

function* resolveChildSegmentSteps(
  st: TargetLookupState,
  parent: ClusterNode,
  seg: string,
): Generator<"step", ClusterLookupRes, void> {
  const own = parent.children.get(seg);
  if (own !== undefined) return ok(own);
  const seen = new Set<string>([parent.key]);
  let anc: ClusterNode | null = parent;
  let hops = 0;
  while (anc !== null && anc.tpl.derivedFrom !== null) {
    if ((++hops & 0x1ff) === 0) yield "step";
    const baseRes: ClusterLookupRes = yield* resolveClusterBaseNodeSteps(
      st,
      anc,
    );
    if (!baseRes.ok) return baseRes;
    const base: ClusterNode | null = baseRes.value;
    if (base === null || seen.has(base.key)) return ok(null);
    seen.add(base.key);
    const inherited = base.children.get(seg);
    if (inherited !== undefined) return ok(inherited);
    anc = base;
  }
  return ok(null);
}

function* findClusterPathInPeriphSteps(
  st: TargetLookupState,
  startPeriph: string,
  segs: readonly string[],
): Generator<"step", ClusterLookupRes, void> {
  if (segs.length === 0) return ok(null);
  const rootRes = yield* findRootClusterInPeriphSteps(
    st.index,
    startPeriph,
    segs[0]!,
    st.budget,
  );
  if (!rootRes.ok || rootRes.value === null) return rootRes;
  let cur: ClusterNode | null = rootRes.value;
  for (let i = 1; i < segs.length && cur !== null; i += 1) {
    const childRes: ClusterLookupRes = yield* resolveChildSegmentSteps(
      st,
      cur,
      segs[i]!,
    );
    if (!childRes.ok) return childRes;
    cur = childRes.value;
  }
  return ok(cur);
}

function* lookupDerivedClusterTargetInnerSteps(
  st: TargetLookupState,
  origin: ClusterNode,
  ref: string,
): Generator<
  "step",
  Result<ClusterNode | null, ParseFailureError<"limit">>,
  void
> {
  const parts = ref.split(".");
  const candidates: Array<readonly [string, readonly string[]]> = [];
  if (origin.enclosingPath.length > 0) {
    candidates.push([origin.pName, [...origin.enclosingPath, ...parts]]);
  }
  candidates.push([origin.pName, parts]);
  if (parts.length > 1) candidates.push([parts[0]!, parts.slice(1)]);
  for (const [pName, segs] of candidates) {
    const res: ClusterLookupRes = yield* findClusterPathInPeriphSteps(
      st,
      pName,
      segs,
    );
    if (!res.ok) return res;
    if (res.value !== null && res.value.tpl !== origin.tpl) return res;
  }
  return ok(null);
}

function* lookupDerivedClusterTargetSteps(
  index: ClusterIndex,
  origin: ClusterNode,
  ref: string,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ClusterNode | null, ParseFailureError<"limit">>,
  void
> {
  if (index.baseTargetCache.has(origin.key)) {
    return ok(index.baseTargetCache.get(origin.key) ?? null);
  }
  const st: TargetLookupState = {
    index,
    budget,
    active: new Set([origin.key]),
    hitCycle: false,
  };
  const res = yield* lookupDerivedClusterTargetInnerSteps(st, origin, ref);
  if (res.ok && !st.hitCycle) {
    index.baseTargetCache.set(origin.key, res.value);
  }
  return res;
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
    children: new Map(),
  };
};

function* indexClusterInstancesSteps(
  cl: SvdClusterTemplate,
  node: ClusterNode,
  targetMap: Map<string, ClusterNode>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  for (let i = 0; i < cl.dim.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const lim = chargeSvdChars(budget, cl.rawName.length + 8);
    if (lim !== null) return lim;
    targetMap.set(cl.dim.nameAt(i), node);
  }
  if (cl.dim.count > 1) targetMap.set(cl.rawName, node);
  return null;
}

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
    readonly targetMap: Map<string, ClusterNode>;
  }> = [{ scope: pt.rootScope, path: [], targetMap: pMap }];
  let steps = 0;
  while (stack.length > 0) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const cl of frame.scope.clusters) {
      const node = makeClusterNode(primaryName, frame.path, cl);
      const lim = yield* indexClusterInstancesSteps(
        cl,
        node,
        frame.targetMap,
        budget,
      );
      if (lim !== null) return lim;
      stack.push({
        scope: cl.scope,
        path: [...frame.path, cl.dim.nameAt(0)],
        targetMap: node.children,
      });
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
  for (let p = 0; p < periphTpls.length; p += 1) {
    if ((p & 0x3ff) === 0 && p > 0) yield "step";
    const pt = periphTpls[p]!;
    const pMap = new Map<string, ClusterNode>();
    for (let i = 0; i < pt.pDim.count; i += 1) {
      if ((i & 0x3ff) === 0 && i > 0) yield "step";
      const inst = pt.pDim.nameAt(i);
      byPeriph.set(inst, pMap);
      periphDerivedFrom.set(inst, pt.derivedFrom);
    }
    const lim = yield* indexPeripheralClustersSteps(pt, pMap, budget);
    if (lim !== null) return err(lim);
  }
  const { firstOwner, nextOwner } = buildClusterOwnerLinks(
    byPeriph,
    periphDerivedFrom,
  );
  return ok({
    byPeriph,
    firstOwner,
    nextOwner,
    rootCache: new Map(),
    baseTargetCache: new Map(),
  });
}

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

function* stepClusterTaskSteps(
  ws: ClusterWorkState,
  stack: ClusterResolveTask[],
  task: Extract<ClusterResolveTask, { readonly kind: "cluster" }>,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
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
    const foundRes = yield* lookupDerivedClusterTargetSteps(
      ws.index,
      node,
      ref,
      ws.budget,
    );
    if (!foundRes.ok) return foundRes.error;
    if (foundRes.value === null || ws.visiting.has(foundRes.value.key)) {
      ws.unresolved.add(`${node.pName}.${node.svdPath}->${ref}`);
    } else {
      target = foundRes.value;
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
}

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
        const lim = yield* stepClusterTaskSteps(ws, stack, task);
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

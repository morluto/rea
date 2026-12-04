import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  RawPeripheralTemplate,
  SvdClusterTemplate,
  SvdRegisterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  chargeBulkChars,
  expandScopeTemplateSteps,
} from "./firmwareSvdValueParsers.js";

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
  readonly lookupCache: Map<string, ClusterNode | null>;
}

const matchClusterSegments = (
  rootMap: ReadonlyMap<string, ClusterNode> | undefined,
  segs: readonly string[],
): ClusterNode | undefined => {
  if (rootMap === undefined || segs.length === 0) return undefined;
  let cur = rootMap.get(segs[0]!);
  for (let i = 1; i < segs.length && cur !== undefined; i += 1) {
    cur = cur.children.get(segs[i]!);
  }
  return cur;
};

const buildClusterOwnerLinks = (
  byPeriph: ReadonlyMap<string, ReadonlyMap<string, ClusterNode>>,
  periphDerivedFrom: ReadonlyMap<string, string | null>,
): {
  readonly firstOwner: Map<string, string | null>;
  readonly nextOwner: Map<string, string | null>;
} => {
  const firstOwner = new Map<string, string | null>();
  for (const start of byPeriph.keys()) {
    if (firstOwner.has(start)) continue;
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: string | null | undefined = start;
    let owner: string | null = null;
    while (cur != null && !seen.has(cur)) {
      if (firstOwner.has(cur)) {
        owner = firstOwner.get(cur) ?? null;
        break;
      }
      seen.add(cur);
      chain.push(cur);
      if ((byPeriph.get(cur)?.size ?? 0) > 0) {
        owner = cur;
        break;
      }
      cur = periphDerivedFrom.get(cur);
    }
    for (const p of chain) firstOwner.set(p, owner);
  }
  const nextOwner = new Map<string, string | null>();
  for (const [p, map] of byPeriph) {
    if (map.size === 0) continue;
    const parent = periphDerivedFrom.get(p);
    nextOwner.set(p, parent == null ? null : (firstOwner.get(parent) ?? null));
  }
  return { firstOwner, nextOwner };
};

function* findClusterInPeriphSteps(
  index: ClusterIndex,
  startPeriph: string,
  segs: readonly string[],
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ClusterNode | null, ParseFailureError<"limit">>,
  void
> {
  const pathKey = compositeKey(segs);
  let cur: string | null | undefined = index.firstOwner.get(startPeriph);
  if (cur == null) return ok(null);
  const startCacheKey = compositeKey([cur, pathKey]);
  if (index.lookupCache.has(startCacheKey)) {
    return ok(index.lookupCache.get(startCacheKey) ?? null);
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  let found: ClusterNode | null = null;
  let hops = 0;
  while (cur != null && !seen.has(cur)) {
    if ((++hops & 0x1ff) === 0) yield "step";
    const curKey = compositeKey([cur, pathKey]);
    if (index.lookupCache.has(curKey)) {
      found = index.lookupCache.get(curKey) ?? null;
      break;
    }
    const lim = chargeSvdChars(budget, cur.length + pathKey.length + 4);
    if (lim !== null) return err(lim);
    seen.add(cur);
    chain.push(curKey);
    const hit = matchClusterSegments(index.byPeriph.get(cur), segs);
    if (hit !== undefined) {
      found = hit;
      break;
    }
    cur = index.nextOwner.get(cur);
  }
  for (const k of chain) index.lookupCache.set(k, found);
  return ok(found);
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
  const parts = ref.split(".");
  const candidates: Array<readonly [string, readonly string[]]> = [];
  if (origin.enclosingPath.length > 0) {
    candidates.push([origin.pName, [...origin.enclosingPath, ...parts]]);
  }
  candidates.push([origin.pName, parts]);
  if (parts.length > 1) candidates.push([parts[0]!, parts.slice(1)]);
  for (const [pName, segs] of candidates) {
    const res = yield* findClusterInPeriphSteps(index, pName, segs, budget);
    if (!res.ok) return res;
    if (res.value !== null && res.value.tpl !== origin.tpl) return res;
  }
  return ok(null);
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
    lookupCache: new Map(),
  });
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

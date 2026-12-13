import { malformedInput, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { buildClusterOwnerLinks } from "./firmwareSvdAddressMap.js";
import type {
  RawPeripheralTemplate,
  SvdAccessMode,
  SvdClusterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  type ClusterIndex,
  type ClusterNode,
  formatClusterUnresolved,
  lookupDerivedClusterTargetSteps,
  makeClusterNode,
} from "./firmwareSvdClusterLookup.js";
import { mergeClusterScopesSteps } from "./firmwareSvdScopeMerge.js";
import { expandScopeTemplateSteps } from "./firmwareSvdValueParsers.js";

function* indexClusterInstancesSteps(
  cl: SvdClusterTemplate,
  node: ClusterNode,
  targetMap: Map<string, ClusterNode>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  for (let i = 0; i < cl.dim.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const instName = cl.dim.nameAt(i);
    const lim = chargeSvdChars(budget, instName.length + 8);
    if (lim !== null) return lim;
    targetMap.set(instName, node);
  }
  if (cl.dim.count > 1) {
    const rawLim = chargeSvdChars(budget, cl.rawName.length + 8);
    if (rawLim !== null) return rawLim;
    targetMap.set(cl.rawName, node);
  }
  return null;
}

function* indexPeripheralClustersSteps(
  pt: RawPeripheralTemplate,
  pMap: Map<string, ClusterNode>,
  state: {
    readonly rootNodesByScope: Map<SvdScopeTemplate, readonly ClusterNode[]>;
    readonly budget: SvdCharBudget;
    nextId: number;
  },
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  if (pt.rootScope === null) return null;
  const primaryName = pt.pDim.nameAt(0);
  const rootNodes: ClusterNode[] = [];
  state.rootNodesByScope.set(pt.rootScope, rootNodes);
  const stack: Array<{
    readonly scope: SvdScopeTemplate;
    readonly parentNode: ClusterNode | null;
    readonly targetMap: Map<string, ClusterNode>;
    readonly outList: ClusterNode[];
  }> = [
    {
      scope: pt.rootScope,
      parentNode: null,
      targetMap: pMap,
      outList: rootNodes,
    },
  ];
  let steps = 0;
  while (stack.length > 0) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const cl of frame.scope.clusters) {
      const nodeLim = chargeSvdChars(state.budget, cl.rawName.length + 16);
      if (nodeLim !== null) return nodeLim;
      const node = makeClusterNode(
        state.nextId++,
        primaryName,
        frame.parentNode,
        cl,
      );
      frame.outList.push(node);
      const lim = yield* indexClusterInstancesSteps(
        cl,
        node,
        frame.targetMap,
        state.budget,
      );
      if (lim !== null) return lim;
      stack.push({
        scope: cl.scope,
        parentNode: node,
        targetMap: node.children,
        outList: node.childNodes,
      });
    }
  }
  return null;
}

function* buildClusterIndexSteps(
  periphTpls: readonly RawPeripheralTemplate[],
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<
    ClusterIndex,
    ParseFailureError<"limit"> | ParseFailureError<"malformed">
  >,
  void
> {
  const byPeriph = new Map<string, Map<string, ClusterNode>>();
  const rootNodesByScope = new Map<SvdScopeTemplate, readonly ClusterNode[]>();
  const periphDerivedFrom = new Map<string, string | null>();
  const idxState = { rootNodesByScope, budget, nextId: 0 };
  for (let p = 0; p < periphTpls.length; p += 1) {
    if ((p & 0x3ff) === 0 && p > 0) yield "step";
    const pt = periphTpls[p]!;
    const pMap = new Map<string, ClusterNode>();
    for (let i = 0; i < pt.pDim.count; i += 1) {
      if ((i & 0x3ff) === 0 && i > 0) yield "step";
      const inst = pt.pDim.nameAt(i);
      if (byPeriph.has(inst)) {
        return err(
          malformedInput(
            "cmsis-svd",
            `Duplicate CMSIS-SVD <peripheral> name ${inst}.`,
          ),
        );
      }
      byPeriph.set(inst, pMap);
      periphDerivedFrom.set(inst, pt.derivedFrom);
    }
    const lim = yield* indexPeripheralClustersSteps(pt, pMap, idxState);
    if (lim !== null) return err(lim);
  }
  const { firstOwner, nextOwner } = buildClusterOwnerLinks(
    byPeriph,
    periphDerivedFrom,
  );
  return ok({
    byPeriph,
    rootNodesByScope,
    firstOwner,
    nextOwner,
    rootCache: new Map(),
    baseTargetCache: new Map(),
    childCache: new Map(),
  });
}

interface ClusterNodeTask {
  readonly node: ClusterNode;
  readonly target: ClusterNode | null;
  readonly stage: "enter" | "finish";
}

interface ClusterEffectiveDefaults {
  readonly access: SvdAccessMode;
  readonly bitWidth: number | null;
}

interface ClusterWorkState {
  readonly index: ClusterIndex;
  readonly clusterMemo: Map<number, SvdClusterTemplate>;
  readonly accessMemo: Map<number, SvdAccessMode>;
  readonly bitWidthMemo: Map<number, number | null>;
  readonly visiting: Set<number>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
}

interface PropertyTask {
  readonly node: ClusterNode;
  readonly baseNode: ClusterNode | null;
  readonly stage: "enter" | "finish";
  readonly baseTainted: boolean;
  readonly parentTainted: boolean;
}

function* resolveClusterPropertySteps<T>(
  ws: ClusterWorkState,
  startNode: ClusterNode,
  memo: Map<number, T | null>,
  readOwn: (node: ClusterNode) => T | null,
): Generator<"step", Result<T | null, ParseFailureError<"limit">>, void> {
  if (memo.has(startNode.id)) return ok(memo.get(startNode.id) ?? null);

  const stack: PropertyTask[] = [
    {
      node: startNode,
      baseNode: null,
      stage: "enter",
      baseTainted: false,
      parentTainted: false,
    },
  ];
  const visiting = new Set<number>();
  const localValues = new Map<number, T | null>();
  const localTainted = new Set<number>();
  const taintedNullIds: number[] = [];
  let steps = 0;

  while (stack.length > 0) {
    if ((++steps & 0x3ff) === 0) yield "step";
    const task = stack.pop()!;
    const { node } = task;
    if (task.stage === "finish") {
      visiting.delete(node.id);
      if (memo.has(node.id) || localValues.has(node.id)) continue;
      const baseVal =
        task.baseNode === null
          ? null
          : (memo.get(task.baseNode.id) ??
            localValues.get(task.baseNode.id) ??
            null);
      const parentVal =
        node.parent === null
          ? null
          : (memo.get(node.parent.id) ??
            localValues.get(node.parent.id) ??
            null);
      const val = baseVal ?? parentVal;
      const baseDepTainted =
        task.baseTainted ||
        (task.baseNode !== null && localTainted.has(task.baseNode.id));
      const parentDepTainted =
        task.parentTainted ||
        (node.parent !== null && localTainted.has(node.parent.id));
      const tainted =
        val === null
          ? baseDepTainted || parentDepTainted
          : baseVal === null && baseDepTainted;
      localValues.set(node.id, val);
      if (tainted) {
        localTainted.add(node.id);
        if (val === null) taintedNullIds.push(node.id);
      } else {
        memo.set(node.id, val);
      }
      continue;
    }

    if (memo.has(node.id) || localValues.has(node.id)) continue;
    if (visiting.has(node.id)) continue;

    const lim = chargeSvdChars(ws.budget, 4);
    if (lim !== null) return err(lim);

    const own = readOwn(node);
    if (own !== null) {
      memo.set(node.id, own);
      localValues.set(node.id, own);
      continue;
    }

    let baseNode: ClusterNode | null = null;
    let baseTainted = false;
    if (node.tpl.derivedFrom !== null) {
      const foundRes = yield* lookupDerivedClusterTargetSteps(
        ws.index,
        node,
        ws.budget,
      );
      if (!foundRes.ok) return foundRes;
      if (foundRes.value !== null) {
        if (visiting.has(foundRes.value.id)) {
          baseTainted = true;
        } else {
          baseNode = foundRes.value;
        }
      }
    }

    let parentTainted = false;
    let pushParent = false;
    if (node.parent !== null) {
      if (visiting.has(node.parent.id)) {
        parentTainted = true;
      } else if (
        !memo.has(node.parent.id) &&
        !localValues.has(node.parent.id)
      ) {
        pushParent = true;
      }
    }

    visiting.add(node.id);
    stack.push({
      node,
      baseNode,
      stage: "finish",
      baseTainted,
      parentTainted,
    });
    if (pushParent) {
      stack.push({
        node: node.parent!,
        baseNode: null,
        stage: "enter",
        baseTainted: false,
        parentTainted: false,
      });
    }
    if (
      baseNode !== null &&
      !memo.has(baseNode.id) &&
      !localValues.has(baseNode.id)
    ) {
      stack.push({
        node: baseNode,
        baseNode: null,
        stage: "enter",
        baseTainted: false,
        parentTainted: false,
      });
    }
  }

  const resolved =
    memo.get(startNode.id) ?? localValues.get(startNode.id) ?? null;
  if (!memo.has(startNode.id)) memo.set(startNode.id, resolved);
  if (resolved === null) {
    for (const id of taintedNullIds) {
      if (!memo.has(id)) memo.set(id, null);
    }
  }
  return ok(resolved);
}

function* resolveClusterEffectiveDefaultsSteps(
  ws: ClusterWorkState,
  startNode: ClusterNode,
): Generator<
  "step",
  Result<ClusterEffectiveDefaults, ParseFailureError<"limit">>,
  void
> {
  const accessRes = yield* resolveClusterPropertySteps(
    ws,
    startNode,
    ws.accessMemo,
    (node) => node.tpl.ownAccess,
  );
  if (!accessRes.ok) return accessRes;
  const bitWidthRes = yield* resolveClusterPropertySteps(
    ws,
    startNode,
    ws.bitWidthMemo,
    (node) => node.tpl.ownBitWidth,
  );
  if (!bitWidthRes.ok) return bitWidthRes;
  return ok({
    access: accessRes.value,
    bitWidth: bitWidthRes.value,
  });
}

function* finishClusterNodeTaskSteps(
  ws: ClusterWorkState,
  task: ClusterNodeTask,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { node } = task;
  ws.visiting.delete(node.id);
  const ownScope =
    node.childNodes.length === 0
      ? node.tpl.scope
      : {
          registers: node.tpl.scope.registers,
          clusters: node.childNodes.map(
            (cn) => ws.clusterMemo.get(cn.id) ?? cn.tpl,
          ),
        };
  const baseTpl =
    task.target === null ? undefined : ws.clusterMemo.get(task.target.id);
  if (baseTpl === undefined) {
    ws.clusterMemo.set(node.id, { ...node.tpl, scope: ownScope });
    return null;
  }
  const merged = yield* mergeClusterScopesSteps(
    baseTpl.scope,
    ownScope,
    ws.budget,
  );
  if (!merged.ok) return merged.error;
  const baseDefRes = yield* resolveClusterEffectiveDefaultsSteps(
    ws,
    task.target!,
  );
  if (!baseDefRes.ok) return baseDefRes.error;
  ws.clusterMemo.set(node.id, {
    ...node.tpl,
    ownAccess: node.tpl.ownAccess ?? baseDefRes.value.access,
    ownBitWidth: node.tpl.ownBitWidth ?? baseDefRes.value.bitWidth,
    scope: merged.value,
  });
  return null;
}

function* stepClusterNodeTaskSteps(
  ws: ClusterWorkState,
  stack: ClusterNodeTask[],
  task: ClusterNodeTask,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { node } = task;
  if (task.stage === "finish")
    return yield* finishClusterNodeTaskSteps(ws, task);
  if (ws.clusterMemo.has(node.id)) return null;
  const ref = node.tpl.derivedFrom;
  if (ws.visiting.has(node.id)) {
    const labelRes = formatClusterUnresolved(node, ref, ws.budget);
    if (!labelRes.ok) return labelRes.error;
    ws.unresolved.add(labelRes.value);
    ws.clusterMemo.set(node.id, node.tpl);
    return null;
  }
  let target: ClusterNode | null = null;
  if (ref !== null) {
    const hopLim = chargeSvdChars(ws.budget, ref.length + 12);
    if (hopLim !== null) return hopLim;
    const foundRes = yield* lookupDerivedClusterTargetSteps(
      ws.index,
      node,
      ws.budget,
    );
    if (!foundRes.ok) return foundRes.error;
    if (foundRes.value === null || ws.visiting.has(foundRes.value.id)) {
      const labelRes = formatClusterUnresolved(node, ref, ws.budget);
      if (!labelRes.ok) return labelRes.error;
      ws.unresolved.add(labelRes.value);
    } else {
      target = foundRes.value;
    }
  }
  ws.visiting.add(node.id);
  stack.push({ node, target, stage: "finish" });
  for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
    const child = node.childNodes[i]!;
    if (!ws.clusterMemo.has(child.id)) {
      stack.push({ node: child, target: null, stage: "enter" });
    }
  }
  if (target !== null && !ws.clusterMemo.has(target.id)) {
    stack.push({ node: target, target: null, stage: "enter" });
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
    clusterMemo: new Map(),
    accessMemo: new Map(),
    bitWidthMemo: new Map(),
    visiting: new Set(),
    unresolved,
    budget,
  };
  const resolvedRootByRaw = new Map<SvdScopeTemplate, SvdScopeTemplate>();
  const stack: ClusterNodeTask[] = [];
  let steps = 0;

  for (const pt of periphTpls) {
    if (pt.rootScope === null) continue;
    const rootNodes = index.rootNodesByScope.get(pt.rootScope);
    if (rootNodes === undefined || rootNodes.length === 0) {
      resolvedRootByRaw.set(pt.rootScope, pt.rootScope);
      continue;
    }
    for (let i = rootNodes.length - 1; i >= 0; i -= 1) {
      const rn = rootNodes[i]!;
      if (!ws.clusterMemo.has(rn.id)) {
        stack.push({ node: rn, target: null, stage: "enter" });
      }
    }
    while (stack.length > 0) {
      if ((++steps & 0x3ff) === 0) yield "step";
      const task = stack.pop()!;
      const lim = yield* stepClusterNodeTaskSteps(ws, stack, task);
      if (lim !== null) return err(lim);
    }
    resolvedRootByRaw.set(pt.rootScope, {
      registers: pt.rootScope.registers,
      clusters: rootNodes.map((rn) => ws.clusterMemo.get(rn.id) ?? rn.tpl),
    });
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
): Generator<
  "step",
  ParseFailureError<"limit"> | ParseFailureError<"malformed"> | null,
  void
> {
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

  const usePadding = budget.chargePerItemPadding !== false;
  for (const pt of periphTpls) {
    const ownRegs: RawRegisterEntry[] = [];
    if (pt.rootScope !== null) {
      const scope = resolvedRoots?.get(pt.rootScope) ?? pt.rootScope;
      const expandErr = yield* expandScopeTemplateSteps(
        scope,
        budget,
        ownRegs,
        usePadding ? 0 : pt.pNameRaw.length,
      );
      if (expandErr !== null) return expandErr;
    }
    const perRegPad = usePadding ? 16 : 1;
    const ownRegsChars = ownRegs.reduce(
      (s, r) => s + r.svdPath.length + perRegPad,
      0,
    );
    for (let i = 0; i < pt.pDim.count; i += 1) {
      if (i > 0 && (i & 0x3ff) === 0) yield "step";
      const instName = pt.pDim.nameAt(i);
      if (out.rawByName.has(instName)) {
        return malformedInput(
          "cmsis-svd",
          `Duplicate CMSIS-SVD <peripheral> name ${instName}.`,
        );
      }
      if (usePadding || i > 0) {
        const pLim = chargeSvdChars(
          budget,
          instName.length + (usePadding ? 16 : 0),
        );
        if (pLim !== null) return pLim;
      }
      if (i > 0 && ownRegs.length > 0) {
        const pairLim = chargeSvdChars(
          budget,
          ownRegsChars + ownRegs.length * instName.length,
        );
        if (pairLim !== null) return pairLim;
      }
      const entry: RawPeriph = {
        name: instName,
        base: pt.baseVal + BigInt(i) * pt.pDim.increment,
        ownAccess: pt.ownAccess,
        ownBitWidth: pt.ownBitWidth,
        derivedFrom: pt.derivedFrom,
        ...(pt.ownAddressBlocks === undefined
          ? {}
          : { ownAddressBlocks: pt.ownAddressBlocks }),
        ownRegisters: ownRegs,
      };
      out.rawByName.set(instName, entry);
      out.rawList.push(entry);
    }
  }
  return null;
}

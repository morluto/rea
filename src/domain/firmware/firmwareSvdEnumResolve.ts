import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdBitfieldSpec,
  SvdFieldEnums,
  SvdRawEnumBlock,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type RawPeriph,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  EMPTY_ENUM_MAP,
  assembleFieldEnumsFromResolvedBlocksSteps,
  mergeEnumMapsChargedSteps,
} from "./firmwareSvdValueParsers.js";

interface EnumBlockLoc {
  readonly pName: string;
  readonly rName: string;
  readonly fName: string;
  readonly fBlocks: readonly SvdRawEnumBlock[];
  readonly blockIndex: number;
  readonly block: SvdRawEnumBlock;
  readonly key: string;
}

type UniqueSlot = EnumBlockLoc | "AMBIGUOUS";

interface EnumBlockRegistry {
  readonly byExact: Map<string, EnumBlockLoc>;
  readonly by2PartInPeriph: Map<string, UniqueSlot>;
  readonly by3PartGlobal: Map<string, UniqueSlot>;
  readonly by1PartInReg: Map<string, UniqueSlot>;
  readonly by1PartInPeriph: Map<string, UniqueSlot>;
  readonly by1PartGlobal: Map<string, UniqueSlot>;
}

const recordUniqueLoc = (
  map: Map<string, UniqueSlot>,
  key: string,
  loc: EnumBlockLoc,
): void => {
  const prev = map.get(key);
  if (prev === undefined) {
    map.set(key, loc);
    return;
  }
  if (prev !== "AMBIGUOUS" && prev.block !== loc.block) {
    map.set(key, "AMBIGUOUS");
  }
};

const pickUnique = (slot: UniqueSlot | undefined): EnumBlockLoc | null =>
  slot === undefined || slot === "AMBIGUOUS" ? null : slot;

const indexFieldEnumBlocks = (
  registry: EnumBlockRegistry,
  pName: string,
  rName: string,
  field: SvdBitfieldSpec,
): boolean => {
  const blocks = field.rawEnumBlocks;
  if (blocks === undefined || blocks.length === 0) return false;
  let hasDerived = false;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]!;
    if (b.derivedFrom !== null) hasDerived = true;
    if (b.name === null) continue;
    const loc: EnumBlockLoc = {
      pName,
      rName,
      fName: field.name,
      fBlocks: blocks,
      blockIndex: i,
      block: b,
      key: compositeKey([pName, rName, field.name, i]),
    };
    registry.byExact.set(compositeKey([pName, rName, field.name, b.name]), loc);
    recordUniqueLoc(
      registry.by2PartInPeriph,
      compositeKey([pName, field.name, b.name]),
      loc,
    );
    recordUniqueLoc(
      registry.by3PartGlobal,
      compositeKey([rName, field.name, b.name]),
      loc,
    );
    recordUniqueLoc(
      registry.by1PartInReg,
      compositeKey([pName, rName, b.name]),
      loc,
    );
    recordUniqueLoc(
      registry.by1PartInPeriph,
      compositeKey([pName, b.name]),
      loc,
    );
    recordUniqueLoc(registry.by1PartGlobal, b.name, loc);
  }
  return hasDerived;
};

const buildEnumBlockRegistry = (
  rawList: readonly RawPeriph[],
  periphMemo: ReadonlyMap<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
): { readonly hasDerived: boolean; readonly registry: EnumBlockRegistry } => {
  const registry: EnumBlockRegistry = {
    byExact: new Map(),
    by2PartInPeriph: new Map(),
    by3PartGlobal: new Map(),
    by1PartInReg: new Map(),
    by1PartInPeriph: new Map(),
    by1PartGlobal: new Map(),
  };
  let hasDerived = false;
  for (const p of rawList) {
    const regMap = periphMemo.get(p.name);
    if (regMap === undefined) continue;
    for (const r of regMap.values()) {
      for (const f of r.fields) {
        if (indexFieldEnumBlocks(registry, p.name, r.regName, f)) {
          hasDerived = true;
        }
      }
    }
  }
  return { hasDerived, registry };
};

const findEarlierInSameField = (
  loc: {
    readonly pName: string;
    readonly rName: string;
    readonly fName: string;
    readonly fBlocks: readonly SvdRawEnumBlock[];
    readonly blockIndex: number;
  },
  eName: string,
): EnumBlockLoc | null => {
  for (let j = loc.blockIndex - 1; j >= 0; j -= 1) {
    const cand = loc.fBlocks[j]!;
    if (cand.name === eName) {
      return {
        pName: loc.pName,
        rName: loc.rName,
        fName: loc.fName,
        fBlocks: loc.fBlocks,
        blockIndex: j,
        block: cand,
        key: compositeKey([loc.pName, loc.rName, loc.fName, j]),
      };
    }
  }
  return null;
};

const lookupDerivedEnumTarget = (
  registry: EnumBlockRegistry,
  periphMemo: ReadonlyMap<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
  origin: EnumBlockLoc,
  ref: string,
): EnumBlockLoc | null => {
  const parts = ref.split(".");
  if (parts.length === 1) {
    const eName = parts[0]!;
    const sameField = findEarlierInSameField(origin, eName);
    if (sameField !== null) return sameField;
    const inReg = registry.by1PartInReg.get(
      compositeKey([origin.pName, origin.rName, eName]),
    );
    if (inReg !== undefined) return pickUnique(inReg);
    const inPeriph = registry.by1PartInPeriph.get(
      compositeKey([origin.pName, eName]),
    );
    if (inPeriph !== undefined) return pickUnique(inPeriph);
    return pickUnique(registry.by1PartGlobal.get(eName));
  }
  if (parts.length === 2) {
    const [fName, eName] = [parts[0]!, parts[1]!];
    if (fName === origin.fName) {
      const sameField = findEarlierInSameField(origin, eName);
      if (sameField !== null) return sameField;
    } else {
      const inReg = registry.byExact.get(
        compositeKey([origin.pName, origin.rName, fName, eName]),
      );
      if (inReg !== undefined) return inReg;
    }
    return pickUnique(
      registry.by2PartInPeriph.get(compositeKey([origin.pName, fName, eName])),
    );
  }
  if (parts.length === 3) {
    const [rTarget, fName, eName] = [parts[0]!, parts[1]!, parts[2]!];
    const inPeriph = registry.byExact.get(
      compositeKey([origin.pName, rTarget, fName, eName]),
    );
    if (inPeriph !== undefined) return inPeriph;
    return pickUnique(
      registry.by3PartGlobal.get(compositeKey([rTarget, fName, eName])),
    );
  }
  const first = parts[0]!;
  const mid = parts.slice(1, -2);
  const fName = parts[parts.length - 2]!;
  const eName = parts[parts.length - 1]!;
  const joinedUnderscore = registry.byExact.get(
    compositeKey([first, mid.join("_"), fName, eName]),
  );
  if (joinedUnderscore !== undefined) return joinedUnderscore;
  const joinedDot = registry.byExact.get(
    compositeKey([first, mid.join("."), fName, eName]),
  );
  if (joinedDot !== undefined) return joinedDot;
  if (!periphMemo.has(first)) {
    const clusterReg = [first, ...mid].join("_");
    return (
      registry.byExact.get(
        compositeKey([origin.pName, clusterReg, fName, eName]),
      ) ?? null
    );
  }
  return null;
};

interface EnumResolveState {
  readonly registry: EnumBlockRegistry;
  readonly periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>;
  readonly blockMemo: Map<string, ReadonlyMap<bigint, string>>;
  readonly unresolved: Set<string>;
  readonly budget: SvdCharBudget;
  steps: number;
}

function* resolveBlockEntriesSteps(
  state: EnumResolveState,
  startLoc: EnumBlockLoc,
): Generator<
  "step",
  Result<ReadonlyMap<bigint, string>, ParseFailureError<"limit">>,
  void
> {
  const cached = state.blockMemo.get(startLoc.key);
  if (cached !== undefined) return ok(cached);
  if (startLoc.block.derivedFrom === null) {
    state.blockMemo.set(startLoc.key, startLoc.block.ownEntries);
    return ok(startLoc.block.ownEntries);
  }

  const chain: EnumBlockLoc[] = [];
  const seen = new Set<string>();
  let curr: EnumBlockLoc | null = startLoc;
  let baseMap: ReadonlyMap<bigint, string> = EMPTY_ENUM_MAP;

  while (curr !== null) {
    if ((++state.steps & 0x3ff) === 0) yield "step";
    const memoHit = state.blockMemo.get(curr.key);
    if (memoHit !== undefined) {
      baseMap = memoHit;
      break;
    }
    if (curr.block.derivedFrom === null) {
      state.blockMemo.set(curr.key, curr.block.ownEntries);
      baseMap = curr.block.ownEntries;
      break;
    }
    const hopLim = chargeSvdChars(
      state.budget,
      curr.block.derivedFrom.length + 12,
    );
    if (hopLim !== null) return err(hopLim);
    chain.push(curr);
    seen.add(curr.key);
    const next = lookupDerivedEnumTarget(
      state.registry,
      state.periphMemo,
      curr,
      curr.block.derivedFrom,
    );
    if (next === null || seen.has(next.key)) {
      state.unresolved.add(
        `${curr.pName}.${curr.rName}.${curr.fName}->${curr.block.derivedFrom}`,
      );
      baseMap = EMPTY_ENUM_MAP;
      break;
    }
    curr = next;
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const node = chain[i]!;
    const parts: ReadonlyMap<bigint, string>[] = [];
    if (baseMap.size > 0) parts.push(baseMap);
    if (node.block.ownEntries.size > 0) parts.push(node.block.ownEntries);
    const mergedRes = yield* mergeEnumMapsChargedSteps(parts, state.budget);
    if (!mergedRes.ok) return mergedRes;
    baseMap = mergedRes.value;
    state.blockMemo.set(node.key, baseMap);
  }
  return ok(baseMap);
}

function* resolveFieldDerivedEnumsSteps(
  state: EnumResolveState,
  scope: { readonly pName: string; readonly rName: string },
  field: SvdBitfieldSpec,
): Generator<"step", Result<SvdFieldEnums, ParseFailureError<"limit">>, void> {
  const blocks = field.rawEnumBlocks ?? [];
  const resolvedBlocks: {
    readonly usage: SvdRawEnumBlock["usage"];
    readonly resolved: ReadonlyMap<bigint, string>;
  }[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const loc: EnumBlockLoc = {
      pName: scope.pName,
      rName: scope.rName,
      fName: field.name,
      fBlocks: blocks,
      blockIndex: i,
      block,
      key: compositeKey([scope.pName, scope.rName, field.name, i]),
    };
    const entriesRes = yield* resolveBlockEntriesSteps(state, loc);
    if (!entriesRes.ok) return entriesRes;
    resolvedBlocks.push({ usage: block.usage, resolved: entriesRes.value });
  }
  return yield* assembleFieldEnumsFromResolvedBlocksSteps(
    resolvedBlocks,
    state.budget,
  );
}

export function* resolveCatalogFieldEnumsSteps(
  rawList: readonly RawPeriph[],
  periphMemo: Map<string, ReadonlyMap<string, ResolvedRegisterEntry>>,
  unresolved: Set<string>,
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const { hasDerived, registry } = buildEnumBlockRegistry(rawList, periphMemo);
  if (!hasDerived) return null;

  const state: EnumResolveState = {
    registry,
    periphMemo,
    blockMemo: new Map(),
    unresolved,
    budget,
    steps: 0,
  };

  for (const p of rawList) {
    const regMap = periphMemo.get(p.name);
    if (regMap === undefined) continue;
    let updatedRegMap: Map<string, ResolvedRegisterEntry> | null = null;
    for (const [rName, r] of regMap) {
      let updatedFields: SvdBitfieldSpec[] | null = null;
      for (let fIdx = 0; fIdx < r.fields.length; fIdx += 1) {
        const f = r.fields[fIdx]!;
        if (
          f.rawEnumBlocks === undefined ||
          !f.rawEnumBlocks.some((b) => b.derivedFrom !== null)
        ) {
          continue;
        }
        const enumsRes = yield* resolveFieldDerivedEnumsSteps(
          state,
          { pName: p.name, rName },
          f,
        );
        if (!enumsRes.ok) return enumsRes.error;
        updatedFields ??= [...r.fields];
        updatedFields[fIdx] = { ...f, enums: enumsRes.value };
      }
      if (updatedFields !== null) {
        updatedRegMap ??= new Map(regMap);
        updatedRegMap.set(rName, { ...r, fields: updatedFields });
      }
    }
    if (updatedRegMap !== null) {
      periphMemo.set(p.name, updatedRegMap);
    }
  }
  return null;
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

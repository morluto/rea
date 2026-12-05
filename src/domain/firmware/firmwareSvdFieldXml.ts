import type { Element } from "@xmldom/xmldom";
import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { xmlChildrenNamed, xmlFirstChildNamed } from "../xmlDocument.js";
import type {
  SvdAccessMode,
  SvdBitfieldParseError,
  SvdBitfieldSpec,
  SvdFieldEnums,
  SvdRawEnumBlock,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type ResolvedRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import type { SvdFieldItem } from "./firmwareSvdFieldResolve.js";
import {
  BIT_RANGE_RE,
  EMPTY_FIELD_ENUMS,
  assembleFieldEnumsFromResolvedBlocksSteps,
  maskRange64,
  parseDimSpec,
  parseEnumBlockEntriesSteps,
  parseEnumUsage,
  parseSvdAccess,
  parseSvdUint,
  textOf,
  type SvdDimSpec,
} from "./firmwareSvdValueParsers.js";

export const regLookupKey = (segments: readonly string[]): string =>
  compositeKey(segments);

export const markNewGlobalRegFields = (
  seenByRegKey: Map<string, WeakSet<readonly SvdBitfieldSpec[]>>,
  regKey: string,
  fields: readonly SvdBitfieldSpec[],
): boolean => {
  let set = seenByRegKey.get(regKey);
  if (set === undefined) {
    set = new WeakSet();
    seenByRegKey.set(regKey, set);
  } else if (set.has(fields)) {
    return false;
  }
  set.add(fields);
  return true;
};

export interface RawFieldBitBounds {
  readonly explicitLsb: number | null;
  readonly explicitWidth: number | null;
}

const parseBitOffsetWidthBounds = (
  bitOffsetText: string | null,
  bitWidthText: string | null,
  maxBitExclusive: number,
): RawFieldBitBounds | null => {
  const maxBig = BigInt(maxBitExclusive);
  const off = bitOffsetText === null ? undefined : parseSvdUint(bitOffsetText);
  const width = bitWidthText === null ? undefined : parseSvdUint(bitWidthText);
  if (off !== undefined && (off === null || off >= maxBig)) return null;
  if (width !== undefined && (width === null || width < 1n || width > maxBig)) {
    return null;
  }
  if (off !== undefined && width !== undefined && off + width > maxBig) {
    return null;
  }
  return {
    explicitLsb: off === undefined ? null : Number(off),
    explicitWidth: width === undefined ? null : Number(width),
  };
};

const parseFieldRawBounds = (
  fieldEl: Element,
  maxBitExclusive: number,
): RawFieldBitBounds | null => {
  const bitOffsetText = textOf(xmlFirstChildNamed(fieldEl, "bitOffset"));
  const bitWidthText = textOf(xmlFirstChildNamed(fieldEl, "bitWidth"));
  if (bitOffsetText !== null || bitWidthText !== null) {
    return parseBitOffsetWidthBounds(
      bitOffsetText,
      bitWidthText,
      maxBitExclusive,
    );
  }
  const lsbText = textOf(xmlFirstChildNamed(fieldEl, "lsb"));
  const msbText = textOf(xmlFirstChildNamed(fieldEl, "msb"));
  if (lsbText !== null || msbText !== null) {
    const lsb = parseSvdUint(lsbText);
    const msb = parseSvdUint(msbText);
    return lsb !== null &&
      msb !== null &&
      lsb <= msb &&
      msb < BigInt(maxBitExclusive)
      ? { explicitLsb: Number(lsb), explicitWidth: Number(msb - lsb + 1n) }
      : null;
  }
  const rangeText = textOf(xmlFirstChildNamed(fieldEl, "bitRange"));
  if (rangeText !== null) {
    const m = BIT_RANGE_RE.exec(rangeText);
    if (m === null) return null;
    const hi = Number.parseInt(m[1]!, 10);
    const lo = Number.parseInt(m[2]!, 10);
    return lo <= hi && hi < maxBitExclusive
      ? { explicitLsb: lo, explicitWidth: hi - lo + 1 }
      : null;
  }
  return { explicitLsb: null, explicitWidth: null };
};

function* parseRawFieldEnumBlocksSteps(
  fEl: Element,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<readonly SvdRawEnumBlock[], ParseFailureError<"limit">>,
  void
> {
  const containers = xmlChildrenNamed(fEl, "enumeratedValues");
  if (containers.length === 0) return ok([]);
  const blocks: SvdRawEnumBlock[] = [];
  let steps = 0;
  for (const enumContainer of containers) {
    if ((++steps & 0x1ff) === 0) yield "step";
    const blockLim = chargeSvdChars(budget, 8);
    if (blockLim !== null) return err(blockLim);
    const usage = parseEnumUsage(
      textOf(xmlFirstChildNamed(enumContainer, "usage")),
    );
    if (usage === "invalid") continue;
    const entriesRes = yield* parseEnumBlockEntriesSteps(enumContainer, budget);
    if (!entriesRes.ok) return entriesRes;
    const name = textOf(xmlFirstChildNamed(enumContainer, "name"));
    const derivedAttr = (
      enumContainer.getAttribute("derivedFrom") ?? ""
    ).trim();
    const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
    if (derivedFrom !== null) budget.hasDerivedEnum = true;
    if (name === null && derivedFrom === null && entriesRes.value.size === 0) {
      continue;
    }
    blocks.push({
      name,
      usage,
      derivedFrom,
      ownEntries: entriesRes.value,
    });
  }
  return ok(blocks);
}

function* expandFieldDimInstancesSteps(
  spec: {
    readonly pName: string;
    readonly rName: string;
    readonly maxBit: number;
    readonly dim: SvdDimSpec;
    readonly derivedFrom: string | null;
    readonly rawBounds: RawFieldBitBounds;
    readonly ownAcc: SvdAccessMode;
    readonly initialEnums: SvdFieldEnums;
    readonly rawBlocks: readonly SvdRawEnumBlock[];
  },
  out: {
    readonly fields: SvdBitfieldSpec[];
    readonly fieldItems: SvdFieldItem[];
  },
  budget: SvdCharBudget,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const concreteWidth = spec.rawBounds.explicitWidth ?? 1;
  for (let i = 0; i < spec.dim.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const bitDeltaBig = BigInt(i) * spec.dim.increment;
    if (bitDeltaBig >= BigInt(spec.maxBit)) continue;
    const dimBitDelta = Number(bitDeltaBig);
    const instName = spec.dim.nameAt(i);
    const lim = chargeSvdChars(
      budget,
      spec.pName.length + spec.rName.length + instName.length + 16,
    );
    if (lim !== null) return lim;
    if (spec.derivedFrom !== null) {
      out.fieldItems.push({
        kind: "derived",
        name: instName,
        derivedFrom: spec.derivedFrom,
        explicitLsb: spec.rawBounds.explicitLsb,
        explicitWidth: spec.rawBounds.explicitWidth,
        dimBitDelta,
        ownAccess: spec.ownAcc,
        initialEnums: spec.initialEnums,
        rawEnumBlocks: spec.rawBlocks,
      });
    } else {
      const lsb = spec.rawBounds.explicitLsb! + dimBitDelta;
      const msb = lsb + concreteWidth - 1;
      if (lsb < 0 || msb >= spec.maxBit) continue;
      const concrete: SvdBitfieldSpec = {
        name: instName,
        lsb,
        msb,
        ownAccess: spec.ownAcc,
        access: spec.ownAcc,
        enums: spec.initialEnums,
        ...(spec.rawBlocks.length > 0 ? { rawEnumBlocks: spec.rawBlocks } : {}),
      };
      out.fields.push(concrete);
      out.fieldItems.push({ kind: "concrete", spec: concrete });
    }
  }
  return null;
}

export function* parseRegisterOwnFieldsSteps(
  rEl: Element,
  ctx: {
    readonly pName: string;
    readonly rName: string;
    readonly maxBitWidth: number;
  },
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<
    {
      readonly hasOwnFields: boolean;
      readonly fields: readonly SvdBitfieldSpec[];
      readonly fieldItems?: readonly SvdFieldItem[];
    },
    SvdBitfieldParseError
  >,
  void
> {
  const fieldsEl = xmlFirstChildNamed(rEl, "fields");
  if (fieldsEl === undefined) {
    const lim = chargeSvdChars(
      budget,
      ctx.pName.length + ctx.rName.length + 12,
    );
    return lim === null ? ok({ hasOwnFields: false, fields: [] }) : err(lim);
  }
  const out = {
    fields: [] as SvdBitfieldSpec[],
    fieldItems: [] as SvdFieldItem[],
  };
  let sawDerivedInReg = false;
  const maxBit = ctx.maxBitWidth;
  let steps = 0;
  for (const fEl of xmlChildrenNamed(fieldsEl, "field")) {
    if ((++steps & 0x1ff) === 0) yield "step";
    const fNameRaw = textOf(xmlFirstChildNamed(fEl, "name"));
    const derivedAttr = (fEl.getAttribute("derivedFrom") ?? "").trim();
    const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
    const rawBounds = parseFieldRawBounds(fEl, maxBit);
    if (fNameRaw === null || rawBounds === null) continue;
    if (derivedFrom === null && rawBounds.explicitLsb === null) continue;
    const dimRes = parseDimSpec(fEl, fNameRaw, budget);
    if (!dimRes.ok) return dimRes;
    const rawBlocksRes = yield* parseRawFieldEnumBlocksSteps(fEl, budget);
    if (!rawBlocksRes.ok) return rawBlocksRes;
    const rawBlocks = rawBlocksRes.value;
    let initialEnums = EMPTY_FIELD_ENUMS;
    if (
      rawBlocks.length > 0 &&
      !rawBlocks.some((b) => b.derivedFrom !== null)
    ) {
      const enumsRes = yield* assembleFieldEnumsFromResolvedBlocksSteps(
        rawBlocks.map((b) => ({
          usage: b.usage ?? "read-write",
          resolved: b.ownEntries,
        })),
        budget,
      );
      if (!enumsRes.ok) return enumsRes;
      initialEnums = enumsRes.value;
    }
    const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(fEl, "access")));
    if (derivedFrom !== null) {
      budget.hasDerivedField = true;
      sawDerivedInReg = true;
    }
    const expandLim = yield* expandFieldDimInstancesSteps(
      {
        pName: ctx.pName,
        rName: ctx.rName,
        maxBit,
        dim: dimRes.value,
        derivedFrom,
        rawBounds,
        ownAcc,
        initialEnums,
        rawBlocks,
      },
      out,
      budget,
    );
    if (expandLim !== null) return err(expandLim);
  }
  return ok({
    hasOwnFields: true,
    fields: out.fields,
    ...(sawDerivedInReg ? { fieldItems: out.fieldItems } : {}),
  });
}

export const recordUniqueEnumItem = <
  T extends { readonly block: SvdRawEnumBlock },
>(
  map: Map<string, T | "AMBIGUOUS">,
  key: string,
  item: T,
): void => {
  const prev = map.get(key);
  if (prev === undefined) map.set(key, item);
  else if (prev !== "AMBIGUOUS" && prev.block !== item.block) {
    map.set(key, "AMBIGUOUS");
  }
};

export interface RawEnumBlockTraits {
  readonly hasDerived: boolean;
  readonly byName: ReadonlyMap<string, readonly number[]>;
  readonly namedIndices: readonly number[];
}

export const getRawEnumBlockTraits = (
  blocks: readonly SvdRawEnumBlock[],
  cache: WeakMap<readonly SvdRawEnumBlock[], RawEnumBlockTraits>,
): RawEnumBlockTraits => {
  const hit = cache.get(blocks);
  if (hit !== undefined) return hit;
  const byName = new Map<string, number[]>();
  const namedIndices: number[] = [];
  let hasDerived = false;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]!;
    if (b.derivedFrom !== null) hasDerived = true;
    if (b.name === null) continue;
    namedIndices.push(i);
    let list = byName.get(b.name);
    if (list === undefined) {
      list = [];
      byName.set(b.name, list);
    }
    list.push(i);
  }
  const traits: RawEnumBlockTraits = { hasDerived, byName, namedIndices };
  cache.set(blocks, traits);
  return traits;
};

export const findEarlierBlockIndex = (
  list: readonly number[] | undefined,
  beforeIndex: number,
): number | null => {
  if (list === undefined || list.length === 0 || list[0]! >= beforeIndex) {
    return null;
  }
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (list[mid]! < beforeIndex) lo = mid;
    else hi = mid - 1;
  }
  return list[lo]!;
};

export function* mergeFieldItemsMapSteps(
  budget: SvdCharBudget,
  sources: {
    readonly baseResolved: ResolvedRegisterEntry | null;
    readonly ownItems: readonly SvdFieldItem[] | undefined;
    readonly ownFields: readonly SvdBitfieldSpec[];
  },
  dst: { readonly maxBit: number; readonly regAccess: SvdAccessMode },
): Generator<
  "step",
  Result<readonly SvdFieldItem[], ParseFailureError<"limit">>,
  void
> {
  const byName = new Map<string, SvdFieldItem>();
  const baseItems: readonly SvdFieldItem[] =
    sources.baseResolved === null
      ? []
      : (sources.baseResolved.fieldItems ??
        sources.baseResolved.fields.map((spec) => ({
          kind: "concrete" as const,
          spec,
        })));
  const ownList: readonly SvdFieldItem[] =
    sources.ownItems ??
    sources.ownFields.map((spec) => ({ kind: "concrete" as const, spec }));
  let steps = 0;
  for (const list of [baseItems, ownList]) {
    for (const it of list) {
      if ((++steps & 0x3ff) === 0) yield "step";
      const fName = it.kind === "concrete" ? it.spec.name : it.name;
      const lim = chargeSvdChars(budget, fName.length + 16);
      if (lim !== null) return err(lim);
      if (it.kind === "concrete") {
        if (it.spec.msb < dst.maxBit) {
          byName.set(fName, {
            kind: "concrete",
            spec: { ...it.spec, access: it.spec.ownAccess ?? dst.regAccess },
          });
        }
      } else {
        byName.set(fName, it);
      }
    }
  }
  return ok([...byName.values()]);
}

export const summarizeConcreteFields = (
  byName: ReadonlyMap<string, SvdBitfieldSpec>,
  hasPendingDerived: boolean,
) => {
  const fields = [...byName.values()].sort((a, b) => a.lsb - b.lsb);
  let definedMask = 0n;
  let maxFieldMsb = -1;
  let allFieldsHaveExplicitAccess = !hasPendingDerived;
  for (const f of fields) {
    definedMask |= maskRange64(f.lsb, f.msb);
    if (f.msb > maxFieldMsb) maxFieldMsb = f.msb;
    if (f.ownAccess === null) allFieldsHaveExplicitAccess = false;
  }
  return { fields, definedMask, maxFieldMsb, allFieldsHaveExplicitAccess };
};

import type { Element } from "@xmldom/xmldom";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { xmlChildrenNamed, xmlFirstChildNamed } from "../xmlDocument.js";
import type {
  SvdAccessMode,
  SvdBitfieldParseError,
  SvdBitfieldSpec,
  SvdEnumUsage,
  SvdFieldEnums,
  SvdRawEnumBlock,
} from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";

export const maskRange64 = (lsb: number, msb: number): bigint => {
  const width = msb - lsb + 1;
  if (width <= 0) return 0n;
  return ((1n << BigInt(width)) - 1n) << BigInt(lsb);
};

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const HEX_RE = /^0[xX]0*([0-9a-fA-F]{1,16}|0)$/u;
const BIN_0B_RE = /^0[bB]0*([01]{1,64}|0)$/u;
const BIN_HASH_RE = /^#0*([01]{1,64}|0)$/u;
const BIN_HASH_X_RE = /^#([01xX]{1,16})$/u;
const DEC_RE = /^0*([0-9]{1,20}|0)$/u;
const BIT_RANGE_RE = /^\[([0-9]{1,2}):([0-9]{1,2})\]$/u;

export const parseSvdUint = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const h = HEX_RE.exec(raw);
  if (h !== null) return BigInt(`0x${h[1]!}`);
  const b0 = BIN_0B_RE.exec(raw);
  if (b0 !== null) return BigInt(`0b${b0[1]!}`);
  const bh = BIN_HASH_RE.exec(raw);
  if (bh !== null) return BigInt(`0b${bh[1]!}`);
  const d = DEC_RE.exec(raw);
  if (d !== null) {
    const v = BigInt(d[1]!);
    return v <= MAX_UINT64 ? v : null;
  }
  return null;
};

export const expandBinaryDontCare = (raw: string | null): readonly bigint[] => {
  const exact = parseSvdUint(raw);
  if (exact !== null) return [exact];
  if (raw === null) return [];
  const m = BIN_HASH_X_RE.exec(raw);
  if (m === null) return [];
  const pat = m[1]!.toLowerCase();
  const xPositions: number[] = [];
  let base = 0n;
  for (let i = 0; i < pat.length; i += 1) {
    base <<= 1n;
    const ch = pat[i];
    if (ch === "1") base |= 1n;
    else if (ch === "x") xPositions.push(pat.length - 1 - i);
  }
  if (xPositions.length > 4) return [];
  const total = 1 << xPositions.length;
  const out: bigint[] = [];
  for (let combo = 0; combo < total; combo += 1) {
    let v = base;
    for (let b = 0; b < xPositions.length; b += 1) {
      if (((combo >>> b) & 1) !== 0) v |= 1n << BigInt(xPositions[b]!);
    }
    out.push(v);
  }
  return out;
};

export const parseSvdAccess = (raw: string | null): SvdAccessMode => {
  if (raw === "read-only") return "read-only";
  if (raw === "write-only" || raw === "writeOnce") return "write-only";
  if (raw === "read-write" || raw === "read-writeOnce") return "read-write";
  return null;
};

export const textOf = (el: Element | undefined): string | null => {
  if (el === undefined) return null;
  const t = (el.textContent ?? "").trim();
  return t.length > 0 ? t : null;
};

export const parseExplicitByteWidth = (el: Element): number | null => {
  const sizeBits = parseSvdUint(textOf(xmlFirstChildNamed(el, "size")));
  if (sizeBits === 8n) return 1;
  if (sizeBits === 16n) return 2;
  if (sizeBits === 32n) return 4;
  if (sizeBits === 64n) return 8;
  return null;
};

export const parseFieldBitBounds = (
  fieldEl: Element,
  maxBitExclusive: number,
): { readonly lsb: number; readonly msb: number } | null => {
  const bitOffsetText = textOf(xmlFirstChildNamed(fieldEl, "bitOffset"));
  const bitWidthText = textOf(xmlFirstChildNamed(fieldEl, "bitWidth"));
  if (bitOffsetText !== null) {
    const off = parseSvdUint(bitOffsetText);
    const width = bitWidthText !== null ? parseSvdUint(bitWidthText) : 1n;
    if (
      off !== null &&
      width !== null &&
      width >= 1n &&
      off + width <= BigInt(maxBitExclusive)
    ) {
      return { lsb: Number(off), msb: Number(off + width - 1n) };
    }
  }
  const lsb = parseSvdUint(textOf(xmlFirstChildNamed(fieldEl, "lsb")));
  const msb = parseSvdUint(textOf(xmlFirstChildNamed(fieldEl, "msb")));
  if (
    lsb !== null &&
    msb !== null &&
    lsb <= msb &&
    msb < BigInt(maxBitExclusive)
  ) {
    return { lsb: Number(lsb), msb: Number(msb) };
  }
  const rangeText = textOf(xmlFirstChildNamed(fieldEl, "bitRange"));
  const m = rangeText === null ? null : BIT_RANGE_RE.exec(rangeText);
  if (m !== null) {
    const hi = Number.parseInt(m[1]!, 10);
    const lo = Number.parseInt(m[2]!, 10);
    if (lo <= hi && hi < maxBitExclusive) return { lsb: lo, msb: hi };
  }
  return null;
};

const resolveDimLabelGetter = (
  dimIndexText: string | null,
  count: number,
  budget: SvdCharBudget,
): Result<(index: number) => string, ParseFailureError<"limit">> => {
  if (dimIndexText !== null) {
    if (dimIndexText.includes(",")) {
      const lim = chargeSvdChars(budget, dimIndexText.length);
      if (lim !== null) return err(lim);
      const parts = dimIndexText
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length === count) return ok((i) => parts[i]!);
    }
    const dash = /^([0-9]+)-([0-9]+)$/u.exec(dimIndexText);
    if (dash !== null) {
      const start = Number.parseInt(dash[1]!, 10);
      const end = Number.parseInt(dash[2]!, 10);
      if (end >= start && end - start + 1 === count) {
        return ok((i) => String(start + i));
      }
    }
  }
  return ok((i) => String(i));
};

export interface SvdDimSpec {
  readonly count: number;
  readonly increment: bigint;
  readonly nameAt: (index: number) => string;
}

export const chargeBulkChars = (
  budget: SvdCharBudget,
  count: number,
  perItemChars: number,
): ParseFailureError<"limit"> | null => {
  const total = BigInt(count) * BigInt(perItemChars);
  const clamped =
    total > BigInt(budget.maxExpandedChars)
      ? budget.maxExpandedChars + 1
      : Number(total);
  return chargeSvdChars(budget, clamped);
};

export const parseDimSpec = (
  el: Element,
  rawName: string,
  budget: SvdCharBudget,
): Result<SvdDimSpec, SvdBitfieldParseError> => {
  const dimText = textOf(xmlFirstChildNamed(el, "dim"));
  if (dimText === null) {
    return ok({ count: 1, increment: 0n, nameAt: () => rawName });
  }
  const dimVal = parseSvdUint(dimText);
  const incVal = parseSvdUint(textOf(xmlFirstChildNamed(el, "dimIncrement")));
  if (dimVal === null || dimVal < 1n || incVal === null) {
    return err(
      malformedInput(
        "cmsis-svd",
        `CMSIS-SVD element '${rawName}' has invalid <dim> or missing <dimIncrement>.`,
      ),
    );
  }
  if (dimVal > BigInt(budget.maxExpandedChars)) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD <dim> (${String(dimVal)}) exceeded max_svd_expanded_chars (${String(budget.maxExpandedChars)}).`,
        { name: "max_svd_expanded_chars", maximum: budget.maxExpandedChars },
      ),
    );
  }
  const count = Number(dimVal);
  const preLim = chargeBulkChars(budget, count, rawName.length + 8);
  if (preLim !== null) return err(preLim);
  const labelRes = resolveDimLabelGetter(
    textOf(xmlFirstChildNamed(el, "dimIndex")),
    count,
    budget,
  );
  if (!labelRes.ok) return labelRes;
  const labelAt = labelRes.value;
  return ok({
    count,
    increment: incVal,
    nameAt: (i) => {
      const lbl = labelAt(i);
      if (rawName.includes("%s")) return rawName.replace("%s", lbl);
      return count === 1 ? rawName : `${rawName}${lbl}`;
    },
  });
};

export const EMPTY_ENUM_MAP: ReadonlyMap<bigint, string> = new Map();
const EMPTY_FIELD_ENUMS: SvdFieldEnums = {
  read: EMPTY_ENUM_MAP,
  write: EMPTY_ENUM_MAP,
};

const parseEnumUsage = (raw: string | null): SvdEnumUsage | null => {
  if (raw === null) return "read-write";
  const folded = raw.toLowerCase();
  if (folded === "read" || folded === "write" || folded === "read-write") {
    return folded;
  }
  return null;
};

export interface ResolvedEnumBlock {
  readonly usage: SvdEnumUsage;
  readonly resolved: ReadonlyMap<bigint, string>;
}

function* parseEnumBlockEntriesSteps(
  enumContainer: Element,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ReadonlyMap<bigint, string>, ParseFailureError<"limit">>,
  void
> {
  const entries = new Map<bigint, string>();
  let steps = 0;
  for (const evEl of xmlChildrenNamed(enumContainer, "enumeratedValue")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const evName = textOf(xmlFirstChildNamed(evEl, "name"));
    if (evName === null) continue;
    const vals = expandBinaryDontCare(
      textOf(xmlFirstChildNamed(evEl, "value")),
    );
    for (const evVal of vals) {
      const lim = chargeSvdChars(budget, evName.length + 8);
      if (lim !== null) return err(lim);
      entries.set(evVal, evName);
    }
  }
  return ok(entries);
}

export function* mergeEnumMapsChargedSteps(
  maps: readonly ReadonlyMap<bigint, string>[],
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ReadonlyMap<bigint, string>, ParseFailureError<"limit">>,
  void
> {
  if (maps.length === 0) return ok(EMPTY_ENUM_MAP);
  if (maps.length === 1) return ok(maps[0]!);
  let totalEntries = 0;
  for (const m of maps) totalEntries += m.size;
  const lim = chargeBulkChars(budget, totalEntries, 12);
  if (lim !== null) return err(lim);
  const merged = new Map<bigint, string>();
  let steps = 0;
  for (const m of maps) {
    for (const [k, v] of m) {
      steps += 1;
      if ((steps & 0x3ff) === 0) yield "step";
      merged.set(k, v);
    }
  }
  return ok(merged);
}

export function* assembleFieldEnumsFromResolvedBlocksSteps(
  blocks: readonly ResolvedEnumBlock[],
  budget: SvdCharBudget,
): Generator<"step", Result<SvdFieldEnums, ParseFailureError<"limit">>, void> {
  const readParts: ReadonlyMap<bigint, string>[] = [];
  const writeParts: ReadonlyMap<bigint, string>[] = [];
  const dirReadParts: ReadonlyMap<bigint, string>[] = [];
  const dirWriteParts: ReadonlyMap<bigint, string>[] = [];
  for (const block of blocks) {
    if (block.resolved.size === 0) continue;
    if (block.usage === "read-write") {
      readParts.push(block.resolved);
      writeParts.push(block.resolved);
    } else if (block.usage === "read") {
      dirReadParts.push(block.resolved);
    } else {
      dirWriteParts.push(block.resolved);
    }
  }
  readParts.push(...dirReadParts);
  writeParts.push(...dirWriteParts);
  if (readParts.length === 0 && writeParts.length === 0) {
    return ok(EMPTY_FIELD_ENUMS);
  }
  if (
    readParts.length === 1 &&
    writeParts.length === 1 &&
    readParts[0] === writeParts[0]
  ) {
    return ok({ read: readParts[0]!, write: writeParts[0]! });
  }
  const readRes = yield* mergeEnumMapsChargedSteps(readParts, budget);
  if (!readRes.ok) return readRes;
  const writeRes = yield* mergeEnumMapsChargedSteps(writeParts, budget);
  if (!writeRes.ok) return writeRes;
  return ok({ read: readRes.value, write: writeRes.value });
}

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
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const blockLim = chargeSvdChars(budget, 8);
    if (blockLim !== null) return err(blockLim);
    const usage = parseEnumUsage(
      textOf(xmlFirstChildNamed(enumContainer, "usage")),
    );
    if (usage === null) continue;
    const entriesRes = yield* parseEnumBlockEntriesSteps(enumContainer, budget);
    if (!entriesRes.ok) return entriesRes;
    const name = textOf(xmlFirstChildNamed(enumContainer, "name"));
    const derivedAttr = (
      enumContainer.getAttribute("derivedFrom") ?? ""
    ).trim();
    if (derivedAttr.length > 0) budget.hasDerivedEnum = true;
    blocks.push({
      name,
      usage,
      derivedFrom: derivedAttr.length > 0 ? derivedAttr : null,
      ownEntries: entriesRes.value,
    });
  }
  return ok(blocks);
}

export function* parseRegisterOwnFieldsSteps(
  rEl: Element,
  ctx: {
    readonly pName: string;
    readonly rName: string;
    readonly maxByteWidth: number;
  },
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<
    {
      readonly hasOwnFields: boolean;
      readonly fields: readonly SvdBitfieldSpec[];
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
  const fields: SvdBitfieldSpec[] = [];
  const maxBit = ctx.maxByteWidth * 8;
  let steps = 0;
  for (const fEl of xmlChildrenNamed(fieldsEl, "field")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const fNameRaw = textOf(xmlFirstChildNamed(fEl, "name"));
    const bounds = parseFieldBitBounds(fEl, maxBit);
    if (fNameRaw === null || bounds === null) continue;
    const dimRes = parseDimSpec(fEl, fNameRaw, budget);
    if (!dimRes.ok) return dimRes;
    const rawBlocksRes = yield* parseRawFieldEnumBlocksSteps(fEl, budget);
    if (!rawBlocksRes.ok) return rawBlocksRes;
    const rawBlocks = rawBlocksRes.value;
    const hasDerivedEnum = rawBlocks.some((b) => b.derivedFrom !== null);
    let initialEnums = EMPTY_FIELD_ENUMS;
    if (rawBlocks.length > 0 && !hasDerivedEnum) {
      const enumsRes = yield* assembleFieldEnumsFromResolvedBlocksSteps(
        rawBlocks.map((b) => ({ usage: b.usage, resolved: b.ownEntries })),
        budget,
      );
      if (!enumsRes.ok) return enumsRes;
      initialEnums = enumsRes.value;
    }
    const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(fEl, "access")));
    const width = bounds.msb - bounds.lsb + 1;
    for (let i = 0; i < dimRes.value.count; i += 1) {
      if (i > 0 && (i & 0x3ff) === 0) yield "step";
      const lsb = bounds.lsb + Number(BigInt(i) * dimRes.value.increment);
      const msb = lsb + width - 1;
      if (lsb < 0 || msb >= maxBit) continue;
      const instName = dimRes.value.nameAt(i);
      const lim = chargeSvdChars(
        budget,
        ctx.pName.length + ctx.rName.length + instName.length + 16,
      );
      if (lim !== null) return err(lim);
      fields.push({
        name: instName,
        lsb,
        msb,
        ownAccess: ownAcc,
        access: ownAcc,
        enums: initialEnums,
        ...(rawBlocks.length > 0 ? { rawEnumBlocks: rawBlocks } : {}),
      });
    }
  }
  return ok({ hasOwnFields: true, fields });
}

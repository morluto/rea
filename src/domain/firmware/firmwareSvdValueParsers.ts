import type { Element } from "@xmldom/xmldom";
import {
  decodeLimit,
  malformedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
} from "../xmlDocument.js";
import { stripSvdLeadingZeros } from "./firmwareMmio.js";
import type {
  SvdAccessMode,
  SvdBitfieldParseError,
  SvdClusterTemplate,
  SvdDimSpec,
  SvdEnumUsage,
  SvdFieldEnums,
  SvdRegisterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { regLookupKey } from "./firmwareSvdFieldXml.js";

export const maskRange64 = (lsb: number, msb: number): bigint => {
  const width = msb - lsb + 1;
  if (width <= 0) return 0n;
  return ((1n << BigInt(width)) - 1n) << BigInt(lsb);
};

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_HEX_SIGNIFICANT_DIGITS = 17;
const MAX_BIN_SIGNIFICANT_DIGITS = 65;
const MAX_DEC_SIGNIFICANT_DIGITS = 20;
const HEX_RE = /^0[xX]([0-9a-fA-F]+)$/u;
const BIN_0B_RE = /^0[bB]([01]+)$/u;
const BIN_HASH_RE = /^#([01]+)$/u;
const BIN_HASH_X_RE = /^#([01xX]{1,16})$/u;
const DEC_RE = /^([0-9]+)$/u;
export const BIT_RANGE_RE = /^\[([0-9]{1,2}):([0-9]{1,2})\]$/u;

/** Parse a CMSIS-SVD unsigned integer bounded before `BigInt` allocation. */
export const parseSvdUint = (
  raw: string | null,
  maxAllowed: bigint = MAX_UINT64,
): bigint | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  const h = HEX_RE.exec(trimmed);
  if (h !== null) {
    const sig = stripSvdLeadingZeros(h[1]!);
    if (sig.length > MAX_HEX_SIGNIFICANT_DIGITS) return null;
    const v = BigInt(`0x${sig}`);
    return v <= maxAllowed ? v : null;
  }
  const b0 = BIN_0B_RE.exec(trimmed) ?? BIN_HASH_RE.exec(trimmed);
  if (b0 !== null) {
    const sig = stripSvdLeadingZeros(b0[1]!);
    if (sig.length > MAX_BIN_SIGNIFICANT_DIGITS) return null;
    const v = BigInt(`0b${sig}`);
    return v <= maxAllowed ? v : null;
  }
  const d = DEC_RE.exec(trimmed);
  if (d !== null) {
    const sig = stripSvdLeadingZeros(d[1]!);
    if (sig.length > MAX_DEC_SIGNIFICANT_DIGITS) return null;
    const v = BigInt(sig);
    return v <= maxAllowed ? v : null;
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

export const parseExplicitBitWidth = (
  el: Element,
  scopeLabel: string,
  strictBitWidth64: boolean = true,
): Result<number | null, SvdBitfieldParseError> => {
  const sizeEl = xmlFirstChildNamed(el, "size");
  if (sizeEl === undefined) return ok(null);
  const raw = xmlFirstChildTrimmedText(el, "size");
  const sizeBits = parseSvdUint(raw);
  if (raw === null || sizeBits === null || sizeBits < 1n) {
    if (!strictBitWidth64) return ok(null);
    return err(
      malformedInput(
        "cmsis-svd",
        `CMSIS-SVD <size> in ${scopeLabel} must be a positive integer bit width.`,
      ),
    );
  }
  if (sizeBits > 64n) {
    if (!strictBitWidth64) return ok(null);
    return err(
      unsupportedInput(
        "cmsis-svd",
        `CMSIS-SVD <size> ${String(sizeBits)} in ${scopeLabel} exceeds the 64-bit supported register width.`,
      ),
    );
  }
  return ok(Number(sizeBits));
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
    const alpha = /^([A-Za-z])-([A-Za-z])$/u.exec(dimIndexText);
    if (alpha !== null) {
      const start = alpha[1]!.charCodeAt(0);
      const end = alpha[2]!.charCodeAt(0);
      const sameCase =
        (start <= 0x5a && end <= 0x5a) || (start >= 0x61 && end >= 0x61);
      if (sameCase && end >= start && end - start + 1 === count) {
        return ok((i) => String.fromCharCode(start + i));
      }
    }
  }
  return ok((i) => String(i));
};

export const parseDimSpec = (
  el: Element,
  rawName: string,
  budget: SvdCharBudget,
): Result<SvdDimSpec, SvdBitfieldParseError> => {
  const dimText = xmlFirstChildTrimmedText(el, "dim");
  if (dimText === null) {
    return ok({ count: 1, increment: 0n, nameAt: () => rawName });
  }
  const dimVal = parseSvdUint(dimText);
  const incVal = parseSvdUint(xmlFirstChildTrimmedText(el, "dimIncrement"));
  if (dimVal === null || dimVal < 1n || incVal === null) {
    return err(
      malformedInput(
        "cmsis-svd",
        `CMSIS-SVD element '${rawName}' has invalid <dim> or missing <dimIncrement>.`,
      ),
    );
  }
  if (dimVal > BigInt(budget.budget.maximum)) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD <dim> (${String(dimVal)}) exceeded max_svd_expanded_chars (${String(budget.budget.maximum)}).`,
        {
          name: "max_svd_expanded_chars",
          maximum: budget.budget.maximum,
        },
      ),
    );
  }
  const count = Number(dimVal);
  const preLim = chargeBulkChars(
    budget,
    count,
    rawName.length + (budget.chargePerItemPadding === false ? 1 : 8),
  );
  if (preLim !== null) return err(preLim);
  const labelRes = resolveDimLabelGetter(
    xmlFirstChildTrimmedText(el, "dimIndex"),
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
export const EMPTY_FIELD_ENUMS: SvdFieldEnums = {
  read: EMPTY_ENUM_MAP,
  write: EMPTY_ENUM_MAP,
};

export const parseEnumUsage = (
  raw: string | null,
): SvdEnumUsage | null | "invalid" => {
  if (raw === null) return null;
  const folded = raw.toLowerCase();
  if (folded === "read" || folded === "write" || folded === "read-write") {
    return folded;
  }
  return "invalid";
};

export interface ResolvedEnumBlock {
  readonly usage: SvdEnumUsage;
  readonly resolved: ReadonlyMap<bigint, string>;
}

export const chargeBulkChars = (
  budget: SvdCharBudget,
  count: number,
  perItemChars: number,
): ParseFailureError<"limit"> | null => {
  const total = BigInt(count) * BigInt(perItemChars);
  const clamped =
    total > BigInt(budget.budget.maximum)
      ? budget.budget.maximum + 1
      : Number(total);
  return chargeSvdChars(budget, clamped);
};

export function* parseEnumBlockEntriesSteps(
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
    const evName = xmlFirstChildTrimmedText(evEl, "name");
    if (evName === null) continue;
    const vals = expandBinaryDontCare(xmlFirstChildTrimmedText(evEl, "value"));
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
      if ((++steps & 0x3ff) === 0) yield "step";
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
  let steps = 0;
  for (const block of blocks) {
    if ((++steps & 0x3ff) === 0) yield "step";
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
  spec: { readonly budget: SvdCharBudget; readonly periphNameLen: number },
): ParseFailureError<"limit"> | null => {
  const { budget, periphNameLen } = spec;
  const rawDerived = reg.derivedAttr.length === 0 ? null : reg.derivedAttr;
  const prefixChars = frame.clusterPath.reduce((s, p) => s + p.length + 1, 0);
  const usePadding = budget.chargePerItemPadding !== false;
  for (let i = 0; i < reg.dim.count; i += 1) {
    const regName = reg.dim.nameAt(i);
    const lim = chargeSvdChars(
      budget,
      usePadding
        ? (prefixChars + regName.length) * 3 + 16
        : periphNameLen + prefixChars + regName.length + 1,
    );
    if (lim !== null) return lim;
    const pathSegments = [...frame.clusterPath, regName];
    const displayName = pathSegments.join("_");
    const svdPath = pathSegments.join(".");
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

export function* expandScopeTemplateSteps(
  rootScope: SvdScopeTemplate,
  budget: SvdCharBudget,
  out: RawRegisterEntry[],
  periphNameLen: number = 0,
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
      const lim = instantiateRegisterTemplate(reg, frame, out, {
        budget,
        periphNameLen,
      });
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

import type { Element } from "@xmldom/xmldom";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  parseXmlDocumentWithinNodeLimit,
  xmlChildrenNamed,
  xmlFirstChildNamed,
} from "../xmlDocument.js";
import {
  DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
  DEFAULT_BITFIELD_SVD_XML_NODES,
} from "./firmwareRegisterBitfields.js";
import {
  buildResolvedSvdCatalog,
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export interface SvdBitfieldSpec {
  readonly name: string;
  readonly lsb: number;
  readonly msb: number;
  readonly ownAccess: SvdAccessMode;
  readonly access: SvdAccessMode;
  readonly enums: ReadonlyMap<bigint, string>;
}

export interface SvdRegisterBitfieldSpec {
  readonly peripheralName: string;
  readonly registerName: string;
  readonly address: bigint;
  readonly byteWidth: number;
  readonly registerAccess: SvdAccessMode;
  readonly definedMask: bigint;
  readonly fields: readonly SvdBitfieldSpec[];
}

export type SvdAddressBinding =
  | {
      readonly ambiguous: false;
      readonly spec: SvdRegisterBitfieldSpec;
      readonly byteLaneOffset: number;
    }
  | {
      readonly ambiguous: true;
      readonly registerAddress: bigint;
      readonly candidates: readonly string[];
    };

export interface ParsedSvdBitfieldCatalog {
  readonly totalRegistersParsed: number;
  readonly byAddress: ReadonlyMap<
    bigint,
    | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
    | {
        readonly ambiguous: true;
        readonly byteWidth: number;
        readonly candidates: readonly string[];
      }
  >;
  readonly unresolvedDerivedFrom: readonly string[];
}

export type SvdBitfieldParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

const HEX_RE = /^0[xX]([0-9a-fA-F]{1,16})$/u;
const BIN_0B_RE = /^0[bB]([01]{1,64})$/u;
const BIN_HASH_RE = /^#([01]{1,64})$/u;
const BIN_HASH_X_RE = /^#([01xX]{1,16})$/u;
const DEC_RE = /^([0-9]{1,19})$/u;
const BIT_RANGE_RE = /^\[([0-9]{1,2}):([0-9]{1,2})\]$/u;

const textOf = (el: Element | undefined): string | null => {
  if (el === undefined) return null;
  const t = (el.textContent ?? "").trim();
  return t.length > 0 ? t : null;
};

export const parseSvdUint = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const h = HEX_RE.exec(raw);
  if (h !== null) return BigInt(`0x${h[1]!}`);
  const b0 = BIN_0B_RE.exec(raw);
  if (b0 !== null) return BigInt(`0b${b0[1]!}`);
  const bh = BIN_HASH_RE.exec(raw);
  if (bh !== null) return BigInt(`0b${bh[1]!}`);
  const d = DEC_RE.exec(raw);
  if (d !== null) return BigInt(d[1]!);
  return null;
};

const expandBinaryDontCare = (raw: string | null): readonly bigint[] => {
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

const parseAccess = (raw: string | null): SvdAccessMode => {
  if (raw === "read-only") return "read-only";
  if (raw === "write-only" || raw === "writeOnce") return "write-only";
  if (raw === "read-write" || raw === "read-writeOnce") return "read-write";
  return null;
};

const parseByteWidth = (el: Element, fallbackBytes: number): number => {
  const sizeBits = parseSvdUint(textOf(xmlFirstChildNamed(el, "size")));
  if (sizeBits === 8n) return 1;
  if (sizeBits === 16n) return 2;
  if (sizeBits === 32n) return 4;
  if (sizeBits === 64n) return 8;
  return fallbackBytes;
};

const parseFieldBitBounds = (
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

const parseDimIndices = (
  dimIndexText: string | null,
  count: number,
): string[] => {
  if (dimIndexText !== null) {
    if (dimIndexText.includes(",")) {
      const parts = dimIndexText
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length === count) return parts;
    }
    const dash = /^([0-9]+)-([0-9]+)$/u.exec(dimIndexText);
    if (dash !== null) {
      const start = Number.parseInt(dash[1]!, 10);
      const end = Number.parseInt(dash[2]!, 10);
      if (end >= start && end - start + 1 === count) {
        return Array.from({ length: count }, (_, i) => String(start + i));
      }
    }
  }
  return Array.from({ length: count }, (_, i) => String(i));
};

const expandDimElement = (
  el: Element,
  rawName: string,
  budget: SvdCharBudget,
): Result<
  readonly { readonly name: string; readonly delta: bigint }[],
  SvdBitfieldParseError
> => {
  const dimText = textOf(xmlFirstChildNamed(el, "dim"));
  if (dimText === null) return ok([{ name: rawName, delta: 0n }]);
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
  const labels = parseDimIndices(
    textOf(xmlFirstChildNamed(el, "dimIndex")),
    count,
  );
  const out: { readonly name: string; readonly delta: bigint }[] = [];
  for (let i = 0; i < count; i += 1) {
    const lbl = labels[i]!;
    const instName = rawName.includes("%s")
      ? rawName.replace("%s", lbl)
      : count === 1
        ? rawName
        : `${rawName}${lbl}`;
    const lim = chargeSvdChars(budget, instName.length + 8);
    if (lim !== null) return err(lim);
    out.push({ name: instName, delta: BigInt(i) * incVal });
  }
  return ok(out);
};

const parseFieldEnums = (
  fEl: Element,
  budget: SvdCharBudget,
): Result<ReadonlyMap<bigint, string>, ParseFailureError<"limit">> => {
  const enums = new Map<bigint, string>();
  const enumContainer = xmlFirstChildNamed(fEl, "enumeratedValues");
  if (enumContainer === undefined) return ok(enums);
  for (const evEl of xmlChildrenNamed(enumContainer, "enumeratedValue")) {
    const evName = textOf(xmlFirstChildNamed(evEl, "name"));
    if (evName === null) continue;
    const vals = expandBinaryDontCare(
      textOf(xmlFirstChildNamed(evEl, "value")),
    );
    for (const evVal of vals) {
      const lim = chargeSvdChars(budget, evName.length + 8);
      if (lim !== null) return err(lim);
      enums.set(evVal, evName);
    }
  }
  return ok(enums);
};

const parseRegisterOwnFields = (
  rEl: Element,
  ctx: {
    readonly pName: string;
    readonly rName: string;
    readonly byteWidth: number;
    readonly inheritedAccess: SvdAccessMode;
  },
  budget: SvdCharBudget,
): Result<
  {
    readonly hasOwnFields: boolean;
    readonly fields: readonly SvdBitfieldSpec[];
  },
  SvdBitfieldParseError
> => {
  const fieldsEl = xmlFirstChildNamed(rEl, "fields");
  if (fieldsEl === undefined) {
    const lim = chargeSvdChars(
      budget,
      ctx.pName.length + ctx.rName.length + 12,
    );
    return lim === null ? ok({ hasOwnFields: false, fields: [] }) : err(lim);
  }
  const fields: SvdBitfieldSpec[] = [];
  const maxBit = ctx.byteWidth * 8;
  for (const fEl of xmlChildrenNamed(fieldsEl, "field")) {
    const fNameRaw = textOf(xmlFirstChildNamed(fEl, "name"));
    const bounds = parseFieldBitBounds(fEl, maxBit);
    if (fNameRaw === null || bounds === null) continue;
    const dimRes = expandDimElement(fEl, fNameRaw, budget);
    if (!dimRes.ok) return dimRes;
    const enumsRes = parseFieldEnums(fEl, budget);
    if (!enumsRes.ok) return enumsRes;
    const ownAcc = parseAccess(textOf(xmlFirstChildNamed(fEl, "access")));
    const width = bounds.msb - bounds.lsb + 1;
    for (const inst of dimRes.value) {
      const lsb = bounds.lsb + Number(inst.delta);
      const msb = lsb + width - 1;
      if (lsb < 0 || msb >= maxBit) continue;
      const lim = chargeSvdChars(
        budget,
        ctx.pName.length + ctx.rName.length + inst.name.length + 16,
      );
      if (lim !== null) return err(lim);
      fields.push({
        name: inst.name,
        lsb,
        msb,
        ownAccess: ownAcc,
        access: ownAcc ?? ctx.inheritedAccess,
        enums: enumsRes.value,
      });
    }
  }
  return ok({ hasOwnFields: true, fields });
};

interface ScopeWalkContext {
  readonly pName: string;
  readonly namePrefix: string;
  readonly baseOffset: bigint;
  readonly inheritedAccess: SvdAccessMode;
  readonly inheritedByteWidth: number;
  readonly out: RawRegisterEntry[];
  readonly budget: SvdCharBudget;
}

const collectScopeRegisters = (
  containerEl: Element,
  scope: ScopeWalkContext,
): SvdBitfieldParseError | null => {
  for (const rEl of xmlChildrenNamed(containerEl, "register")) {
    const rNameRaw = textOf(xmlFirstChildNamed(rEl, "name"));
    const relOff = parseSvdUint(
      textOf(xmlFirstChildNamed(rEl, "addressOffset")),
    );
    if (rNameRaw === null || relOff === null) continue;
    const dimRes = expandDimElement(rEl, rNameRaw, scope.budget);
    if (!dimRes.ok) return dimRes.error;
    const ownAcc = parseAccess(textOf(xmlFirstChildNamed(rEl, "access")));
    const effAcc = ownAcc ?? scope.inheritedAccess;
    const byteWidth = parseByteWidth(rEl, scope.inheritedByteWidth);
    const derivedAttr = (rEl.getAttribute("derivedFrom") ?? "").trim();
    const parsedFields = parseRegisterOwnFields(
      rEl,
      {
        pName: scope.pName,
        rName: rNameRaw,
        byteWidth,
        inheritedAccess: effAcc,
      },
      scope.budget,
    );
    if (!parsedFields.ok) return parsedFields.error;

    for (const inst of dimRes.value) {
      const fullName = `${scope.namePrefix}${inst.name}`;
      scope.out.push({
        regName: fullName,
        relOffset: scope.baseOffset + relOff + inst.delta,
        byteWidth,
        ownAccess: ownAcc,
        inheritedAccess: scope.inheritedAccess,
        derivedFrom:
          derivedAttr.length === 0
            ? null
            : derivedAttr.includes(".")
              ? derivedAttr
              : `${scope.namePrefix}${derivedAttr}`,
        hasOwnFields: parsedFields.value.hasOwnFields,
        ownFields: parsedFields.value.fields,
      });
    }
  }

  for (const cEl of xmlChildrenNamed(containerEl, "cluster")) {
    const cNameRaw = textOf(xmlFirstChildNamed(cEl, "name"));
    const cOff = parseSvdUint(textOf(xmlFirstChildNamed(cEl, "addressOffset")));
    if (cNameRaw === null || cOff === null) continue;
    const dimRes = expandDimElement(cEl, cNameRaw, scope.budget);
    if (!dimRes.ok) return dimRes.error;
    const cAcc =
      parseAccess(textOf(xmlFirstChildNamed(cEl, "access"))) ??
      scope.inheritedAccess;
    const cWidth = parseByteWidth(cEl, scope.inheritedByteWidth);
    for (const inst of dimRes.value) {
      const errChild = collectScopeRegisters(cEl, {
        pName: scope.pName,
        namePrefix: `${scope.namePrefix}${inst.name}_`,
        baseOffset: scope.baseOffset + cOff + inst.delta,
        inheritedAccess: cAcc,
        inheritedByteWidth: cWidth,
        out: scope.out,
        budget: scope.budget,
      });
      if (errChild !== null) return errChild;
    }
  }
  return null;
};

export const parseSvdBitfieldCatalog = (options: {
  readonly svdXml: string;
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}): Result<ParsedSvdBitfieldCatalog, SvdBitfieldParseError> => {
  const docRes = parseXmlDocumentWithinNodeLimit(options.svdXml, {
    maximumNodes: options.maxXmlNodes ?? DEFAULT_BITFIELD_SVD_XML_NODES,
    lineEndings: "normalize",
  });
  if (!docRes.ok) {
    const f = docRes.error;
    return "kind" in f && f.kind === "node-limit"
      ? err(
          decodeLimit(
            "cmsis-svd",
            `svd_xml exceeded max_svd_xml_nodes (${String(f.maximum)}).`,
            { name: "max_svd_xml_nodes", maximum: f.maximum },
          ),
        )
      : err(f);
  }
  const root = docRes.value.documentElement;
  if (root === null || root.localName !== "device") {
    return err(
      malformedInput("cmsis-svd", "CMSIS-SVD root element must be <device>."),
    );
  }
  const peripheralsEl = xmlFirstChildNamed(root, "peripherals");
  if (peripheralsEl === undefined) {
    return ok({
      totalRegistersParsed: 0,
      byAddress: new Map(),
      unresolvedDerivedFrom: [],
    });
  }

  const deviceAccess = parseAccess(textOf(xmlFirstChildNamed(root, "access")));
  const deviceByteWidth = parseByteWidth(root, 4);
  const budget: SvdCharBudget = {
    maxExpandedChars:
      options.maxExpandedChars ?? DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
    usedChars: 0,
  };
  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];

  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pNameRaw = textOf(xmlFirstChildNamed(pEl, "name"));
    const baseVal = parseSvdUint(
      textOf(xmlFirstChildNamed(pEl, "baseAddress")),
    );
    if (pNameRaw === null || baseVal === null) continue;
    const pDim = expandDimElement(pEl, pNameRaw, budget);
    if (!pDim.ok) return pDim;
    const pAccess =
      parseAccess(textOf(xmlFirstChildNamed(pEl, "access"))) ?? deviceAccess;
    const pWidth = parseByteWidth(pEl, deviceByteWidth);
    const regsEl = xmlFirstChildNamed(pEl, "registers");
    const ownRegs: RawRegisterEntry[] = [];
    if (regsEl !== undefined) {
      const walkErr = collectScopeRegisters(regsEl, {
        pName: pNameRaw,
        namePrefix: "",
        baseOffset: 0n,
        inheritedAccess: pAccess,
        inheritedByteWidth: pWidth,
        out: ownRegs,
        budget,
      });
      if (walkErr !== null) return err(walkErr);
    }
    const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
    for (const inst of pDim.value) {
      const pLim = chargeSvdChars(budget, inst.name.length + 16);
      if (pLim !== null) return err(pLim);
      const entry: RawPeriph = {
        name: inst.name,
        base: baseVal + inst.delta,
        derivedFrom: derivedAttr.length > 0 ? derivedAttr : null,
        ownRegisters: ownRegs,
      };
      rawByName.set(inst.name, entry);
      rawList.push(entry);
    }
  }

  return buildResolvedSvdCatalog(rawList, rawByName, budget);
};

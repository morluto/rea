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

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export interface SvdBitfieldSpec {
  readonly name: string;
  readonly lsb: number;
  readonly msb: number;
  readonly access: SvdAccessMode;
  readonly enums: ReadonlyMap<number, string>;
}

export interface SvdRegisterBitfieldSpec {
  readonly peripheralName: string;
  readonly registerName: string;
  readonly address: bigint;
  readonly registerAccess: SvdAccessMode;
  readonly definedMask: number;
  readonly fields: readonly SvdBitfieldSpec[];
}

export interface ParsedSvdBitfieldCatalog {
  readonly totalRegistersParsed: number;
  readonly byAddress: ReadonlyMap<
    bigint,
    | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
    | { readonly ambiguous: true; readonly candidates: readonly string[] }
  >;
}

export type SvdBitfieldParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

const HEX_RE = /^0x([0-9a-fA-F]{1,16})$/u;
const DEC_RE = /^([0-9]{1,15})$/u;
const BIT_RANGE_RE = /^\[([0-9]{1,2}):([0-9]{1,2})\]$/u;

const textOf = (el: Element | undefined): string | null => {
  if (el === undefined) return null;
  const t = (el.textContent ?? "").trim();
  return t.length > 0 ? t : null;
};

const parseUint = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  const h = HEX_RE.exec(raw);
  if (h !== null) return BigInt(`0x${h[1]!}`);
  const d = DEC_RE.exec(raw);
  if (d !== null) return BigInt(d[1]!);
  return null;
};

const parseAccess = (raw: string | null): SvdAccessMode => {
  if (raw === "read-only") return "read-only";
  if (raw === "write-only") return "write-only";
  if (raw === "read-write" || raw === "read-writeOnce") return "read-write";
  return null;
};

const parseFieldBitBounds = (
  fieldEl: Element,
): { readonly lsb: number; readonly msb: number } | null => {
  const bitOffsetText = textOf(xmlFirstChildNamed(fieldEl, "bitOffset"));
  const bitWidthText = textOf(xmlFirstChildNamed(fieldEl, "bitWidth"));
  if (bitOffsetText !== null) {
    const off = parseUint(bitOffsetText);
    const width = bitWidthText !== null ? parseUint(bitWidthText) : 1n;
    if (off !== null && width !== null && width >= 1n && off + width <= 32n) {
      return { lsb: Number(off), msb: Number(off + width - 1n) };
    }
  }
  const lsb = parseUint(textOf(xmlFirstChildNamed(fieldEl, "lsb")));
  const msb = parseUint(textOf(xmlFirstChildNamed(fieldEl, "msb")));
  if (lsb !== null && msb !== null && lsb <= msb && msb < 32n) {
    return { lsb: Number(lsb), msb: Number(msb) };
  }
  const rangeText = textOf(xmlFirstChildNamed(fieldEl, "bitRange"));
  const m = rangeText === null ? null : BIT_RANGE_RE.exec(rangeText);
  if (m !== null) {
    const hi = Number.parseInt(m[1]!, 10);
    const lo = Number.parseInt(m[2]!, 10);
    if (lo <= hi && hi < 32) return { lsb: lo, msb: hi };
  }
  return null;
};

const maskRange32 = (lsb: number, msb: number): number => {
  const width = msb - lsb + 1;
  return width >= 32 ? 0xffff_ffff : (((1 << width) - 1) << lsb) >>> 0;
};

interface CharBudget {
  readonly maxExpandedChars: number;
  usedChars: number;
}

const chargeChars = (
  budget: CharBudget,
  delta: number,
): ParseFailureError<"limit"> | null => {
  const next = budget.usedChars + delta;
  if (next > budget.maxExpandedChars) {
    return decodeLimit(
      "cmsis-svd",
      `CMSIS-SVD bitfield metadata exceeded max_svd_expanded_chars (${String(budget.maxExpandedChars)}).`,
      {
        name: "max_svd_expanded_chars",
        maximum: budget.maxExpandedChars,
        required: next,
      },
    );
  }
  budget.usedChars = next;
  return null;
};

interface RawRegisterEntry {
  readonly regName: string;
  readonly relOffset: bigint;
  readonly regAccess: SvdAccessMode;
  readonly definedMask: number;
  readonly fields: readonly SvdBitfieldSpec[];
}

interface RawPeriph {
  readonly name: string;
  readonly base: bigint;
  readonly derivedFrom: string | null;
  readonly ownRegisters: readonly RawRegisterEntry[];
}

const parseFieldEnums = (
  fEl: Element,
  budget: CharBudget,
): Result<ReadonlyMap<number, string>, ParseFailureError<"limit">> => {
  const enums = new Map<number, string>();
  const enumContainer = xmlFirstChildNamed(fEl, "enumeratedValues");
  if (enumContainer === undefined) return ok(enums);
  for (const evEl of xmlChildrenNamed(enumContainer, "enumeratedValue")) {
    const evName = textOf(xmlFirstChildNamed(evEl, "name"));
    const evVal = parseUint(textOf(xmlFirstChildNamed(evEl, "value")));
    if (evName !== null && evVal !== null && evVal <= 0xffff_ffffn) {
      const lim = chargeChars(budget, evName.length + 8);
      if (lim !== null) return err(lim);
      enums.set(Number(evVal), evName);
    }
  }
  return ok(enums);
};

const parseRegisterFields = (
  rEl: Element,
  ctx: {
    readonly pName: string;
    readonly rName: string;
    readonly rAccess: SvdAccessMode;
  },
  budget: CharBudget,
): Result<
  { readonly fields: readonly SvdBitfieldSpec[]; readonly definedMask: number },
  ParseFailureError<"limit">
> => {
  const fieldsEl = xmlFirstChildNamed(rEl, "fields");
  if (fieldsEl === undefined) {
    const lim = chargeChars(budget, ctx.pName.length + ctx.rName.length + 12);
    return lim === null ? ok({ fields: [], definedMask: 0 }) : err(lim);
  }
  const fields: SvdBitfieldSpec[] = [];
  let definedMask = 0;
  for (const fEl of xmlChildrenNamed(fieldsEl, "field")) {
    const fName = textOf(xmlFirstChildNamed(fEl, "name"));
    const bounds = parseFieldBitBounds(fEl);
    if (fName === null || bounds === null) continue;
    const enumsRes = parseFieldEnums(fEl, budget);
    if (!enumsRes.ok) return enumsRes;
    const lim = chargeChars(
      budget,
      ctx.pName.length + ctx.rName.length + fName.length + 16,
    );
    if (lim !== null) return err(lim);
    definedMask = (definedMask | maskRange32(bounds.lsb, bounds.msb)) >>> 0;
    fields.push({
      name: fName,
      lsb: bounds.lsb,
      msb: bounds.msb,
      access:
        parseAccess(textOf(xmlFirstChildNamed(fEl, "access"))) ?? ctx.rAccess,
      enums: enumsRes.value,
    });
  }
  fields.sort((a, b) => a.lsb - b.lsb);
  return ok({ fields, definedMask });
};

const parsePeripheralRegisters = (
  pEl: Element,
  pName: string,
  budget: CharBudget,
): Result<readonly RawRegisterEntry[], ParseFailureError<"limit">> => {
  const regsEl = xmlFirstChildNamed(pEl, "registers");
  if (regsEl === undefined) return ok([]);
  const pAccess = parseAccess(textOf(xmlFirstChildNamed(pEl, "access")));
  const ownRegs: RawRegisterEntry[] = [];
  for (const rEl of xmlChildrenNamed(regsEl, "register")) {
    const rName = textOf(xmlFirstChildNamed(rEl, "name"));
    const relOff = parseUint(textOf(xmlFirstChildNamed(rEl, "addressOffset")));
    if (rName === null || relOff === null) continue;
    const rAccess =
      parseAccess(textOf(xmlFirstChildNamed(rEl, "access"))) ?? pAccess;
    const parsedFields = parseRegisterFields(
      rEl,
      { pName, rName, rAccess },
      budget,
    );
    if (!parsedFields.ok) return parsedFields;
    ownRegs.push({
      regName: rName,
      relOffset: relOff,
      regAccess: rAccess,
      definedMask: parsedFields.value.definedMask,
      fields: parsedFields.value.fields,
    });
  }
  return ok(ownRegs);
};

type RawAddrEntry =
  | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
  | { readonly ambiguous: true; readonly candidateSet: Set<string> };

const insertRegisterIntoAddressMap = (
  rawByAddress: Map<bigint, RawAddrEntry>,
  p: RawPeriph,
  r: RawRegisterEntry,
  budget: CharBudget,
): ParseFailureError<"limit"> | null => {
  const addr = p.base + r.relOffset;
  const label = `${p.name}.${r.regName}`;
  const prev = rawByAddress.get(addr);
  if (prev === undefined) {
    rawByAddress.set(addr, {
      ambiguous: false,
      spec: {
        peripheralName: p.name,
        registerName: r.regName,
        address: addr,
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
    const lim = chargeChars(budget, prevLabel.length + label.length + 4);
    if (lim !== null) return lim;
    rawByAddress.set(addr, {
      ambiguous: true,
      candidateSet: new Set([prevLabel, label]),
    });
    return null;
  }
  if (!prev.candidateSet.has(label)) {
    const lim = chargeChars(budget, label.length + 2);
    if (lim !== null) return lim;
    prev.candidateSet.add(label);
  }
  return null;
};

const finalizeSvdAddressMap = (
  rawByAddress: ReadonlyMap<bigint, RawAddrEntry>,
): ParsedSvdBitfieldCatalog["byAddress"] => {
  const byAddress = new Map<
    bigint,
    | { readonly ambiguous: false; readonly spec: SvdRegisterBitfieldSpec }
    | { readonly ambiguous: true; readonly candidates: readonly string[] }
  >();
  for (const [addr, entry] of rawByAddress) {
    byAddress.set(
      addr,
      entry.ambiguous
        ? {
            ambiguous: true,
            candidates: [...entry.candidateSet].sort((a, b) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          }
        : entry,
    );
  }
  return byAddress;
};

const resolvePeripheralRegisters = (
  p: RawPeriph,
  rawByName: ReadonlyMap<string, RawPeriph>,
  budget: CharBudget,
): Result<
  ReadonlyMap<bigint, RawRegisterEntry>,
  ParseFailureError<"limit">
> => {
  const chain: RawPeriph[] = [];
  const seen = new Set<string>();
  let cur: RawPeriph | undefined = p;
  while (cur !== undefined && !seen.has(cur.name)) {
    chain.push(cur);
    seen.add(cur.name);
    cur = cur.derivedFrom !== null ? rawByName.get(cur.derivedFrom) : undefined;
  }
  const merged = new Map<bigint, RawRegisterEntry>();
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    for (const r of chain[i]!.ownRegisters) {
      if (i < chain.length - 1) {
        const lim = chargeChars(budget, p.name.length + r.regName.length + 16);
        if (lim !== null) return err(lim);
      }
      merged.set(r.relOffset, r);
    }
  }
  return ok(merged);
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
    return ok({ totalRegistersParsed: 0, byAddress: new Map() });
  }

  const budget: CharBudget = {
    maxExpandedChars:
      options.maxExpandedChars ?? DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
    usedChars: 0,
  };
  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];

  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pName = textOf(xmlFirstChildNamed(pEl, "name"));
    const baseVal = parseUint(textOf(xmlFirstChildNamed(pEl, "baseAddress")));
    if (pName === null || baseVal === null) continue;
    const ownRegs = parsePeripheralRegisters(pEl, pName, budget);
    if (!ownRegs.ok) return ownRegs;
    const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
    const entry: RawPeriph = {
      name: pName,
      base: baseVal,
      derivedFrom: derivedAttr.length > 0 ? derivedAttr : null,
      ownRegisters: ownRegs.value,
    };
    rawByName.set(pName, entry);
    rawList.push(entry);
  }

  const rawByAddress = new Map<bigint, RawAddrEntry>();
  // not-an-allowance: count of parsed SVD register descriptors
  let totalRegistersParsed = 0;
  for (const p of rawList) {
    const merged = resolvePeripheralRegisters(p, rawByName, budget);
    if (!merged.ok) return merged;
    for (const r of merged.value.values()) {
      totalRegistersParsed += 1;
      const lim = insertRegisterIntoAddressMap(rawByAddress, p, r, budget);
      if (lim !== null) return err(lim);
    }
  }

  return ok({
    totalRegistersParsed,
    byAddress: finalizeSvdAddressMap(rawByAddress),
  });
};

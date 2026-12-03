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
import {
  expandBinaryDontCare,
  parseSvdAccess,
  parseSvdUint,
} from "./firmwareSvdValueParsers.js";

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

const BIT_RANGE_RE = /^\[([0-9]{1,2}):([0-9]{1,2})\]$/u;

const textOf = (el: Element | undefined): string | null => {
  if (el === undefined) return null;
  const t = (el.textContent ?? "").trim();
  return t.length > 0 ? t : null;
};

const parseExplicitByteWidth = (el: Element): number | null => {
  const sizeBits = parseSvdUint(textOf(xmlFirstChildNamed(el, "size")));
  if (sizeBits === 8n) return 1;
  if (sizeBits === 16n) return 2;
  if (sizeBits === 32n) return 4;
  if (sizeBits === 64n) return 8;
  return null;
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
  const labelRes = resolveDimLabelGetter(
    textOf(xmlFirstChildNamed(el, "dimIndex")),
    count,
    budget,
  );
  if (!labelRes.ok) return labelRes;
  const labelAt = labelRes.value;
  const out: { readonly name: string; readonly delta: bigint }[] = [];
  for (let i = 0; i < count; i += 1) {
    const lbl = labelAt(i);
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
    const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(fEl, "access")));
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

const collectOneRegisterEl = (
  rEl: Element,
  scope: ScopeWalkContext,
): SvdBitfieldParseError | null => {
  const rNameRaw = textOf(xmlFirstChildNamed(rEl, "name"));
  const relOff = parseSvdUint(textOf(xmlFirstChildNamed(rEl, "addressOffset")));
  if (rNameRaw === null || relOff === null) return null;
  const dimRes = expandDimElement(rEl, rNameRaw, scope.budget);
  if (!dimRes.ok) return dimRes.error;
  const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(rEl, "access")));
  const effAcc = ownAcc ?? scope.inheritedAccess;
  const ownByteWidth = parseExplicitByteWidth(rEl);
  const derivedAttr = (rEl.getAttribute("derivedFrom") ?? "").trim();
  const fieldMaxByteWidth =
    ownByteWidth ?? (derivedAttr.length > 0 ? 8 : scope.inheritedByteWidth);
  const parsedFields = parseRegisterOwnFields(
    rEl,
    {
      pName: scope.pName,
      rName: rNameRaw,
      byteWidth: fieldMaxByteWidth,
      inheritedAccess: effAcc,
    },
    scope.budget,
  );
  if (!parsedFields.ok) return parsedFields.error;
  const resolvedDerived =
    derivedAttr.length === 0
      ? null
      : derivedAttr.includes(".")
        ? derivedAttr
        : `${scope.namePrefix}${derivedAttr}`;

  for (const inst of dimRes.value) {
    const fullName = `${scope.namePrefix}${inst.name}`;
    const instLim = chargeSvdChars(scope.budget, fullName.length + 8);
    if (instLim !== null) return instLim;
    scope.out.push({
      regName: fullName,
      relOffset: scope.baseOffset + relOff + inst.delta,
      ownByteWidth,
      inheritedByteWidth: scope.inheritedByteWidth,
      ownAccess: ownAcc,
      inheritedAccess: scope.inheritedAccess,
      derivedFrom: resolvedDerived,
      hasOwnFields: parsedFields.value.hasOwnFields,
      ownFields: parsedFields.value.fields,
    });
  }
  return null;
};

const collectScopeRegisters = (
  containerEl: Element,
  scope: ScopeWalkContext,
): SvdBitfieldParseError | null => {
  for (const rEl of xmlChildrenNamed(containerEl, "register")) {
    const errReg = collectOneRegisterEl(rEl, scope);
    if (errReg !== null) return errReg;
  }
  for (const cEl of xmlChildrenNamed(containerEl, "cluster")) {
    const cNameRaw = textOf(xmlFirstChildNamed(cEl, "name"));
    const cOff = parseSvdUint(textOf(xmlFirstChildNamed(cEl, "addressOffset")));
    if (cNameRaw === null || cOff === null) continue;
    const dimRes = expandDimElement(cEl, cNameRaw, scope.budget);
    if (!dimRes.ok) return dimRes.error;
    const cAcc =
      parseSvdAccess(textOf(xmlFirstChildNamed(cEl, "access"))) ??
      scope.inheritedAccess;
    const cWidth = parseExplicitByteWidth(cEl) ?? scope.inheritedByteWidth;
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

const collectPeripheralEl = (
  pEl: Element,
  defaults: {
    readonly deviceAccess: SvdAccessMode;
    readonly deviceByteWidth: number;
    readonly budget: SvdCharBudget;
  },
  out: {
    readonly rawByName: Map<string, RawPeriph>;
    readonly rawList: RawPeriph[];
  },
): SvdBitfieldParseError | null => {
  const pNameRaw = textOf(xmlFirstChildNamed(pEl, "name"));
  const baseVal = parseSvdUint(textOf(xmlFirstChildNamed(pEl, "baseAddress")));
  if (pNameRaw === null || baseVal === null) return null;
  const pDim = expandDimElement(pEl, pNameRaw, defaults.budget);
  if (!pDim.ok) return pDim.error;
  const pAccess =
    parseSvdAccess(textOf(xmlFirstChildNamed(pEl, "access"))) ??
    defaults.deviceAccess;
  const pWidth = parseExplicitByteWidth(pEl) ?? defaults.deviceByteWidth;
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
      budget: defaults.budget,
    });
    if (walkErr !== null) return walkErr;
  }
  const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
  const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
  for (const inst of pDim.value) {
    const pLim = chargeSvdChars(defaults.budget, inst.name.length + 16);
    if (pLim !== null) return pLim;
    const entry: RawPeriph = {
      name: inst.name,
      base: baseVal + inst.delta,
      derivedFrom,
      ownRegisters: ownRegs,
    };
    out.rawByName.set(inst.name, entry);
    out.rawList.push(entry);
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

  const defaults = {
    deviceAccess: parseSvdAccess(textOf(xmlFirstChildNamed(root, "access"))),
    deviceByteWidth: parseExplicitByteWidth(root) ?? 4,
    budget: {
      maxExpandedChars:
        options.maxExpandedChars ?? DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
      usedChars: 0,
    },
  };
  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];
  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pErr = collectPeripheralEl(pEl, defaults, { rawByName, rawList });
    if (pErr !== null) return err(pErr);
  }
  return buildResolvedSvdCatalog(rawList, rawByName, defaults.budget);
};

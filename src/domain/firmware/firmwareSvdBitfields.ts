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
  DEFAULT_BITFIELD_SVD_XML_BYTES,
  DEFAULT_BITFIELD_SVD_XML_NODES,
  MAX_BITFIELD_SVD_XML_BYTES,
} from "./firmwareRegisterBitfields.js";
import {
  buildResolvedSvdCatalogSteps,
  chargeSvdChars,
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import {
  chargeBulkChars,
  parseDimSpec,
  parseExplicitByteWidth,
  parseRegisterOwnFieldsSteps,
  parseSvdAccess,
  parseSvdUint,
  textOf,
  type SvdDimSpec,
} from "./firmwareSvdValueParsers.js";

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export interface SvdFieldEnums {
  readonly read: ReadonlyMap<bigint, string>;
  readonly write: ReadonlyMap<bigint, string>;
}

export interface SvdBitfieldSpec {
  readonly name: string;
  readonly lsb: number;
  readonly msb: number;
  readonly ownAccess: SvdAccessMode;
  readonly access: SvdAccessMode;
  readonly enums: SvdFieldEnums;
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

interface SvdRegisterTemplate {
  readonly dim: SvdDimSpec;
  readonly relOff: bigint;
  readonly ownByteWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly derivedAttr: string;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
}

interface SvdClusterTemplate {
  readonly rawName: string;
  readonly dim: SvdDimSpec;
  readonly cOff: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownByteWidth: number | null;
  readonly scope: SvdScopeTemplate;
}

interface SvdScopeTemplate {
  readonly registers: readonly SvdRegisterTemplate[];
  readonly clusters: readonly SvdClusterTemplate[];
}

function* parseScopeTemplateSteps(
  containerEl: Element,
  defaults: {
    readonly pName: string;
    readonly inheritedAccess: SvdAccessMode;
    readonly inheritedByteWidth: number;
    readonly budget: SvdCharBudget;
  },
): Generator<"step", Result<SvdScopeTemplate, SvdBitfieldParseError>, void> {
  const registers: SvdRegisterTemplate[] = [];
  let steps = 0;
  for (const rEl of xmlChildrenNamed(containerEl, "register")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const rNameRaw = textOf(xmlFirstChildNamed(rEl, "name"));
    const relOff = parseSvdUint(
      textOf(xmlFirstChildNamed(rEl, "addressOffset")),
    );
    if (rNameRaw === null || relOff === null) continue;
    const dimRes = parseDimSpec(rEl, rNameRaw, defaults.budget);
    if (!dimRes.ok) return dimRes;
    const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(rEl, "access")));
    const ownByteWidth = parseExplicitByteWidth(rEl);
    const derivedAttr = (rEl.getAttribute("derivedFrom") ?? "").trim();
    const parsedFields = yield* parseRegisterOwnFieldsSteps(
      rEl,
      {
        pName: defaults.pName,
        rName: rNameRaw,
        byteWidth:
          ownByteWidth ??
          (derivedAttr.length > 0 ? 8 : defaults.inheritedByteWidth),
        inheritedAccess: ownAcc ?? defaults.inheritedAccess,
      },
      defaults.budget,
    );
    if (!parsedFields.ok) return parsedFields;
    registers.push({
      dim: dimRes.value,
      relOff,
      ownByteWidth,
      ownAccess: ownAcc,
      derivedAttr,
      hasOwnFields: parsedFields.value.hasOwnFields,
      ownFields: parsedFields.value.fields,
    });
  }
  const clusters: SvdClusterTemplate[] = [];
  for (const cEl of xmlChildrenNamed(containerEl, "cluster")) {
    steps += 1;
    if ((steps & 0x1ff) === 0) yield "step";
    const cNameRaw = textOf(xmlFirstChildNamed(cEl, "name"));
    const cOff = parseSvdUint(textOf(xmlFirstChildNamed(cEl, "addressOffset")));
    if (cNameRaw === null || cOff === null) continue;
    const dimRes = parseDimSpec(cEl, cNameRaw, defaults.budget);
    if (!dimRes.ok) return dimRes;
    const ownAccess = parseSvdAccess(textOf(xmlFirstChildNamed(cEl, "access")));
    const ownByteWidth = parseExplicitByteWidth(cEl);
    const childScope = yield* parseScopeTemplateSteps(cEl, {
      pName: defaults.pName,
      inheritedAccess: ownAccess ?? defaults.inheritedAccess,
      inheritedByteWidth: ownByteWidth ?? defaults.inheritedByteWidth,
      budget: defaults.budget,
    });
    if (!childScope.ok) return childScope;
    clusters.push({
      rawName: cNameRaw,
      dim: dimRes.value,
      cOff,
      ownAccess,
      ownByteWidth,
      scope: childScope.value,
    });
  }
  return ok({ registers, clusters });
}

interface ScopeFrame {
  readonly scope: SvdScopeTemplate;
  readonly namePrefix: string;
  readonly baseOffset: bigint;
  readonly inheritedAccess: SvdAccessMode;
  readonly inheritedByteWidth: number;
}

const instantiateRegisterTemplate = (
  reg: SvdRegisterTemplate,
  frame: ScopeFrame,
  out: RawRegisterEntry[],
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const resolvedDerived =
    reg.derivedAttr.length === 0
      ? null
      : reg.derivedAttr.includes(".")
        ? reg.derivedAttr
        : `${frame.namePrefix}${reg.derivedAttr}`;
  for (let i = 0; i < reg.dim.count; i += 1) {
    const fullName = `${frame.namePrefix}${reg.dim.nameAt(i)}`;
    const lim = chargeSvdChars(budget, fullName.length + 8);
    if (lim !== null) return lim;
    out.push({
      regName: fullName,
      relOffset: frame.baseOffset + reg.relOff + BigInt(i) * reg.dim.increment,
      ownByteWidth: reg.ownByteWidth,
      inheritedByteWidth: frame.inheritedByteWidth,
      ownAccess: reg.ownAccess,
      inheritedAccess: frame.inheritedAccess,
      derivedFrom: resolvedDerived,
      hasOwnFields: reg.hasOwnFields,
      ownFields: reg.ownFields,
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
  if (cl.scope.registers.length === 0 && cl.scope.clusters.length === 0) {
    return chargeBulkChars(
      budget,
      cl.dim.count,
      frame.namePrefix.length + cl.rawName.length + 17,
    );
  }
  const cAcc = cl.ownAccess ?? frame.inheritedAccess;
  const cWidth = cl.ownByteWidth ?? frame.inheritedByteWidth;
  for (let i = cl.dim.count - 1; i >= 0; i -= 1) {
    const nextPrefix = `${frame.namePrefix}${cl.dim.nameAt(i)}_`;
    const visitLim = chargeSvdChars(budget, nextPrefix.length + 16);
    if (visitLim !== null) return visitLim;
    stack.push({
      scope: cl.scope,
      namePrefix: nextPrefix,
      baseOffset: frame.baseOffset + cl.cOff + BigInt(i) * cl.dim.increment,
      inheritedAccess: cAcc,
      inheritedByteWidth: cWidth,
    });
  }
  return null;
};

function* expandScopeTemplateSteps(
  rootScope: SvdScopeTemplate,
  defaults: {
    readonly inheritedAccess: SvdAccessMode;
    readonly inheritedByteWidth: number;
    readonly budget: SvdCharBudget;
  },
  out: RawRegisterEntry[],
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const stack: ScopeFrame[] = [
    {
      scope: rootScope,
      namePrefix: "",
      baseOffset: 0n,
      inheritedAccess: defaults.inheritedAccess,
      inheritedByteWidth: defaults.inheritedByteWidth,
    },
  ];
  let steps = 0;
  while (stack.length > 0) {
    steps += 1;
    if ((steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const reg of frame.scope.registers) {
      steps += reg.dim.count;
      if (steps >= 0x400) {
        steps &= 0x3ff;
        yield "step";
      }
      const lim = instantiateRegisterTemplate(reg, frame, out, defaults.budget);
      if (lim !== null) return lim;
    }
    for (let c = frame.scope.clusters.length - 1; c >= 0; c -= 1) {
      const cl = frame.scope.clusters[c]!;
      steps += cl.dim.count;
      if (steps >= 0x400) {
        steps &= 0x3ff;
        yield "step";
      }
      const clLim = pushClusterInstances(cl, frame, stack, defaults.budget);
      if (clLim !== null) return clLim;
    }
  }
  return null;
}

function* collectPeripheralSteps(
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
): Generator<"step", SvdBitfieldParseError | null, void> {
  const pNameRaw = textOf(xmlFirstChildNamed(pEl, "name"));
  const baseVal = parseSvdUint(textOf(xmlFirstChildNamed(pEl, "baseAddress")));
  if (pNameRaw === null || baseVal === null) return null;
  const pDim = parseDimSpec(pEl, pNameRaw, defaults.budget);
  if (!pDim.ok) return pDim.error;
  const pAccess =
    parseSvdAccess(textOf(xmlFirstChildNamed(pEl, "access"))) ??
    defaults.deviceAccess;
  const pWidth = parseExplicitByteWidth(pEl) ?? defaults.deviceByteWidth;
  const regsEl = xmlFirstChildNamed(pEl, "registers");
  const ownRegs: RawRegisterEntry[] = [];
  if (regsEl !== undefined) {
    const tplRes = yield* parseScopeTemplateSteps(regsEl, {
      pName: pNameRaw,
      inheritedAccess: pAccess,
      inheritedByteWidth: pWidth,
      budget: defaults.budget,
    });
    if (!tplRes.ok) return tplRes.error;
    const expandErr = yield* expandScopeTemplateSteps(
      tplRes.value,
      {
        inheritedAccess: pAccess,
        inheritedByteWidth: pWidth,
        budget: defaults.budget,
      },
      ownRegs,
    );
    if (expandErr !== null) return expandErr;
  }
  const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
  const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
  for (let i = 0; i < pDim.value.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const instName = pDim.value.nameAt(i);
    const pLim = chargeSvdChars(defaults.budget, instName.length + 16);
    if (pLim !== null) return pLim;
    const entry: RawPeriph = {
      name: instName,
      base: baseVal + BigInt(i) * pDim.value.increment,
      derivedFrom,
      ownRegisters: ownRegs,
    };
    out.rawByName.set(instName, entry);
    out.rawList.push(entry);
  }
  return null;
}

export function* parseSvdBitfieldCatalogSteps(options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}): Generator<
  "step",
  Result<ParsedSvdBitfieldCatalog, SvdBitfieldParseError>,
  void
> {
  const maxXmlBytes = options.maxXmlBytes ?? DEFAULT_BITFIELD_SVD_XML_BYTES;
  const scanCap = Math.max(maxXmlBytes, MAX_BITFIELD_SVD_XML_BYTES);
  if (options.svdXml.length > scanCap) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml (at least ${String(options.svdXml.length)} UTF-8 bytes) exceeded max_svd_xml_bytes (${String(maxXmlBytes)}).`,
        {
          name: "max_svd_xml_bytes",
          maximum: maxXmlBytes,
          required: options.svdXml.length,
        },
      ),
    );
  }
  const xmlBytes = Buffer.byteLength(options.svdXml, "utf8");
  if (xmlBytes > maxXmlBytes) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml (${String(xmlBytes)} UTF-8 bytes) exceeded max_svd_xml_bytes (${String(maxXmlBytes)}).`,
        {
          name: "max_svd_xml_bytes",
          maximum: maxXmlBytes,
          required: xmlBytes,
        },
      ),
    );
  }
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
  yield "step";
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
    const pErr = yield* collectPeripheralSteps(pEl, defaults, {
      rawByName,
      rawList,
    });
    if (pErr !== null) return err(pErr);
  }
  return yield* buildResolvedSvdCatalogSteps(
    rawList,
    rawByName,
    defaults.budget,
  );
}

export const parseSvdBitfieldCatalog = (options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}): Result<ParsedSvdBitfieldCatalog, SvdBitfieldParseError> => {
  const gen = parseSvdBitfieldCatalogSteps(options);
  while (true) {
    const next = gen.next();
    if (next.done) return next.value;
  }
};

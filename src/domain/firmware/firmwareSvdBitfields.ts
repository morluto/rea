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
import type { SvdFieldItem } from "./firmwareSvdFieldResolve.js";
import {
  parseRegisterOwnFieldsSteps,
  regLookupKey,
} from "./firmwareSvdFieldXml.js";
import {
  chargeBulkChars,
  parseDimSpec,
  parseExplicitBitWidth,
  parseSvdAccess,
  parseSvdUint,
  textOf,
  type SvdDimSpec,
} from "./firmwareSvdValueParsers.js";

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export type SvdEnumUsage = "read" | "write" | "read-write";

export interface SvdRawEnumBlock {
  readonly name: string | null;
  readonly usage: SvdEnumUsage | null;
  readonly derivedFrom: string | null;
  readonly ownEntries: ReadonlyMap<bigint, string>;
}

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
  readonly rawEnumBlocks?: readonly SvdRawEnumBlock[];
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
  readonly ownBitWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly derivedAttr: string;
  readonly hasOwnFields: boolean;
  readonly ownFields: readonly SvdBitfieldSpec[];
  readonly ownFieldItems?: readonly SvdFieldItem[];
}

interface SvdClusterTemplate {
  readonly rawName: string;
  readonly dim: SvdDimSpec;
  readonly cOff: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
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
    const ownBitRes = parseExplicitBitWidth(
      rEl,
      `${defaults.pName}.${rNameRaw}`,
    );
    if (!ownBitRes.ok) return ownBitRes;
    const derivedAttr = (rEl.getAttribute("derivedFrom") ?? "").trim();
    const parsedFields = yield* parseRegisterOwnFieldsSteps(
      rEl,
      {
        pName: defaults.pName,
        rName: rNameRaw,
        maxBitWidth: ownBitRes.value ?? 64,
      },
      defaults.budget,
    );
    if (!parsedFields.ok) return parsedFields;
    registers.push({
      dim: dimRes.value,
      relOff,
      ownBitWidth: ownBitRes.value,
      ownAccess: ownAcc,
      derivedAttr,
      hasOwnFields: parsedFields.value.hasOwnFields,
      ownFields: parsedFields.value.fields,
      ...(parsedFields.value.fieldItems === undefined
        ? {}
        : { ownFieldItems: parsedFields.value.fieldItems }),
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
    const ownBitRes = parseExplicitBitWidth(
      cEl,
      `${defaults.pName}.${cNameRaw}`,
    );
    if (!ownBitRes.ok) return ownBitRes;
    const childScope = yield* parseScopeTemplateSteps(cEl, defaults);
    if (!childScope.ok) return childScope;
    clusters.push({
      rawName: cNameRaw,
      dim: dimRes.value,
      cOff,
      ownAccess,
      ownBitWidth: ownBitRes.value,
      scope: childScope.value,
    });
  }
  return ok({ registers, clusters });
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
  budget: SvdCharBudget,
): ParseFailureError<"limit"> | null => {
  const rawDerived = reg.derivedAttr.length === 0 ? null : reg.derivedAttr;
  for (let i = 0; i < reg.dim.count; i += 1) {
    const pathSegments = [...frame.clusterPath, reg.dim.nameAt(i)];
    const displayName = pathSegments.join("_");
    const svdPath = pathSegments.join(".");
    const lim = chargeSvdChars(budget, displayName.length + 12);
    if (lim !== null) return lim;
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

function* expandScopeTemplateSteps(
  rootScope: SvdScopeTemplate,
  budget: SvdCharBudget,
  out: RawRegisterEntry[],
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
    steps += 1;
    if ((steps & 0x3ff) === 0) yield "step";
    const frame = stack.pop()!;
    for (const reg of frame.scope.registers) {
      steps += reg.dim.count;
      if (steps >= 0x400) {
        steps &= 0x3ff;
        yield "step";
      }
      const lim = instantiateRegisterTemplate(reg, frame, out, budget);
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

function* collectPeripheralSteps(
  pEl: Element,
  budget: SvdCharBudget,
  out: {
    readonly rawByName: Map<string, RawPeriph>;
    readonly rawList: RawPeriph[];
  },
): Generator<"step", SvdBitfieldParseError | null, void> {
  const pNameRaw = textOf(xmlFirstChildNamed(pEl, "name"));
  const baseVal = parseSvdUint(textOf(xmlFirstChildNamed(pEl, "baseAddress")));
  if (pNameRaw === null || baseVal === null) return null;
  const pDim = parseDimSpec(pEl, pNameRaw, budget);
  if (!pDim.ok) return pDim.error;
  const ownAccess = parseSvdAccess(textOf(xmlFirstChildNamed(pEl, "access")));
  const ownBitRes = parseExplicitBitWidth(pEl, pNameRaw);
  if (!ownBitRes.ok) return ownBitRes.error;
  const regsEl = xmlFirstChildNamed(pEl, "registers");
  const ownRegs: RawRegisterEntry[] = [];
  if (regsEl !== undefined) {
    const tplRes = yield* parseScopeTemplateSteps(regsEl, {
      pName: pNameRaw,
      budget,
    });
    if (!tplRes.ok) return tplRes.error;
    const expandErr = yield* expandScopeTemplateSteps(
      tplRes.value,
      budget,
      ownRegs,
    );
    if (expandErr !== null) return expandErr;
  }
  const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
  const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
  for (let i = 0; i < pDim.value.count; i += 1) {
    if (i > 0 && (i & 0x3ff) === 0) yield "step";
    const instName = pDim.value.nameAt(i);
    const pLim = chargeSvdChars(budget, instName.length + 16);
    if (pLim !== null) return pLim;
    const entry: RawPeriph = {
      name: instName,
      base: baseVal + BigInt(i) * pDim.value.increment,
      ownAccess,
      ownBitWidth: ownBitRes.value,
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
  const rootBitRes = parseExplicitBitWidth(root, "<device>");
  if (!rootBitRes.ok) return rootBitRes;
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
    deviceBitWidth: rootBitRes.value ?? 32,
    budget: {
      maxExpandedChars:
        options.maxExpandedChars ?? DEFAULT_BITFIELD_SVD_EXPANDED_CHARS,
      usedChars: 0,
    },
  };
  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];
  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pErr = yield* collectPeripheralSteps(pEl, defaults.budget, {
      rawByName,
      rawList,
    });
    if (pErr !== null) return err(pErr);
  }
  return yield* buildResolvedSvdCatalogSteps(rawList, rawByName, defaults);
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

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
  type RawPeriph,
  type RawRegisterEntry,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";
import { instantiatePeripheralTemplatesSteps } from "./firmwareSvdClusters.js";
import type { SvdFieldItem } from "./firmwareSvdFieldResolve.js";
import { parseRegisterOwnFieldsSteps } from "./firmwareSvdFieldXml.js";
import {
  parseDimSpec,
  parseExplicitBitWidth,
  parseSvdAccess,
  parseSvdUint,
  textOf,
  type SvdDimSpec,
} from "./firmwareSvdValueParsers.js";

export type SvdAccessMode = "read-only" | "write-only" | "read-write" | null;

export interface SvdRegisterTemplate {
  readonly dim: SvdDimSpec;
  readonly relOff: bigint;
  readonly ownBitWidth: number | null;
  readonly ownAccess: SvdAccessMode;
  readonly derivedAttr: string;
  readonly hasOwnFields: boolean;
  readonly ownFields: RawRegisterEntry["ownFields"];
  readonly ownFieldItems?: readonly SvdFieldItem[];
}

export interface SvdClusterTemplate {
  readonly rawName: string;
  readonly dim: SvdDimSpec;
  readonly cOff: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly scope: SvdScopeTemplate;
}

export interface SvdScopeTemplate {
  readonly registers: readonly SvdRegisterTemplate[];
  readonly clusters: readonly SvdClusterTemplate[];
}

export interface RawPeripheralTemplate {
  readonly pNameRaw: string;
  readonly pDim: SvdDimSpec;
  readonly baseVal: bigint;
  readonly ownAccess: SvdAccessMode;
  readonly ownBitWidth: number | null;
  readonly derivedFrom: string | null;
  readonly rootScope: SvdScopeTemplate | null;
}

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

function* parseRegisterTemplateSteps(
  rEl: Element,
  defaults: { readonly pName: string; readonly budget: SvdCharBudget },
): Generator<
  "step",
  Result<SvdRegisterTemplate | null, SvdBitfieldParseError>,
  void
> {
  const rNameRaw = textOf(xmlFirstChildNamed(rEl, "name"));
  const relOff = parseSvdUint(textOf(xmlFirstChildNamed(rEl, "addressOffset")));
  if (rNameRaw === null || relOff === null) return ok(null);
  const dimRes = parseDimSpec(rEl, rNameRaw, defaults.budget);
  if (!dimRes.ok) return dimRes;
  const ownAcc = parseSvdAccess(textOf(xmlFirstChildNamed(rEl, "access")));
  const ownBitRes = parseExplicitBitWidth(rEl, `${defaults.pName}.${rNameRaw}`);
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
  return ok({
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
    const regRes = yield* parseRegisterTemplateSteps(rEl, defaults);
    if (!regRes.ok) return regRes;
    if (regRes.value !== null) registers.push(regRes.value);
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
    const cDerivedAttr = (cEl.getAttribute("derivedFrom") ?? "").trim();
    const cDerived = cDerivedAttr.length > 0 ? cDerivedAttr : null;
    if (cDerived !== null) defaults.budget.hasDerivedCluster = true;
    const childScope = yield* parseScopeTemplateSteps(cEl, defaults);
    if (!childScope.ok) return childScope;
    clusters.push({
      rawName: cNameRaw,
      dim: dimRes.value,
      cOff,
      ownAccess,
      ownBitWidth: ownBitRes.value,
      derivedFrom: cDerived,
      scope: childScope.value,
    });
  }
  return ok({ registers, clusters });
}

function* collectPeripheralTemplateSteps(
  pEl: Element,
  budget: SvdCharBudget,
  out: RawPeripheralTemplate[],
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
  let rootScope: SvdScopeTemplate | null = null;
  if (regsEl !== undefined) {
    const tplRes = yield* parseScopeTemplateSteps(regsEl, {
      pName: pNameRaw,
      budget,
    });
    if (!tplRes.ok) return tplRes.error;
    rootScope = tplRes.value;
  }
  const derivedAttr = (pEl.getAttribute("derivedFrom") ?? "").trim();
  out.push({
    pNameRaw,
    pDim: pDim.value,
    baseVal,
    ownAccess,
    ownBitWidth: ownBitRes.value,
    derivedFrom: derivedAttr.length > 0 ? derivedAttr : null,
    rootScope,
  });
  return null;
}

const parseSvdDeviceRoot = (options: {
  readonly svdXml: string;
  readonly maxXmlBytes?: number;
  readonly maxXmlNodes?: number;
}): Result<Element, SvdBitfieldParseError> => {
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
  const root = docRes.value.documentElement;
  if (root === null || root.localName !== "device") {
    return err(
      malformedInput("cmsis-svd", "CMSIS-SVD root element must be <device>."),
    );
  }
  return ok(root);
};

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
  const rootRes = parseSvdDeviceRoot(options);
  if (!rootRes.ok) return rootRes;
  yield "step";
  const root = rootRes.value;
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
  const periphTpls: RawPeripheralTemplate[] = [];
  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pErr = yield* collectPeripheralTemplateSteps(
      pEl,
      defaults.budget,
      periphTpls,
    );
    if (pErr !== null) return err(pErr);
  }
  const rawByName = new Map<string, RawPeriph>();
  const rawList: RawPeriph[] = [];
  const initialUnresolved = new Set<string>();
  const instErr = yield* instantiatePeripheralTemplatesSteps(
    periphTpls,
    defaults.budget,
    { rawByName, rawList, unresolved: initialUnresolved },
  );
  if (instErr !== null) return err(instErr);
  return yield* buildResolvedSvdCatalogSteps(rawList, rawByName, {
    ...defaults,
    initialUnresolved,
  });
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

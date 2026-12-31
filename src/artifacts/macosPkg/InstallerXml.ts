import type { Element } from "@xmldom/xmldom";

import type { MacosPkgMetadata } from "../../domain/formatMetadata/macosPkgMetadata.js";

import {
  MACOS_PKG_FORMAT,
  MACOS_PKG_MAX_METADATA_RECORDS,
  MACOS_PKG_MAX_METADATA_XML_NODES,
  macosPkgLimitFailure,
  type MacosPkgParseError,
} from "../../domain/macosPkgFormat.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import { err, ok, type Result } from "../../domain/result.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { parseXmlDocumentWithinNodeLimit } from "../../domain/xmlDocument.js";
import { attributeOf, childElement, childElements } from "./xmlElements.js";

export interface InstallerXmlLimits {
  readonly remainingRecords: number;
  readonly maxRecords: number;
  readonly maxXmlNodes: number;
}

const resolveXmlLimits = (
  limits?: Partial<InstallerXmlLimits>,
): InstallerXmlLimits => {
  const maxRecords = Math.max(
    0,
    Math.floor(limits?.maxRecords ?? MACOS_PKG_MAX_METADATA_RECORDS),
  );
  const remainingRecords = Math.max(
    0,
    Math.min(maxRecords, Math.floor(limits?.remainingRecords ?? maxRecords)),
  );
  const maxXmlNodes = Math.max(
    0,
    Math.floor(limits?.maxXmlNodes ?? MACOS_PKG_MAX_METADATA_XML_NODES),
  );
  return { remainingRecords, maxRecords, maxXmlNodes };
};

const parseUtf8Xml = (
  bytes: Buffer,
  rootName: string,
  rootElements: readonly string[],
  maxXmlNodes: number = MACOS_PKG_MAX_METADATA_XML_NODES,
): Result<Element, MacosPkgParseError> => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch (cause: unknown) {
    return err(
      malformedInput(MACOS_PKG_FORMAT, `${rootName} XML is not UTF-8`, {
        field: rootName,
        cause,
      }),
    );
  }
  const nodeLimit = Math.max(0, Math.floor(maxXmlNodes));
  const document = parseXmlDocumentWithinNodeLimit(text, {
    maximumNodes: nodeLimit,
    lineEndings: "preserve",
  });
  if (!document.ok) {
    const failure = document.error;
    if (failure instanceof ParseFailureError && failure.kind === "limit")
      return err(failure);
    return err(
      failure instanceof ParseFailureError
        ? malformedInput(MACOS_PKG_FORMAT, failure.failure.detail, {
            field: rootName,
            cause: failure,
          })
        : macosPkgLimitFailure(
            `${rootName} XML exceeds ${String(failure.maximum)} nodes; raise artifact_limits.expanded_bytes to admit larger installer metadata`,
            {
              name: "macos_pkg_metadata_xml_nodes",
              maximum: failure.maximum,
              required: failure.required,
            },
            rootName,
          ),
    );
  }
  const root = document.value.documentElement;
  if (root === null)
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `${rootName} XML has no document element`,
        {
          field: rootName,
        },
      ),
    );
  if (!rootElements.includes(root.tagName))
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `${rootName} XML root is not ${rootElements.map((name) => `<${name}>`).join(" or ")}`,
        { field: rootName },
      ),
    );
  return ok(root);
};

const DISTRIBUTION_ROOT_ELEMENTS = ["installer-gui-script", "installer-script"];

const UINT32_MAX = 0xffff_ffff;

const uint32Attribute = (element: Element, name: string): number | null => {
  const text = attributeOf(element, name);
  if (text === null || !/^[0-9]+$/u.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value <= UINT32_MAX ? value : null;
};

const metadataRecordLimit = (
  rootName: "Distribution" | "PackageInfo",
  { maxRecords, remainingRecords }: InstallerXmlLimits,
  requiredInDoc: number,
) =>
  err(
    macosPkgLimitFailure(
      remainingRecords < maxRecords
        ? `${rootName} XML exceeds the ${String(maxRecords)}-record package installer metadata allowance; raise artifact_limits.expanded_bytes to admit more installer metadata`
        : `${rootName} XML declares more than ${String(maxRecords)} metadata records; raise artifact_limits.expanded_bytes to admit more installer metadata`,
      {
        name: "macos_pkg_metadata_records",
        maximum: maxRecords,
        required: maxRecords - remainingRecords + requiredInDoc,
      },
      rootName,
    ),
  );

const collectChoices = (
  element: Element,
  choices: Set<string>,
  maxChoices: number,
): boolean => {
  const choice = attributeOf(element, "choice");
  if (choice !== null && !choices.has(choice)) {
    if (choices.size >= maxChoices) return false;
    choices.add(choice);
  }
  for (const child of childElements(element, "line"))
    if (!collectChoices(child, choices, maxChoices)) return false;
  return true;
};

const scriptLength = (parent: Element | undefined): number | null => {
  if (parent === undefined) return null;
  const script = childElement(parent, "script");
  const text = (script ?? parent).textContent ?? "";
  return Buffer.byteLength(text, "utf8");
};

export const parseDistributionXml = (
  bytes: Buffer,
  limits?: Partial<InstallerXmlLimits>,
): Result<
  NonNullable<MacosPkgMetadata["distribution"]>,
  MacosPkgParseError
> => {
  const budget = resolveXmlLimits(limits);
  const { remainingRecords, maxXmlNodes } = budget;
  const root = parseUtf8Xml(
    bytes,
    "Distribution",
    DISTRIBUTION_ROOT_ELEMENTS,
    maxXmlNodes,
  );
  if (!root.ok) return root;
  const installer = root.value;
  const title = childElement(installer, "title")?.textContent ?? null;
  const pkgRefElements = childElements(installer, "pkg-ref");
  if (pkgRefElements.length > remainingRecords)
    return metadataRecordLimit("Distribution", budget, pkgRefElements.length);
  let retained = pkgRefElements.length;
  const choices = new Set<string>();
  const maxChoices = remainingRecords - retained;
  for (const outline of childElements(installer, "choices-outline"))
    if (!collectChoices(outline, choices, maxChoices))
      return metadataRecordLimit(
        "Distribution",
        budget,
        retained + choices.size + 1,
      );
  retained += choices.size;
  const volumeCheck = childElement(installer, "volume-check");
  const volumeCheckOsVersions =
    volumeCheck === undefined
      ? undefined
      : childElement(volumeCheck, "allowed-os-versions");
  const osVersionElements = [
    ...childElements(
      childElement(installer, "allowed-os-versions") ?? installer,
      "os-version",
    ),
    ...(volumeCheckOsVersions === undefined
      ? []
      : childElements(volumeCheckOsVersions, "os-version")),
  ];
  if (retained + osVersionElements.length > remainingRecords)
    return metadataRecordLimit(
      "Distribution",
      budget,
      retained + osVersionElements.length,
    );
  const pkgRefs = pkgRefElements.map((element) => ({
    id: attributeOf(element, "id"),
    version: attributeOf(element, "version"),
    install_kbytes: uint32Attribute(element, "installKBytes"),
  }));
  const allowedOsVersions = osVersionElements.map((element) => {
    const before = attributeOf(element, "before");
    return {
      min: attributeOf(element, "min"),
      max: attributeOf(element, "max"),
      ...(before === null ? {} : { before }),
    };
  });
  return ok({
    title,
    pkg_refs: pkgRefs,
    choices: [...choices],
    allowed_os_versions: allowedOsVersions,
    installation_check_script_bytes: scriptLength(
      childElement(installer, "installation-check"),
    ),
    volume_check_script_bytes: scriptLength(volumeCheck),
  });
};

type PackageInfoFacts = Omit<MacosPkgMetadata["packages"][number], "path">;

interface DeclaredBundle {
  readonly element: Element;
  readonly parentIndex: number | null;
}

const declaredBundles = (info: Element): DeclaredBundle[] => {
  const direct = childElements(info, "bundle");
  const referenced = new Set([
    null,
    ...direct.map((element) => attributeOf(element, "path")),
  ]);
  const roots = [
    ...direct,
    ...childElements(info, "bundle-version")
      .flatMap((element) => childElements(element, "bundle"))
      .filter((element) => !referenced.has(attributeOf(element, "path"))),
  ];
  const declared: DeclaredBundle[] = [];
  const pending = roots
    .map((element): DeclaredBundle => ({ element, parentIndex: null }))
    .reverse();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const parentIndex = declared.length;
    declared.push(next);
    for (const element of childElements(next.element, "bundle").reverse())
      pending.push({ element, parentIndex });
  }
  return declared;
};

const installScripts = (
  info: Element,
): Pick<PackageInfoFacts, "preinstall" | "postinstall" | "install_scripts"> => {
  const elements = childElements(info).flatMap((element) =>
    element.tagName === "scripts" ? childElements(element) : [element],
  );
  const declared = elements.flatMap((element) => {
    const kind = element.tagName;
    return kind === "preinstall" || kind === "postinstall"
      ? [
          {
            kind,
            file: attributeOf(element, "file"),
            component_id: attributeOf(element, "component-id"),
          } as const,
        ]
      : [];
  });
  const packageScript = (tag: "preinstall" | "postinstall") => {
    const candidates = declared.filter(
      ({ kind, file }) => kind === tag && file !== null,
    );
    const own = candidates.find(({ component_id: id }) => id === null);
    return (own ?? candidates[0])?.file ?? null;
  };
  const kinds = new Set(declared.map(({ kind }) => kind));
  const needsList =
    declared.length > kinds.size ||
    declared.some(({ component_id: id, file }) => id !== null || file === null);
  return {
    preinstall: packageScript("preinstall"),
    postinstall: packageScript("postinstall"),
    ...(needsList ? { install_scripts: declared } : {}),
  };
};

export const packageInfoRecordCount = ({
  bundles,
  install_scripts: scripts,
}: {
  readonly bundles: readonly unknown[];
  readonly install_scripts?: readonly unknown[];
}): number => 1 + bundles.length + (scripts?.length ?? 0);

export const parsePackageInfoXml = (
  bytes: Buffer,
  limits?: Partial<InstallerXmlLimits>,
): Result<PackageInfoFacts, MacosPkgParseError> => {
  const budget = resolveXmlLimits(limits);
  const { remainingRecords, maxXmlNodes } = budget;
  if (remainingRecords < 1)
    return metadataRecordLimit("PackageInfo", budget, 1);
  const root = parseUtf8Xml(bytes, "PackageInfo", ["pkg-info"], maxXmlNodes);
  if (!root.ok) return root;
  const info = root.value;
  const bundles = declaredBundles(info);
  const scripts = installScripts(info);
  const totalRecords = packageInfoRecordCount({ bundles, ...scripts });
  if (totalRecords > remainingRecords)
    return metadataRecordLimit("PackageInfo", budget, totalRecords);
  return ok({
    identifier: attributeOf(info, "identifier"),
    version: attributeOf(info, "version"),
    install_location: attributeOf(info, "install-location"),
    auth: attributeOf(info, "auth"),
    postinstall_action: attributeOf(info, "postinstall-action"),
    bundles: bundles.map(({ element, parentIndex }) => {
      const shortVersion = attributeOf(element, "CFBundleShortVersionString");
      return {
        id: attributeOf(element, "id"),
        path: attributeOf(element, "path"),
        cf_bundle_identifier: attributeOf(element, "CFBundleIdentifier"),
        cf_bundle_version: attributeOf(element, "CFBundleVersion"),
        ...(shortVersion === null
          ? {}
          : { cf_bundle_short_version: shortVersion }),
        ...(parentIndex === null ? {} : { parent_index: parentIndex }),
      };
    }),
    ...scripts,
  });
};

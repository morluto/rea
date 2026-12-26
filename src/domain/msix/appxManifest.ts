import type { Element } from "@xmldom/xmldom";
import {
  malformedInput,
  unrecognizedInput,
  type ParseFailure,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  iterateXmlChildElements,
  parseXmlDocument,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
  xmlTrimmedAttribute,
} from "../xmlDocument.js";

/** Known Microsoft AppxManifest.xml root namespaces. */
export const APPX_MANIFEST_NAMESPACES = [
  "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
  "http://schemas.microsoft.com/appx/2013/manifest",
  "http://schemas.microsoft.com/appx/2010/manifest",
] as const;

const KNOWN_APPX_NAMESPACES: ReadonlySet<string> = new Set(
  APPX_MANIFEST_NAMESPACES,
);

export interface AppxIdentity {
  readonly name: string;
  readonly publisher: string;
  readonly version: string;
  readonly processorArchitecture: string | null;
  readonly resourceId: string | null;
}

export interface AppxProperties {
  readonly displayName: string | null;
  readonly publisherDisplayName: string | null;
  readonly logo: string | null;
}

export interface AppxTargetDeviceFamily {
  readonly name: string;
  readonly minVersion: string | null;
  readonly maxVersionTested: string | null;
}

export interface AppxPackageDependency {
  readonly name: string;
  readonly publisher: string | null;
  readonly minVersion: string | null;
}

export interface AppxDependencies {
  readonly targetDeviceFamilies: readonly AppxTargetDeviceFamily[];
  readonly packageDependencies: readonly AppxPackageDependency[];
}

export interface AppxExtension {
  readonly category: string;
  readonly executable: string | null;
  readonly entryPoint: string | null;
  readonly namespacePrefix: string | null;
  readonly namespaceUri: string | null;
}

export interface AppxApplication {
  readonly id: string;
  readonly executable: string | null;
  readonly entryPoint: string | null;
  readonly extensions: readonly AppxExtension[];
}

export interface AppxCapability {
  readonly kind: "capability" | "deviceCapability";
  readonly name: string;
  readonly namespacePrefix: string | null;
  readonly namespaceUri: string | null;
}

export interface AppxManifest {
  readonly schemaNamespace: string;
  readonly identity: AppxIdentity;
  readonly properties: AppxProperties;
  readonly dependencies: AppxDependencies;
  readonly applications: readonly AppxApplication[];
  readonly capabilities: readonly AppxCapability[];
}

const elementPrefix = (element: Element): string | null =>
  element.prefix || null;

const elementNamespace = (element: Element): string | null =>
  element.namespaceURI || null;

const parseIdentity = (root: Element): Result<AppxIdentity, ParseFailure> => {
  const el = xmlFirstChildNamed(root, "Identity");
  if (!el) {
    return err(malformedInput("AppxManifest.xml is missing <Identity>."));
  }
  const name = xmlTrimmedAttribute(el, "Name");
  const publisher = xmlTrimmedAttribute(el, "Publisher");
  const version = xmlTrimmedAttribute(el, "Version");
  if (!name || !publisher || !version) {
    return err(
      malformedInput(
        "AppxManifest.xml <Identity> requires Name, Publisher, and Version attributes.",
      ),
    );
  }
  return ok({
    name,
    publisher,
    version,
    processorArchitecture: xmlTrimmedAttribute(el, "ProcessorArchitecture"),
    resourceId: xmlTrimmedAttribute(el, "ResourceId"),
  });
};

const parseProperties = (root: Element): AppxProperties => {
  const el = xmlFirstChildNamed(root, "Properties");
  if (!el) {
    return { displayName: null, publisherDisplayName: null, logo: null };
  }
  return {
    displayName: xmlFirstChildTrimmedText(el, "DisplayName"),
    publisherDisplayName: xmlFirstChildTrimmedText(el, "PublisherDisplayName"),
    logo: xmlFirstChildTrimmedText(el, "Logo"),
  };
};

const parseDependencies = (root: Element): AppxDependencies => {
  const el = xmlFirstChildNamed(root, "Dependencies");
  if (!el) {
    return { targetDeviceFamilies: [], packageDependencies: [] };
  }
  const targetDeviceFamilies: AppxTargetDeviceFamily[] = [];
  for (const child of iterateXmlChildElements(el, "TargetDeviceFamily")) {
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) continue;
    targetDeviceFamilies.push({
      name,
      minVersion: xmlTrimmedAttribute(child, "MinVersion"),
      maxVersionTested: xmlTrimmedAttribute(child, "MaxVersionTested"),
    });
  }
  const packageDependencies: AppxPackageDependency[] = [];
  for (const child of iterateXmlChildElements(el, "PackageDependency")) {
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) continue;
    packageDependencies.push({
      name,
      publisher: xmlTrimmedAttribute(child, "Publisher"),
      minVersion: xmlTrimmedAttribute(child, "MinVersion"),
    });
  }
  return { targetDeviceFamilies, packageDependencies };
};

const parseApplications = (root: Element): AppxApplication[] => {
  const container = xmlFirstChildNamed(root, "Applications");
  if (!container) return [];
  const applications: AppxApplication[] = [];
  for (const appEl of iterateXmlChildElements(container, "Application")) {
    const id = xmlTrimmedAttribute(appEl, "Id");
    if (!id) continue;
    const extensions: AppxExtension[] = [];
    const extContainer = xmlFirstChildNamed(appEl, "Extensions");
    if (extContainer) {
      for (const extEl of iterateXmlChildElements(extContainer, "Extension")) {
        const category = xmlTrimmedAttribute(extEl, "Category");
        if (!category) continue;
        extensions.push({
          category,
          executable: xmlTrimmedAttribute(extEl, "Executable"),
          entryPoint: xmlTrimmedAttribute(extEl, "EntryPoint"),
          namespacePrefix: elementPrefix(extEl),
          namespaceUri: elementNamespace(extEl),
        });
      }
    }
    applications.push({
      id,
      executable: xmlTrimmedAttribute(appEl, "Executable"),
      entryPoint: xmlTrimmedAttribute(appEl, "EntryPoint"),
      extensions,
    });
  }
  return applications;
};

const parseCapabilities = (root: Element): AppxCapability[] => {
  const container = xmlFirstChildNamed(root, "Capabilities");
  if (!container) return [];
  const capabilities: AppxCapability[] = [];
  for (const child of iterateXmlChildElements(container)) {
    const local = child.localName;
    if (local !== "Capability" && local !== "DeviceCapability") continue;
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) continue;
    capabilities.push({
      kind: local === "Capability" ? "capability" : "deviceCapability",
      name,
      namespacePrefix: elementPrefix(child),
      namespaceUri: elementNamespace(child),
    });
  }
  return capabilities;
};

/**
 * Parse a UTF-8 AppxManifest.xml document into structured read-only facts.
 * Manifest content is treated strictly as data and DOCTYPE declarations are rejected.
 */
export const parseAppxManifest = (
  source: string,
): Result<AppxManifest, ParseFailure> => {
  const parsed = parseXmlDocument(source, {
    doctype: "reject",
    lineEndings: "normalize",
  });
  if (!parsed.ok) return parsed;

  const root = parsed.value.documentElement;
  if (!root || root.localName !== "Package") {
    return err(
      unrecognizedInput("AppxManifest.xml root element must be <Package>."),
    );
  }

  const schemaNamespace = root.namespaceURI ?? "";
  if (!KNOWN_APPX_NAMESPACES.has(schemaNamespace)) {
    return err(
      unrecognizedInput(
        `Unrecognized AppxManifest.xml schema namespace: ${schemaNamespace || "(none)"}.`,
      ),
    );
  }

  const identity = parseIdentity(root);
  if (!identity.ok) return identity;

  return ok({
    schemaNamespace,
    identity: identity.value,
    properties: parseProperties(root),
    dependencies: parseDependencies(root),
    applications: parseApplications(root),
    capabilities: parseCapabilities(root),
  });
};

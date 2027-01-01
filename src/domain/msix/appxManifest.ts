import type { Element } from "@xmldom/xmldom";
import {
  malformedInput,
  unrecognizedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  iterateXmlChildElements,
  parseXmlDocument,
  xmlFirstChildNamed,
  xmlTrimmedAttribute,
  type XmlParseFailure,
} from "../xmlDocument.js";

export const APPX_MANIFEST_FORMAT = "appx-manifest";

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
  readonly kind: "capability" | "deviceCapability" | "customCapability";
  readonly name: string;
  readonly namespacePrefix: string | null;
  readonly namespaceUri: string | null;
}

export interface AppxManifest {
  readonly schemaNamespace: string;
  readonly identity: AppxIdentity;
  readonly properties: AppxProperties;
  readonly dependencies: AppxDependencies;
  readonly extensions: readonly AppxExtension[];
  readonly applications: readonly AppxApplication[];
  readonly capabilities: readonly AppxCapability[];
}

const elementPrefix = (element: Element): string | null =>
  element.prefix || null;

const elementNamespace = (element: Element): string | null =>
  element.namespaceURI || null;

const parseIdentity = (
  root: Element,
  schemaNamespace: string,
): Result<AppxIdentity, ParseFailureError<"malformed">> => {
  const el = xmlFirstChildNamed(root, "Identity", schemaNamespace);
  if (!el) {
    return err(
      malformedInput(
        APPX_MANIFEST_FORMAT,
        "AppxManifest.xml is missing <Identity>.",
      ),
    );
  }
  const name = xmlTrimmedAttribute(el, "Name");
  const publisher = xmlTrimmedAttribute(el, "Publisher");
  const version = xmlTrimmedAttribute(el, "Version");
  if (!name || !publisher || !version) {
    return err(
      malformedInput(
        APPX_MANIFEST_FORMAT,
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

const parseProperties = (
  root: Element,
  schemaNamespace: string,
): AppxProperties => {
  const el = xmlFirstChildNamed(root, "Properties", schemaNamespace);
  if (!el) {
    return { displayName: null, publisherDisplayName: null, logo: null };
  }
  const text = (name: string): string | null =>
    xmlFirstChildNamed(el, name, schemaNamespace)?.textContent?.trim() || null;
  return {
    displayName: text("DisplayName"),
    publisherDisplayName: text("PublisherDisplayName"),
    logo: text("Logo"),
  };
};

const parseDependencies = (
  root: Element,
  schemaNamespace: string,
): Result<AppxDependencies, ParseFailureError<"malformed">> => {
  const el = xmlFirstChildNamed(root, "Dependencies", schemaNamespace);
  if (!el) {
    return ok({ targetDeviceFamilies: [], packageDependencies: [] });
  }
  const targetDeviceFamilies: AppxTargetDeviceFamily[] = [];
  for (const child of iterateXmlChildElements(
    el,
    "TargetDeviceFamily",
    schemaNamespace,
  )) {
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) {
      return err(
        malformedInput(
          APPX_MANIFEST_FORMAT,
          "AppxManifest.xml <TargetDeviceFamily> is missing required Name attribute.",
        ),
      );
    }
    targetDeviceFamilies.push({
      name,
      minVersion: xmlTrimmedAttribute(child, "MinVersion"),
      maxVersionTested: xmlTrimmedAttribute(child, "MaxVersionTested"),
    });
  }
  const packageDependencies: AppxPackageDependency[] = [];
  for (const child of iterateXmlChildElements(
    el,
    "PackageDependency",
    schemaNamespace,
  )) {
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) {
      return err(
        malformedInput(
          APPX_MANIFEST_FORMAT,
          "AppxManifest.xml <PackageDependency> is missing required Name attribute.",
        ),
      );
    }
    packageDependencies.push({
      name,
      publisher: xmlTrimmedAttribute(child, "Publisher"),
      minVersion: xmlTrimmedAttribute(child, "MinVersion"),
    });
  }
  return ok({ targetDeviceFamilies, packageDependencies });
};

const parseExtensions = (
  parent: Element,
  schemaNamespace: string,
): Result<AppxExtension[], ParseFailureError<"malformed">> => {
  const extensions: AppxExtension[] = [];
  const extContainer = xmlFirstChildNamed(
    parent,
    "Extensions",
    schemaNamespace,
  );
  if (!extContainer) return ok(extensions);
  for (const extEl of iterateXmlChildElements(extContainer, "Extension")) {
    const category = xmlTrimmedAttribute(extEl, "Category");
    if (!category) {
      return err(
        malformedInput(
          APPX_MANIFEST_FORMAT,
          "AppxManifest.xml <Extension> is missing required Category attribute.",
        ),
      );
    }
    extensions.push({
      category,
      executable: xmlTrimmedAttribute(extEl, "Executable"),
      entryPoint: xmlTrimmedAttribute(extEl, "EntryPoint"),
      namespacePrefix: elementPrefix(extEl),
      namespaceUri: elementNamespace(extEl),
    });
  }
  return ok(extensions);
};

const parseApplications = (
  root: Element,
  schemaNamespace: string,
): Result<AppxApplication[], ParseFailureError<"malformed">> => {
  const container = xmlFirstChildNamed(root, "Applications", schemaNamespace);
  if (!container) return ok([]);
  const applications: AppxApplication[] = [];
  for (const appEl of iterateXmlChildElements(
    container,
    "Application",
    schemaNamespace,
  )) {
    const id = xmlTrimmedAttribute(appEl, "Id");
    if (!id) {
      return err(
        malformedInput(
          APPX_MANIFEST_FORMAT,
          "AppxManifest.xml <Application> is missing required Id attribute.",
        ),
      );
    }
    const extensions = parseExtensions(appEl, schemaNamespace);
    if (!extensions.ok) return extensions;
    applications.push({
      id,
      executable: xmlTrimmedAttribute(appEl, "Executable"),
      entryPoint: xmlTrimmedAttribute(appEl, "EntryPoint"),
      extensions: extensions.value,
    });
  }
  return ok(applications);
};

const CAPABILITY_ELEMENT_KINDS = new Map<string, AppxCapability["kind"]>([
  ["Capability", "capability"],
  ["DeviceCapability", "deviceCapability"],
  ["CustomCapability", "customCapability"],
]);

const parseCapabilities = (
  root: Element,
  schemaNamespace: string,
): Result<AppxCapability[], ParseFailureError<"malformed">> => {
  const container = xmlFirstChildNamed(root, "Capabilities", schemaNamespace);
  if (!container) return ok([]);
  const capabilities: AppxCapability[] = [];
  for (const child of iterateXmlChildElements(container)) {
    const local = child.localName;
    const kind = local ? CAPABILITY_ELEMENT_KINDS.get(local) : undefined;
    if (!kind) continue;
    const name = xmlTrimmedAttribute(child, "Name");
    if (!name) {
      return err(
        malformedInput(
          APPX_MANIFEST_FORMAT,
          `AppxManifest.xml <${local}> is missing required Name attribute.`,
        ),
      );
    }
    capabilities.push({
      kind,
      name,
      namespacePrefix: elementPrefix(child),
      namespaceUri: elementNamespace(child),
    });
  }
  return ok(capabilities);
};

export const parseAppxManifest = (
  source: string,
): Result<
  AppxManifest,
  ParseFailureError<"malformed" | "unrecognized"> | XmlParseFailure
> => {
  const parsed = parseXmlDocument(source, {
    doctype: "reject",
    lineEndings: "normalize",
  });
  if (!parsed.ok) return parsed;

  const root = parsed.value.documentElement;
  if (!root || root.localName !== "Package") {
    return err(
      unrecognizedInput(
        APPX_MANIFEST_FORMAT,
        "AppxManifest.xml root element must be <Package>.",
      ),
    );
  }

  const schemaNamespace = root.namespaceURI ?? "";
  if (!KNOWN_APPX_NAMESPACES.has(schemaNamespace)) {
    return err(
      unrecognizedInput(
        APPX_MANIFEST_FORMAT,
        `Unrecognized AppxManifest.xml schema namespace: ${schemaNamespace || "(none)"}.`,
      ),
    );
  }

  const identity = parseIdentity(root, schemaNamespace);
  if (!identity.ok) return identity;

  const dependencies = parseDependencies(root, schemaNamespace);
  if (!dependencies.ok) return dependencies;

  const extensions = parseExtensions(root, schemaNamespace);
  if (!extensions.ok) return extensions;

  const applications = parseApplications(root, schemaNamespace);
  if (!applications.ok) return applications;

  const capabilities = parseCapabilities(root, schemaNamespace);
  if (!capabilities.ok) return capabilities;

  return ok({
    schemaNamespace,
    identity: identity.value,
    properties: parseProperties(root, schemaNamespace),
    dependencies: dependencies.value,
    extensions: extensions.value,
    applications: applications.value,
    capabilities: capabilities.value,
  });
};

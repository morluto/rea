import { addAbortListener } from "node:events";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import { ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";
import type { Element, Node } from "@xmldom/xmldom";

import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  RandomAccessZipReader,
  checkZipPackageShortfall,
  zipDirectoryRecords,
  zipEntryNameLimitations,
  throwZipPackageFailure,
  ZIP_READER_OPTIONS,
  Zip64TailReader,
  zipEntryPath,
  zipReaderListingCoverage,
  zipListingRecord,
  isZipFileEntry,
  readBoundedZipMember,
  yieldArtifactRead,
  zipMemberSize,
} from "../resources/index.js";
import {
  isXmlElement,
  iterateXmlChildElements,
  parseTrueFalseText,
  isXmlElementDepthLimit,
  parseXmlDocument,
  xmlChildElements,
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlTrimmedAttribute,
  xmlTrimmedDirectText,
} from "../domain/xmlDocument.js";
import { decodeXmlPlistText } from "../domain/propertyListXmlText.js";
import { zipLogicalPath } from "../domain/zipLogicalPath.js";
import { percentDecodeUrlPath } from "../domain/artifactPathSyntax.js";
import {
  hasZipSignature,
  zipPackageTruncation,
} from "../domain/zipPackageFormat.js";
import {
  NUGET_NUPKG_FORMAT,
  nugetNupkgEntryRole,
  type InspectNugetNupkgInput,
  type NugetNupkg,
} from "../domain/nuget/nupkg.js";
import { redactRecordedTransportUrl } from "../domain/recordedTransportUrl.js";
import type { PrefixedByteSource } from "../domain/byteSource.js";

export const NUPKG_LIMITATIONS = {
  memberRoles:
    "Member roles are derived from NuGet folder conventions in the ZIP names; they are not restore-time asset selection.",
  noNuspec: "No .nuspec was selected.",
  ambiguousRootNuspec:
    "Multiple root .nuspec members are present; identity was not decoded.",
  malformedNuspec: "The selected .nuspec is not well-formed XML.",
  missingRequiredFields: (fields: readonly string[]): string =>
    `The selected .nuspec lacks a readable value for required metadata field(s) ${fields.join(", ")}.`,
  ungroupedBesideGroups: (count: number): string =>
    `${String(count)} ungrouped <dependency> element(s) beside <group> elements were omitted: NuGet's restore-time NuspecReader reads only the groups when any group is present, and nuget pack refuses this mix.`,
} as const;

const BASE_LIMITATIONS = [
  "This workflow reads the .nupkg ZIP and .nuspec metadata without restoring, executing, or contacting a NuGet feed.",
  NUPKG_LIMITATIONS.memberRoles,
  "Dependency version ranges are recorded as spelled in the .nuspec; restore results are unknown.",
  "Directory ZIP markers are omitted from contents; only file members are listed.",
] as const;

const indexedMetadataText = (
  metadata: Element,
  name: string,
): string | null => {
  for (const child of xmlChildElements(metadata)) {
    if (
      child.localName?.toLowerCase() !== name ||
      xmlChildElements(child).length > 0
    )
      continue;
    const text = child.textContent ?? "";
    if (!text) continue;
    for (
      let scope: Node | null = child;
      isXmlElement(scope);
      scope = scope.parentNode
    ) {
      const space = scope.getAttribute("xml:space");
      if (space === "preserve") return text.trim() === "" ? null : text;
      if (space === "default") break;
    }
    if (/[^\t\r\n ]/u.test(text)) return text.trim() || null;
    if (
      Array.from(child.childNodes).some(
        (node) => node.nodeType === 4 && node.nodeValue,
      )
    )
      return null;
  }
  return null;
};

const wrapZipFailure = (cause: unknown, compressionMethod?: number): never =>
  throwZipPackageFailure(
    cause,
    NUGET_NUPKG_FORMAT,
    "NuGet package",
    compressionMethod,
  );

const readMemberBytes = async (
  entry: FileEntry,
  signal: AbortSignal | undefined,
  maximum: number,
  label: string,
): Promise<Uint8Array> => {
  const exceeded = (required?: number) =>
    decodeLimit(
      NUGET_NUPKG_FORMAT,
      `${label} exceeds the ${String(maximum)}-byte budget.`,
      {
        name: "max_nuspec_bytes",
        maximum,
        ...(required === undefined ? {} : { required }),
      },
    );
  try {
    return await readBoundedZipMember(entry, signal, maximum, exceeded);
  } catch (cause: unknown) {
    return wrapZipFailure(cause, entry.compressionMethod);
  }
};

const resolvePackageTarget = (target: string): string | undefined => {
  const segments: string[] = [];
  const parts = target.replaceAll("\\", "/").split("/");
  for (const segment of parts) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.pop() === undefined) return undefined;
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return undefined;
  const last = parts.at(-1);
  if (last === "" || last === "." || last === "..") segments.push("");
  return segments.join("/");
};

interface OpcManifestTarget {
  readonly lookup: string;
  readonly display: string | null;
}

const targetLabel = (display: string | null): string =>
  display === null ? "[URL withheld]" : JSON.stringify(display);

const OPC_RELATIONSHIP_NAMESPACE =
  "http://schemas.openxmlformats.org/package/2006/relationships";

const NUGET_MANIFEST_RELATIONSHIP =
  "http://schemas.microsoft.com/packaging/2010/07/manifest";

const readPackageXmlRoot = (
  bytes: Uint8Array,
  limitations: string[],
  messages: {
    readonly encoding: string;
    readonly doctype: string;
    readonly malformed: string;
  },
) => {
  let xml: string;
  try {
    xml = decodeXmlPlistText(bytes);
  } catch {
    limitations.push(messages.encoding);
    return undefined;
  }
  const parsed = parseXmlDocument(xml, {
    doctype: "reject",
    lineEndings: "normalize",
  });
  if (parsed.ok) return parsed.value.documentElement;
  if (isXmlElementDepthLimit(parsed.error)) throw parsed.error;
  limitations.push(
    parsed.error.kind === "unsupported" ? messages.doctype : messages.malformed,
  );
  return undefined;
};

const opcManifestTargets = (
  bytes: Uint8Array,
  limitations: string[],
): OpcManifestTarget[] => {
  const root = readPackageXmlRoot(bytes, limitations, {
    encoding:
      "OPC relationships member is not valid UTF-8 or BOM-marked UTF-16 XML text; the .nuspec was selected by ZIP name when possible.",
    doctype:
      "OPC relationships declare a document type, which is unsupported; the .nuspec was selected by ZIP name when possible.",
    malformed:
      "OPC relationships are not well-formed XML; the .nuspec was selected by ZIP name when possible.",
  });
  if (root === undefined) return [];
  if (
    !isXmlElement(root) ||
    root.localName !== "Relationships" ||
    root.namespaceURI !== OPC_RELATIONSHIP_NAMESPACE
  ) {
    limitations.push(
      "OPC relationships root is not Relationships in the OPC namespace; the .nuspec was selected by ZIP name when possible.",
    );
    return [];
  }
  const targets = new Map<string, OpcManifestTarget>();
  for (const relationship of xmlChildrenNamed(root, "Relationship")) {
    if (relationship.namespaceURI !== OPC_RELATIONSHIP_NAMESPACE) continue;
    const type = xmlTrimmedAttribute(relationship, "Type");
    if (type !== NUGET_MANIFEST_RELATIONSHIP) continue;
    const target = xmlTrimmedAttribute(relationship, "Target");
    if (target === null) continue;
    const displayedTarget = redactRecordedTransportUrl(target).url;
    const mode = relationship.getAttributeNS(null, "TargetMode");
    if (mode === "External") {
      limitations.push(
        `OPC manifest relationship Target ${targetLabel(displayedTarget)} is external and was not followed.`,
      );
      continue;
    }
    if (mode !== null && mode !== "Internal") {
      limitations.push(
        `OPC manifest relationship Target ${targetLabel(displayedTarget)} has an invalid TargetMode and was not followed.`,
      );
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith("//")) {
      limitations.push(
        `OPC manifest relationship Target ${targetLabel(displayedTarget)} has a URI scheme or authority and was not followed.`,
      );
      continue;
    }
    const logical = resolvePackageTarget(target);
    if (logical === undefined) {
      limitations.push(
        `OPC manifest relationship Target ${targetLabel(displayedTarget)} leaves the package and was not followed.`,
      );
      continue;
    }
    if (!targets.has(logical))
      targets.set(logical, { lookup: logical, display: displayedTarget });
  }
  return [...targets.values()];
};

const parseDependencies = async (
  metadata: Element,
  namespace: string,
  limitations: string[],
  signal: AbortSignal | undefined,
): Promise<NugetNupkg["dependency_groups"]> => {
  const groups: Element[] = [];
  const ungrouped: Element[] = [];
  let examined = 0;
  const batchDue = () => signal !== undefined && ++examined % 128 === 0;
  for (const container of iterateXmlChildElements(
    metadata,
    "dependencies",
    namespace,
  )) {
    if (batchDue()) await yieldArtifactRead(signal);
    for (const element of iterateXmlChildElements(
      container,
      undefined,
      namespace,
    )) {
      if (batchDue()) await yieldArtifactRead(signal);
      if (element.localName === "group") groups.push(element);
      else if (element.localName === "dependency") ungrouped.push(element);
    }
  }
  const readRows = async (
    elements: Iterable<Element>,
  ): Promise<NugetNupkg["dependency_groups"][number]["dependencies"]> => {
    const dependencies: NugetNupkg["dependency_groups"][number]["dependencies"] =
      [];
    for (const element of elements) {
      if (batchDue()) await yieldArtifactRead(signal);
      dependencies.push({
        id: xmlTrimmedAttribute(element, "id"),
        version: xmlTrimmedAttribute(element, "version"),
        include: xmlTrimmedAttribute(element, "include"),
        exclude: xmlTrimmedAttribute(element, "exclude"),
      });
    }
    return dependencies;
  };
  if (groups.length === 0)
    return ungrouped.length === 0
      ? []
      : [{ target_framework: null, dependencies: await readRows(ungrouped) }];
  if (ungrouped.length > 0)
    limitations.push(NUPKG_LIMITATIONS.ungroupedBesideGroups(ungrouped.length));
  const result: NugetNupkg["dependency_groups"] = [];
  for (const group of groups) {
    if (batchDue()) await yieldArtifactRead(signal);
    result.push({
      target_framework: xmlTrimmedAttribute(group, "targetFramework"),
      dependencies: await readRows(
        iterateXmlChildElements(group, "dependency", namespace),
      ),
    });
  }
  return result;
};

type NuspecMetadata = Pick<
  NugetNupkg,
  "identity" | "license" | "repository" | "dependency_groups"
>;

const emptyNuspecMetadata = (): NuspecMetadata => ({
  identity: null,
  license: null,
  repository: null,
  dependency_groups: [],
});

const hasSymbolsPackageType = (metadata: Element): boolean => {
  for (const types of iterateXmlChildElements(metadata, "packageTypes")) {
    for (const type of iterateXmlChildElements(types, "packageType")) {
      if (xmlTrimmedAttribute(type, "name")?.toLowerCase() !== "symbolspackage")
        continue;
      const version = type.getAttributeNS(null, "version");
      if (version === null) return true;
      const parts = version.split(".", 3);
      if (
        parts.length === 2 &&
        parts.every((part) => /^[ \t\r\n]*[+-]?0+[ \t\r\n]*$/u.test(part))
      )
        return true;
    }
  }
  return false;
};

const parseNuspecDocument = async (
  bytes: Uint8Array,
  limitations: string[],
  signal: AbortSignal | undefined,
): Promise<NuspecMetadata> => {
  assertArtifactReadActive(signal);
  const root = readPackageXmlRoot(bytes, limitations, {
    encoding:
      "The selected .nuspec is not valid UTF-8 or BOM-marked UTF-16 XML text.",
    doctype:
      "The selected .nuspec declares a document type, which is unsupported.",
    malformed: NUPKG_LIMITATIONS.malformedNuspec,
  });
  if (root === undefined) return emptyNuspecMetadata();
  if (!isXmlElement(root) || root.localName !== "package") {
    limitations.push("The selected .nuspec root element is not package.");
    return emptyNuspecMetadata();
  }
  const metadata = xmlFirstChildNamed(root, "metadata");
  if (metadata === undefined) {
    limitations.push("The selected .nuspec has no metadata element.");
    return emptyNuspecMetadata();
  }
  const metadataNamespace = metadata.lookupNamespaceURI("") ?? "";
  const metadataElement = (local: string) =>
    xmlFirstChildNamed(metadata, local, metadataNamespace);
  const licenseElement = metadataElement("license");
  const licenseType = licenseElement
    ? xmlTrimmedAttribute(licenseElement, "type")?.toLowerCase()
    : undefined;
  const repositoryElement = metadataElement("repository");
  const identity = {
    id: xmlTrimmedDirectText(metadataElement("id")),
    version: xmlTrimmedDirectText(metadataElement("version")),
    authors: indexedMetadataText(metadata, "authors"),
    description: indexedMetadataText(metadata, "description"),
    development_dependency: parseTrueFalseText(
      xmlTrimmedDirectText(metadataElement("developmentDependency")),
    ),
  };
  const required = ["id", "version", "authors", "description"] as const;
  const missing = required.filter(
    (field) =>
      identity[field] === null &&
      (field !== "authors" || !hasSymbolsPackageType(metadata)),
  );
  if (missing.length > 0)
    limitations.push(NUPKG_LIMITATIONS.missingRequiredFields(missing));
  return {
    identity,
    license:
      licenseElement === undefined
        ? null
        : {
            type:
              licenseType === "expression" || licenseType === "file"
                ? licenseType
                : null,
            value: xmlTrimmedDirectText(licenseElement),
          },
    repository:
      repositoryElement === undefined
        ? null
        : {
            type: xmlTrimmedAttribute(repositoryElement, "type"),
            ...redactRecordedTransportUrl(
              xmlTrimmedAttribute(repositoryElement, "url"),
            ),
            commit: xmlTrimmedAttribute(repositoryElement, "commit"),
            branch: xmlTrimmedAttribute(repositoryElement, "branch"),
          },
    dependency_groups: await parseDependencies(
      metadata,
      metadataNamespace,
      limitations,
      signal,
    ),
  };
};

const opcPartNameKey = (name: string): string =>
  name.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

const licenseFileLimitation = (
  license: NuspecMetadata["license"],
  contents: NugetNupkg["contents"],
): string | undefined => {
  if (license?.type !== "file") return undefined;
  if (license.value === null) return "The declared license file path is empty.";
  const path = zipLogicalPath(license.value).replace(/^\/+/u, "");
  const key = opcPartNameKey(path);
  let match: string | undefined;
  let undecodablePath = false;
  for (const member of contents) {
    const lookupPath = percentDecodeUrlPath(member.path);
    if (lookupPath === null) {
      undecodablePath = true;
      continue;
    }
    if (lookupPath.length !== path.length || opcPartNameKey(lookupPath) !== key)
      continue;
    if (match !== undefined)
      return "The declared license file has multiple matching ZIP members after path normalization and ASCII case folding.";
    match = lookupPath;
  }
  if (match === undefined)
    return undecodablePath
      ? "The declared license file could not be matched because one or more ZIP file paths could not be percent-decoded."
      : "The declared license file has no matching path in the ZIP file inventory.";
  if (match !== path)
    return "The declared license file path differs from the inventoried path only by ASCII case.";
  return undefined;
};

const findNuspec = (
  files: readonly { readonly entry: FileEntry; readonly name: string }[],
  targets: readonly OpcManifestTarget[] | undefined,
  limitations: string[],
) => {
  if (targets?.length) {
    const parts = new Map<
      string,
      { display: string | null; matched: boolean }
    >();
    for (const { lookup, display } of targets) {
      const key = opcPartNameKey(lookup);
      if (!parts.has(key)) parts.set(key, { display, matched: false });
    }
    let member: (typeof files)[number] | undefined;
    let ambiguous = false;
    for (const file of files) {
      const part = parts.get(opcPartNameKey(file.name));
      if (part === undefined) continue;
      part.matched = true;
      if (member !== undefined) ambiguous = true;
      member = file;
    }
    for (const { display, matched } of parts.values())
      if (!matched)
        limitations.push(
          `OPC manifest relationship Target ${targetLabel(display)} is missing from the package; identity was not decoded from that path.`,
        );
    if (ambiguous) {
      limitations.push(
        "OPC manifest relationships resolve to more than one .nuspec ZIP member; identity was not decoded.",
      );
      return undefined;
    }
    if (member !== undefined) {
      const name = member.name;
      if (!targets.some((target) => target.lookup === name))
        limitations.push(
          "The OPC manifest relationship matched a .nuspec member by case-insensitive ZIP name.",
        );
      return { member, source: "opc-relationship" } as const;
    }
  }
  const rootNuspecs = files.filter(
    (file) =>
      !file.name.includes("/") && file.name.toLowerCase().endsWith(".nuspec"),
  );
  if (rootNuspecs.length > 1) {
    limitations.push(NUPKG_LIMITATIONS.ambiguousRootNuspec);
    return undefined;
  }
  const member = rootNuspecs[0];
  if (member !== undefined) return { member, source: "root-nuspec" } as const;
  limitations.push(NUPKG_LIMITATIONS.noNuspec);
  return undefined;
};

export const parseNugetNupkg = async (
  source: PrefixedByteSource,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectNugetNupkgInput,
  signal?: AbortSignal,
): Promise<NugetNupkg> => {
  if (source.size !== artifact.bytes)
    throw malformedInput(
      NUGET_NUPKG_FORMAT,
      "Selected artifact length disagrees with the retained bytes.",
    );
  const truncation = await zipPackageTruncation(source.prefix, source.size);
  if (truncation !== undefined)
    throw truncatedInput(
      NUGET_NUPKG_FORMAT,
      `NuGet package ${truncation.reason}.`,
      {
        offset: 0,
        field: "header",
        extent: truncation.extent,
      },
    );
  if (!hasZipSignature(source.prefix))
    throw unrecognizedInput(
      NUGET_NUPKG_FORMAT,
      "Selected file is not a ZIP archive (NuGet .nupkg).",
    );
  const zipSource = new RandomAccessZipReader(source, artifact.path);
  const reader = new ZipReader(
    new Zip64TailReader(zipSource),
    ZIP_READER_OPTIONS,
  );
  const readLocalRange = (at: number, length: number): Promise<Uint8Array> =>
    source.readRange(at, length);
  const limitations: string[] = [...BASE_LIMITATIONS];
  const zipAbort = signal === undefined ? undefined : new AbortController();
  const zipSignal = zipAbort?.signal;
  const onAbort = () =>
    zipAbort?.abort(
      new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: signal?.reason,
      }),
    );
  if (signal?.aborted) onAbort();
  const subscription =
    signal === undefined || signal.aborted
      ? undefined
      : addAbortListener(signal, onAbort);
  try {
    assertArtifactReadActive(signal);
    const entries: Entry[] = [];
    try {
      for await (const { entry, declaredEntries } of zipDirectoryRecords(
        reader,
      )) {
        assertArtifactReadActive(signal);
        if (entries.length >= input.max_entries)
          throw decodeLimit(
            NUGET_NUPKG_FORMAT,
            `NuGet package ZIP declares ${String(declaredEntries)} entries, above the ${String(input.max_entries)}-entry budget.`,
            {
              name: "max_entries",
              maximum: input.max_entries,
              required: declaredEntries,
            },
          );
        entries.push(entry);
      }
    } catch (cause: unknown) {
      await checkZipPackageShortfall(
        cause,
        zipSource,
        NUGET_NUPKG_FORMAT,
        input.max_entries,
        signal,
      );
      return wrapZipFailure(cause);
    }
    assertArtifactReadActive(signal);
    const listing = await zipReaderListingCoverage(
      reader,
      entries.map(zipListingRecord),
      source.size,
      readLocalRange,
    );
    limitations.push(...listing.limitations);
    const files: { entry: FileEntry; name: string }[] = [];
    const contents: NugetNupkg["contents"] = [];
    for (const entry of entries) {
      if (!isZipFileEntry(entry)) continue;
      const sourceName = zipEntryPath(entry);
      const name = zipLogicalPath(sourceName);
      if (name === "") continue;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(
          `ZIP member ${JSON.stringify(sourceName)}: ${limitation}`,
        );
      files.push({ entry, name });
      contents.push({
        name: sourceName,
        path: name,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        role: nugetNupkgEntryRole(name),
        encrypted: entry.encrypted === true,
      });
    }
    const relsMembers = files.filter(
      (file) => opcPartNameKey(file.name) === "_rels/.rels",
    );
    if (relsMembers.length > 1)
      limitations.push(
        "More than one ZIP member is the OPC relationships part; relationships were not followed and the .nuspec was selected by ZIP name when possible.",
      );
    const rels = relsMembers.length === 1 ? relsMembers[0] : undefined;
    let relsTargets: OpcManifestTarget[] | undefined;
    if (rels?.entry.encrypted)
      limitations.push(
        "OPC relationships member is encrypted and was not extracted.",
      );
    else if (rels !== undefined)
      relsTargets = opcManifestTargets(
        await readMemberBytes(
          rels.entry,
          zipSignal,
          input.max_nuspec_bytes,
          "OPC relationships member",
        ),
        limitations,
      );
    const report = (
      nuspec: NugetNupkg["nuspec"],
      metadata = emptyNuspecMetadata(),
    ): NugetNupkg => ({
      artifact: {
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      },
      ...metadata,
      contents,
      nuspec,
      coverage: {
        status: listing.status,
        entries: contents.length,
        examined_nuspec_bytes: nuspec?.bytes ?? 0,
      },
      limitations,
    });
    const selected = findNuspec(files, relsTargets, limitations);
    if (selected === undefined) return report(null);
    if (selected.member.entry.encrypted) {
      limitations.push(
        `Selected .nuspec ${JSON.stringify(selected.member.name)} is encrypted and was not extracted.`,
      );
      return report({
        path: selected.member.name,
        bytes: null,
        source: selected.source,
      });
    }
    const nuspecBytes = await readMemberBytes(
      selected.member.entry,
      zipSignal,
      input.max_nuspec_bytes,
      "Selected .nuspec",
    );
    const nuspec = {
      path: selected.member.name,
      bytes: nuspecBytes.length,
      source: selected.source,
    };
    const decoded = await parseNuspecDocument(nuspecBytes, limitations, signal);
    const licenseIssue = licenseFileLimitation(decoded.license, contents);
    if (licenseIssue !== undefined) limitations.push(licenseIssue);
    return report(nuspec, decoded);
  } finally {
    subscription?.[Symbol.dispose]();
    await reader.close().catch(() => undefined);
  }
};

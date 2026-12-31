import { nonBlankString as commandTitleText } from "../domain/nonBlankString.js";
import { posix } from "node:path";
import { getNodeValue, parseTree, stripComments, visit } from "jsonc-parser";
import { addToMapSet } from "../domain/addToMapSet.js";
import { isDirectoryPathForm } from "../domain/artifactPathSyntax.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  decodeLimit,
  hostRangeErrorKind,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  ParseFailureError,
} from "../domain/parseFailure.js";
import {
  Uint8ArrayReader,
  ZipReader,
  type Entry,
  type FileEntry,
} from "@zip.js/zip.js";

import {
  ArtifactReaderFailure,
  checkZipPackageShortfall,
  zipDirectoryRecords,
  zipEntryNameLimitations,
  throwZipPackageFailure,
  ZIP_READER_OPTIONS,
  Zip64TailReader,
  ZIP_ZSTANDARD_WINDOW_CEILING,
  zipEntryPath,
  zipReaderListingCoverage,
  zipListingRecord,
  isZipFileEntry,
  readBoundedZipMember,
  zipMemberSize,
} from "../resources/index.js";
import {
  isXmlElement,
  parseXmlDocumentWithinNodeLimit,
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlTrimmedAttribute,
  xmlTrimmedDirectText,
} from "../domain/xmlDocument.js";
import {
  findDuplicateJsonMember,
  parseJsonWithDuplicatePolicy,
} from "../domain/jsonDuplicateMember.js";
import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import { countJsonValues } from "../domain/jsonValue.js";
import { decodeXmlPlistText } from "../domain/propertyListXmlText.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { zipLogicalPath } from "../domain/zipLogicalPath.js";
import {
  hasZipSignature,
  zipPackageTruncation,
} from "../domain/zipPackageFormat.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { boundedList } from "../domain/boundedList.js";
import {
  VSIX_COMMANDS_CAP,
  VSIX_PACKAGE_FORMAT,
  isVsixInterestingMemberKind,
  vsixActivationIsEager,
  vsixMemberMagicKind,
  vsixPackagePathKind,
  vsixPackagePathTraverses,
  type InspectVsixPackageInput,
  type VsixMemberKind,
  type VsixPackage,
} from "../domain/vsix/vsixPackage.js";

export const VSIX_LIMITATIONS = {
  noExecution:
    "This workflow reads the .vsix ZIP, extension.vsixmanifest and extension/package.json without installing, executing, or contacting a marketplace.",
  signaturesUnverified:
    "Signature files are reported as present or absent; this workflow does not verify signatures.",
  memberKinds:
    "Member kinds are derived from ZIP names and, for hashed members, from leading magic bytes; they are not a runtime load inventory.",
  noVsixmanifest: "No extension.vsixmanifest was selected.",
  malformedVsixmanifest:
    "The selected extension.vsixmanifest is not well-formed XML.",
  noPackageJson: "No extension/package.json was selected.",
  malformedPackageJson:
    "The selected extension/package.json is not well-formed JSON.",
  repeatedJsonKey: (path: string, offset: number): string =>
    `Member ${JSON.stringify(path)} has a repeated JSON key at UTF-16 offset ${String(offset)}. REA uses the last value of each repeated key.`,
  oversizedMainDirectoryPackageJson: (path: string, limit: number): string =>
    `Member ${JSON.stringify(path)} exceeds the ${String(limit)}-byte manifest budget and was not read, so the directory main is unresolved; its index files were not used.`,
  unreadMainDirectoryPackageJson: (path: string): string =>
    `Member ${JSON.stringify(path)} is encrypted or duplicated and was not read, so the directory main is unresolved; its index files were not used.`,
  overgrownMainDirectoryPackageJson: (path: string, limit: number): string =>
    `Member ${JSON.stringify(path)} exceeds max_json_values (${String(limit)}). The directory main is unresolved and its index files were skipped.`,
  malformedMainDirectoryPackageJson: (path: string): string =>
    `Member ${JSON.stringify(path)} is not a JSON object, so the directory main does not resolve; its index files were not used.`,
  entryPointCaseOnlyMatch: (path: string, member: string): string =>
    `Entry point ${JSON.stringify(path)} matches member ${JSON.stringify(member)} only when case is ignored; it is reported absent, as a case-sensitive file system would not load it.`,
  entryPointBackslash: (path: string): string =>
    `Entry point ${JSON.stringify(path)} contains a backslash and is reported absent, as Node on POSIX treats "\\" as a literal filename character.`,
  emptyContributesKey:
    "extension/package.json contributes has an empty key; it is not listed in contributes.keys.",
  duplicatePath: (path: string): string =>
    `ZIP member ${JSON.stringify(path)} appears more than once; later copies were inventoried and not used as the unique manifest path.`,
  caseOnlyPaths: (paths: readonly string[]): string =>
    `ZIP members ${paths.map((path) => JSON.stringify(path)).join(", ")} differ only in case; each was inventoried as its own member.`,
  manifestCaseOnlyMatch: (expected: string, member: string): string =>
    `ZIP member ${JSON.stringify(member)} matches ${JSON.stringify(expected)} only when case is ignored; it was not used as the manifest, as a case-sensitive file system would not load it.`,
  traverses: (name: string): string =>
    `ZIP member ${JSON.stringify(name)} leaves the package root and was not extracted.`,
  memberOversize: (path: string, maximum: number): string =>
    `Member ${JSON.stringify(path)} exceeds the ${String(maximum)}-byte hash budget and was listed without a digest.`,
  packageExpansionSpent: (path: string, maximum: number): string =>
    `Member ${JSON.stringify(path)} was listed without a digest because the package's ${String(maximum)}-byte total decode budget was spent.`,
} as const;

const BASE_LIMITATIONS = [
  VSIX_LIMITATIONS.noExecution,
  VSIX_LIMITATIONS.memberKinds,
  VSIX_LIMITATIONS.signaturesUnverified,
  "Directory ZIP markers are omitted from contents; only file members are listed.",
] as const;

const emptyKindCounts = (): VsixPackage["member_kind_counts"] => ({
  vsixmanifest: 0,
  package_json: 0,
  content_types: 0,
  opc: 0,
  signature: 0,
  javascript: 0,
  native_addon: 0,
  wasm: 0,
  executable: 0,
  shell_script: 0,
  nested_archive: 0,
  unknown: 0,
});

const nonempty = (value: unknown): string | null =>
  typeof value === "string" ? value.trim() || null : null;

const wrapZipFailure = (
  cause: unknown,
  signal: AbortSignal | undefined,
  compressionMethod?: number,
): never => {
  if (signal?.aborted === true && Object.is(cause, signal.reason))
    throw new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
      cause: signal.reason,
    });
  return throwZipPackageFailure(
    cause,
    VSIX_PACKAGE_FORMAT,
    "VS Code extension",
    compressionMethod,
  );
};

const readMemberBytes = async (
  entry: FileEntry,
  signal: AbortSignal | undefined,
  maximum: number,
  label: string,
  limitName: "max_manifest_bytes" | "max_member_bytes",
): Promise<Uint8Array> => {
  const exceeded = (required?: number) =>
    decodeLimit(
      VSIX_PACKAGE_FORMAT,
      `${label} exceeds the ${String(maximum)}-byte budget.`,
      {
        name: limitName,
        maximum,
        ...(required === undefined ? {} : { required }),
      },
    );
  try {
    return await readBoundedZipMember(entry, signal, maximum, exceeded);
  } catch (cause: unknown) {
    return wrapZipFailure(cause, signal, entry.compressionMethod);
  }
};

const DEFAULT_COMMAND_TITLES_PATH = "extension/package.nls.json";
const CATALOG_JSONC_OPTIONS = { allowTrailingComma: true };

class InvalidCommandTitleCatalog extends SyntaxError {}

const commandTitleKey = (title: string | null): string | undefined =>
  title !== null &&
  title.length > 2 &&
  title.startsWith("%") &&
  title.endsWith("%")
    ? title.slice(1, -1)
    : undefined;

const addDefaultCommandTitles = (
  contributes: VsixPackage["contributes"],
  text: string,
  budgets: Pick<
    InspectVsixPackageInput,
    "max_json_values" | "max_manifest_bytes"
  >,
  limitations: string[],
): VsixPackage["contributes"] => {
  const maximum = budgets.max_manifest_bytes;
  if (
    countJsonValues(stripComments(text, " "), budgets.max_json_values) >
    budgets.max_json_values
  ) {
    limitations.push(
      `Default command titles from ${DEFAULT_COMMAND_TITLES_PATH} exceed max_json_values (${String(budgets.max_json_values)}). The original titles are retained.`,
    );
    return contributes;
  }
  let messages: unknown;
  try {
    messages = JSON.parse(text) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    try {
      visit(
        text,
        {
          onError: () => {
            throw new InvalidCommandTitleCatalog();
          },
        },
        CATALOG_JSONC_OPTIONS,
      );
      const root = parseTree(text, undefined, CATALOG_JSONC_OPTIONS);
      if (root?.type === "object") messages = getNodeValue(root);
    } catch (cause) {
      if (cause instanceof InvalidCommandTitleCatalog) {
        limitations.push(
          `Could not parse default command titles from ${DEFAULT_COMMAND_TITLES_PATH}: invalid JSONC.`,
        );
        return contributes;
      }
      if (hostRangeErrorKind(cause) !== "stack-overflow") throw cause;
      limitations.push(
        `Could not parse default command titles from ${DEFAULT_COMMAND_TITLES_PATH} within the JSONC nesting capacity.`,
      );
      return contributes;
    }
  }
  if (!isRecord(messages)) {
    limitations.push(
      `Could not parse default command titles from ${DEFAULT_COMMAND_TITLES_PATH} within the manifest JSON allowance.`,
    );
    return contributes;
  }
  const budget = new Budget(maximum);
  let omitted = false;
  const commands = contributes.commands.map((row) => {
    const key = commandTitleKey(row.title);
    if (key === undefined || !Object.hasOwn(messages, key)) return row;
    const translated = messages[key];
    const value = commandTitleText(
      isRecord(translated) ? translated.message : translated,
    );
    if (value === null) return row;
    if (!budget.tryCharge(jsonStringByteLength(value, budget.remaining))) {
      omitted = true;
      return row;
    }
    return { ...row, default_title: value };
  });
  if (omitted)
    limitations.push(
      `Some default command titles exceed the ${String(maximum)}-byte manifest budget for delivered title text.`,
    );
  return { ...contributes, commands };
};

const parseExtensionList = (value: unknown): string[] => {
  const items = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(items)) return [];
  const ids = new Set<string>();
  for (const item of items) {
    const id = nonempty(item);
    if (id !== null) ids.add(id);
  }
  return [...ids];
};

const asLiteralStringArray = (value: unknown): string[] => {
  const items = typeof value === "string" ? [value] : value;
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string" || item === "" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
};

const capabilityValue = (
  value: unknown,
): VsixPackage["capabilities"]["untrusted_workspaces"] => {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean")
    return { supported: value ? "true" : "false", description: null };
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : { supported: trimmed, description: null };
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const supported =
    typeof record.supported === "boolean"
      ? record.supported
        ? "true"
        : "false"
      : nonempty(record.supported);
  const description = nonempty(record.description);
  if (supported === null && description === null) return null;
  return { supported, description };
};

const ENTRY_OR_ENTRY_LIST_CONTRIBUTIONS: ReadonlySet<string> = new Set([
  "commands",
  "configuration",
  "keybindings",
]);

const contributionEntries = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : isRecord(value) ? [value] : [];

const contributeCount = (name: string, value: unknown): number => {
  if (ENTRY_OR_ENTRY_LIST_CONTRIBUTIONS.has(name))
    return contributionEntries(value).length;
  if (Array.isArray(value)) return value.length;
  if (isRecord(value)) return Object.keys(value).length;
  return 1;
};

type PackageJsonEntry =
  | { readonly kind: "resolved"; readonly path: string }
  | { readonly kind: "escaped"; readonly path: string };

const packageJsonEntryPath = (
  field: "main" | "browser",
  value: unknown,
): PackageJsonEntry | null => {
  if (typeof value !== "string" || value === "") return null;
  const relative = value.replace(/^\/+/u, "");
  const segments: string[] = [];
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined)
      return { kind: "escaped", path: `extension/${relative}` };
  }
  const path =
    segments.length === 0 ? "extension" : `extension/${segments.join("/")}`;
  return {
    kind: "resolved",
    path: field === "browser" && value.endsWith("/") ? `${path}/` : path,
  };
};

const NODE_FILE_CANDIDATES = ["", ".js", ".json", ".node"] as const;
const NODE_INDEX_CANDIDATES = [
  "/index.js",
  "/index.json",
  "/index.node",
] as const;

const resolveEntryPoint = (
  declared: string,
  suffixes: readonly string[],
  pathCounts: ReadonlyMap<string, number>,
): { path: string; present: boolean } => {
  for (const suffix of suffixes) {
    const candidate = `${declared}${suffix}`;
    if (pathCounts.has(candidate)) return { path: candidate, present: true };
  }
  return { path: declared, present: false };
};

const caseOnlyEntryPointMatch = (
  declared: string,
  suffixes: readonly string[],
  foldedMemberPaths: ReadonlyMap<string, string>,
): string | undefined => {
  for (const suffix of suffixes) {
    const candidate = `${declared}${suffix}`;
    const member = foldedMemberPaths.get(candidate.toLowerCase());
    if (member !== undefined && member !== candidate) return member;
  }
  return undefined;
};

type DirectoryManifestMain =
  | {
      readonly kind: "main";
      readonly path: string;
      readonly directoryOnly: boolean;
    }
  | { readonly kind: "none" }
  | { readonly kind: "malformed" }
  | { readonly kind: "unread" };

const directoryMainStopsLookup = (main: DirectoryManifestMain): boolean =>
  main.kind === "malformed" || main.kind === "unread";

const parsePackageObject = (
  text: string,
  path: string,
  limitations: string[],
): Record<string, unknown> | undefined => {
  const parsed = parseJsonWithDuplicatePolicy(text, "last-wins");
  if (!parsed.ok || !isRecord(parsed.value)) return undefined;
  const duplicate = findDuplicateJsonMember(text);
  if (duplicate !== undefined) {
    const warning = VSIX_LIMITATIONS.repeatedJsonKey(path, duplicate.offset);
    if (!limitations.includes(warning)) limitations.push(warning);
  }
  return parsed.value;
};

const directoryManifestMain = (
  directory: string,
  text: string,
  maximumValues: number,
  limitations: string[],
): DirectoryManifestMain => {
  if (countJsonValues(text, maximumValues) > maximumValues)
    return { kind: "unread" };
  const record = parsePackageObject(
    text,
    `${directory}/package.json`,
    limitations,
  );
  if (record === undefined) return { kind: "malformed" };
  const main = record.main;
  if (typeof main !== "string" || main === "") return { kind: "none" };
  if (main.startsWith("/")) return { kind: "none" };
  const segments: string[] = [];
  const joined = `${directory}/${main}`;
  for (const segment of joined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.length <= 1) return { kind: "none" };
    else segments.pop();
  }
  return segments.length === 0
    ? { kind: "none" }
    : {
        kind: "main",
        path: segments.join("/"),
        directoryOnly: segments.length === 1 && segments[0] === "extension",
      };
};

type EntryPointLookup = readonly [path: string, suffixes: readonly string[]];

const nodeEntryPointLookups = (
  declared: string,
  directoryMain: DirectoryManifestMain,
  directoryOnly: boolean,
): EntryPointLookup[] => {
  const lookups: EntryPointLookup[] = [];
  if (!directoryOnly) lookups.push([declared, NODE_FILE_CANDIDATES]);
  if (directoryMainStopsLookup(directoryMain)) return lookups;
  if (directoryMain.kind === "main") {
    if (!directoryMain.directoryOnly)
      lookups.push([directoryMain.path, NODE_FILE_CANDIDATES]);
    lookups.push([directoryMain.path, NODE_INDEX_CANDIDATES]);
  }
  lookups.push([declared, NODE_INDEX_CANDIDATES]);
  return lookups;
};

const sameIdSet = (
  left: readonly string[],
  right: readonly string[],
): boolean => {
  if (left.length !== right.length) return false;
  const other = new Set(right);
  return left.every((id) => other.has(id));
};

const unixExecutable = (entry: FileEntry): boolean => {
  const attributes =
    "externalFileAttribute" in entry
      ? Number(
          (entry as FileEntry & { readonly externalFileAttribute?: number })
            .externalFileAttribute,
        )
      : "externalFileAttributes" in entry
        ? Number(
            (entry as FileEntry & { readonly externalFileAttributes?: number })
              .externalFileAttributes,
          )
        : NaN;
  if (!Number.isSafeInteger(attributes) || attributes < 0) return false;
  const mode = (attributes >>> 16) & 0xffff;
  const type = mode & 0o170000;
  if (type !== 0 && type !== 0o100000) return false;
  return (mode & 0o111) !== 0;
};

interface ParsedVsixManifest {
  readonly identity: VsixPackage["vsix_identity"];
  readonly engine: string | null;
  readonly extensionDependencies: string[] | null;
  readonly extensionPack: string[] | null;
  readonly extensionKind: string[];
  readonly assets: VsixPackage["assets"];
}

const parseVsixManifestDocument = (
  xml: string,
  maximumNodes: number,
  limitations: string[],
  foldedMemberPaths: ReadonlyMap<string, string>,
): ParsedVsixManifest => {
  const empty: ParsedVsixManifest = {
    identity: null,
    engine: null,
    extensionDependencies: null,
    extensionPack: null,
    extensionKind: [],
    assets: [],
  };
  const parsed = parseXmlDocumentWithinNodeLimit(xml, {
    maximumNodes,
    lineEndings: "normalize",
  });
  if (!parsed.ok && parsed.error.kind === "limit") throw parsed.error;
  if (!parsed.ok && parsed.error.kind === "node-limit")
    throw decodeLimit(
      VSIX_PACKAGE_FORMAT,
      `Selected extension.vsixmanifest holds more than ${String(parsed.error.maximum)} XML nodes, above the node allowance for its document tree.`,
      {
        name: "xml_nodes",
        maximum: parsed.error.maximum,
        lowerBound: parsed.error.required,
      },
    );
  if (!parsed.ok) {
    limitations.push(
      parsed.error.kind === "unsupported"
        ? "The selected extension.vsixmanifest declares a document type, which is unsupported."
        : VSIX_LIMITATIONS.malformedVsixmanifest,
    );
    return empty;
  }
  const root = parsed.value.documentElement;
  if (!isXmlElement(root) || root.localName !== "PackageManifest") {
    limitations.push(
      "The selected extension.vsixmanifest root element is not PackageManifest.",
    );
    return empty;
  }
  const namespace = root.namespaceURI ?? "";
  const metadata = xmlFirstChildNamed(root, "Metadata", namespace);
  const metadataChild = (name: string) =>
    metadata === undefined
      ? undefined
      : xmlFirstChildNamed(metadata, name, namespace);
  const identityElement = metadataChild("Identity");
  const properties = metadataChild("Properties");
  const propertyById = new Map<string, string>();
  const conflicting = new Set<string>();
  if (properties !== undefined)
    for (const property of xmlChildrenNamed(
      properties,
      "Property",
      namespace,
    )) {
      const id = xmlTrimmedAttribute(property, "Id");
      const value = xmlTrimmedAttribute(property, "Value");
      if (id === null || value === null) continue;
      const first = propertyById.get(id);
      if (first === undefined) propertyById.set(id, value);
      else if (first !== value) conflicting.add(id);
    }
  const propertyValue = (id: string) => {
    if (conflicting.has(id))
      limitations.push(
        `The extension.vsixmanifest property ${id} has conflicting values. REA uses the first nonempty value.`,
      );
    return propertyById.get(id);
  };
  const assetsElement = xmlFirstChildNamed(root, "Assets", namespace);
  const assets: VsixPackage["assets"] =
    assetsElement === undefined
      ? []
      : xmlChildrenNamed(assetsElement, "Asset", namespace).map((asset) => {
          const path = xmlTrimmedAttribute(asset, "Path");
          const logical = path === null ? null : zipLogicalPath(path);
          return {
            type: xmlTrimmedAttribute(asset, "Type"),
            path,
            present:
              logical === null
                ? null
                : foldedMemberPaths.has(logical.toLowerCase()),
          };
        });
  const displayName = xmlTrimmedDirectText(metadataChild("DisplayName"));
  const description = xmlTrimmedDirectText(metadataChild("Description"));
  const identityAttribute = (name: string) =>
    identityElement === undefined
      ? null
      : xmlTrimmedAttribute(identityElement, name);
  return {
    identity:
      identityElement === undefined &&
      displayName === null &&
      description === null
        ? null
        : {
            id: identityAttribute("Id"),
            version: identityAttribute("Version"),
            publisher: identityAttribute("Publisher"),
            target_platform: identityAttribute("TargetPlatform"),
            display_name: displayName,
            description,
          },
    engine: propertyValue("Microsoft.VisualStudio.Code.Engine") ?? null,
    extensionDependencies: parseExtensionList(
      propertyValue("Microsoft.VisualStudio.Code.ExtensionDependencies"),
    ),
    extensionPack: parseExtensionList(
      propertyValue("Microsoft.VisualStudio.Code.ExtensionPack"),
    ),
    extensionKind: parseExtensionList(
      propertyValue("Microsoft.VisualStudio.Code.ExtensionKind"),
    ),
    assets,
  };
};

interface ParsedPackageJson {
  readonly identity: NonNullable<VsixPackage["package_identity"]>;
  readonly engine: string | null;
  readonly main: PackageJsonEntry | null;
  readonly mainDirectoryOnly: boolean;
  readonly browser: PackageJsonEntry | null;
  readonly activationEvents: string[];
  readonly contributes: VsixPackage["contributes"];
  readonly extensionDependencies: string[];
  readonly extensionPack: string[];
  readonly extensionKind: string[];
  readonly capabilities: VsixPackage["capabilities"];
  readonly enabledApiProposals: string[];
}

const parsePackageJsonDocument = (
  text: string,
  limitations: string[],
): ParsedPackageJson | undefined => {
  const record = parsePackageObject(
    text,
    "extension/package.json",
    limitations,
  );
  if (record === undefined) {
    limitations.push(VSIX_LIMITATIONS.malformedPackageJson);
    return undefined;
  }
  const engines = isRecord(record.engines) ? record.engines : undefined;
  const engine = nonempty(engines?.vscode);
  const contributesRaw = isRecord(record.contributes)
    ? record.contributes
    : undefined;
  const entries =
    contributesRaw === undefined ? [] : Object.entries(contributesRaw);
  if (entries.some(([name]) => name.length === 0))
    limitations.push(VSIX_LIMITATIONS.emptyContributesKey);
  const commandRows = contributionEntries(contributesRaw?.commands);
  const keys = entries
    .filter(([name]) => name.length > 0)
    .map(([name, item]) => ({ name, count: contributeCount(name, item) }));
  const listedCommands = boundedList(commandRows, VSIX_COMMANDS_CAP);
  const commands = listedCommands.items.map((command) => {
    if (!isRecord(command)) return { command: null, title: null };
    return {
      command:
        typeof command.command === "string" && command.command !== ""
          ? command.command
          : null,
      title: commandTitleText(command.title),
    };
  });
  const capabilities = isRecord(record.capabilities)
    ? record.capabilities
    : undefined;
  return {
    identity: {
      name: nonempty(record.name),
      publisher: nonempty(record.publisher),
      version: nonempty(record.version),
    },
    engine,
    main: packageJsonEntryPath("main", record.main),
    mainDirectoryOnly:
      typeof record.main === "string" && isDirectoryPathForm(record.main),
    browser: packageJsonEntryPath("browser", record.browser),
    activationEvents: asLiteralStringArray(record.activationEvents),
    contributes: {
      keys,
      commands,
      commands_total: commandRows.length,
      commands_omitted: listedCommands.omitted,
    },
    extensionDependencies: parseExtensionList(record.extensionDependencies),
    extensionPack: parseExtensionList(record.extensionPack),
    extensionKind: parseExtensionList(record.extensionKind),
    capabilities: {
      untrusted_workspaces: capabilityValue(capabilities?.untrustedWorkspaces),
      virtual_workspaces: capabilityValue(capabilities?.virtualWorkspaces),
    },
    enabledApiProposals: asLiteralStringArray(record.enabledApiProposals),
  };
};

const identityDisagreements = (
  vsix: VsixPackage["vsix_identity"],
  pkg: VsixPackage["package_identity"],
): VsixPackage["identity_disagreements"] => {
  if (vsix === null || pkg === null) return [];
  const disagreements: VsixPackage["identity_disagreements"] = [];
  const expectedId =
    pkg.publisher !== null && pkg.name !== null
      ? `${pkg.publisher}.${pkg.name}`
      : pkg.name;
  const fields = [
    ["id", vsix.id, expectedId],
    ["publisher", vsix.publisher, pkg.publisher],
    ["version", vsix.version, pkg.version],
  ] as const;
  for (const [field, manifestValue, packageValue] of fields) {
    if (
      manifestValue !== null &&
      packageValue !== null &&
      manifestValue !== packageValue &&
      (field !== "id" || manifestValue !== pkg.name)
    )
      disagreements.push({
        field,
        vsixmanifest: manifestValue,
        package_json: packageValue,
      });
  }
  return disagreements;
};

const resolveKind = (
  pathKind: VsixMemberKind,
  magicKind: VsixMemberKind | undefined,
): { kind: VsixMemberKind; classification: "observed" | "inferred" } => {
  if (magicKind === undefined)
    return { kind: pathKind, classification: "inferred" };
  if (pathKind === "unknown" || pathKind === magicKind)
    return { kind: magicKind, classification: "observed" };
  if (pathKind === "native_addon" && magicKind === "executable")
    return { kind: "native_addon", classification: "observed" };
  return { kind: pathKind, classification: "inferred" };
};

interface InventoriedMember {
  readonly entry: FileEntry;
  readonly sourceName: string;
  readonly path: string;
  readonly kind: VsixMemberKind;
  readonly traverses: boolean;
  readonly encrypted: boolean;
}

export const parseVsixPackage = async (
  bytes: Uint8Array,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectVsixPackageInput,
  signal?: AbortSignal,
): Promise<VsixPackage> => {
  if (bytes.length !== artifact.bytes)
    throw malformedInput(
      VSIX_PACKAGE_FORMAT,
      "Selected artifact length disagrees with the retained bytes.",
    );
  const truncation = await zipPackageTruncation(bytes, artifact.bytes);
  if (truncation !== undefined)
    throw truncatedInput(
      VSIX_PACKAGE_FORMAT,
      `VS Code extension ${truncation.reason}.`,
      {
        offset: 0,
        field: "header",
        extent: truncation.extent,
      },
    );
  if (!hasZipSignature(bytes))
    throw unrecognizedInput(
      VSIX_PACKAGE_FORMAT,
      "Selected file is not a ZIP archive (VS Code .vsix).",
    );
  const zipSource = new Uint8ArrayReader(bytes);
  const reader = new ZipReader(
    new Zip64TailReader(zipSource),
    ZIP_READER_OPTIONS,
  );
  const limitations: string[] = [...BASE_LIMITATIONS];
  try {
    const entries: Entry[] = [];
    try {
      for await (const { entry, declaredEntries } of zipDirectoryRecords(
        reader,
        signal === undefined ? {} : { signal },
      )) {
        if (entries.length >= input.max_entries)
          throw decodeLimit(
            VSIX_PACKAGE_FORMAT,
            `VS Code extension ZIP declares ${String(declaredEntries)} entries, above the ${String(input.max_entries)}-entry budget.`,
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
        VSIX_PACKAGE_FORMAT,
        input.max_entries,
        signal,
      );
      return wrapZipFailure(cause, signal);
    }
    const listing = await zipReaderListingCoverage(
      reader,
      entries.map(zipListingRecord),
      bytes.length,
      (at, length) => Promise.resolve(bytes.subarray(at, at + length)),
    );
    limitations.push(...listing.limitations);
    const files: InventoriedMember[] = [];
    const contents: VsixPackage["contents"] = [];
    const pathCounts = new Map<string, number>();
    const caseVariants = new Map<string, Set<string>>();
    const foldedMemberPaths = new Map<string, string>();
    for (const entry of entries) {
      if (!isZipFileEntry(entry)) continue;
      const sourceName = zipEntryPath(entry);
      const path = zipLogicalPath(sourceName);
      if (path === "") continue;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(
          `ZIP member ${JSON.stringify(sourceName)}: ${limitation}`,
        );
      const traverses = vsixPackagePathTraverses(sourceName);
      if (traverses) limitations.push(VSIX_LIMITATIONS.traverses(sourceName));
      pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      const folded = path.toLowerCase();
      addToMapSet(caseVariants, folded, path);
      foldedMemberPaths.set(folded, path);
      const kind = vsixPackagePathKind(path);
      files.push({
        entry,
        sourceName,
        path,
        kind,
        traverses,
        encrypted: entry.encrypted === true,
      });
      contents.push({
        name: sourceName,
        path,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        encrypted: entry.encrypted === true,
        kind,
        traverses,
      });
    }
    const duplicatePaths = [...pathCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([path]) => path);
    for (const path of duplicatePaths)
      limitations.push(VSIX_LIMITATIONS.duplicatePath(path));
    for (const variants of caseVariants.values())
      if (variants.size > 1)
        limitations.push(VSIX_LIMITATIONS.caseOnlyPaths([...variants]));
    const uniqueByPath = (logical: string): InventoriedMember | undefined => {
      if (!pathCounts.has(logical))
        for (const member of caseVariants.get(logical.toLowerCase()) ?? [])
          limitations.push(
            VSIX_LIMITATIONS.manifestCaseOnlyMatch(logical, member),
          );
      if (pathCounts.get(logical) !== 1) return undefined;
      return files.find((file) => file.path === logical);
    };
    const vsixMember = uniqueByPath("extension.vsixmanifest");
    const packageMember = uniqueByPath("extension/package.json");
    let examined = 0;
    const readManifest = async (
      member: InventoriedMember | undefined,
      missing: string | undefined,
      textKind: "XML" | "JSON",
    ) => {
      if (member === undefined) {
        if (missing !== undefined) limitations.push(missing);
        return undefined;
      }
      let bytes: number | null = null;
      let text: string | undefined;
      if (member.traverses || member.encrypted) {
        limitations.push(
          member.encrypted
            ? `Selected ${member.path} is encrypted and was not extracted.`
            : VSIX_LIMITATIONS.traverses(member.sourceName),
        );
      } else {
        const decoded = await readMemberBytes(
          member.entry,
          signal,
          input.max_manifest_bytes,
          `Selected ${member.path}`,
          "max_manifest_bytes",
        );
        bytes = decoded.length;
        examined += bytes;
        try {
          text = decodeXmlPlistText(decoded);
        } catch {
          limitations.push(
            `The selected ${member.path} is not valid UTF-8 or BOM-marked UTF-16 ${textKind} text.`,
          );
        }
      }
      return { manifest: { path: member.path, bytes }, text };
    };
    const vsix = await readManifest(
      vsixMember,
      VSIX_LIMITATIONS.noVsixmanifest,
      "XML",
    );
    const vsixParsed =
      vsix?.text === undefined
        ? undefined
        : parseVsixManifestDocument(
            vsix.text,
            input.max_xml_nodes,
            limitations,
            foldedMemberPaths,
          );
    const packageManifest = await readManifest(
      packageMember,
      VSIX_LIMITATIONS.noPackageJson,
      "JSON",
    );
    const packageText = packageManifest?.text;
    let packageParsed: ParsedPackageJson | undefined;
    if (packageText !== undefined) {
      const values = countJsonValues(packageText, input.max_json_values);
      if (values > input.max_json_values)
        throw decodeLimit(
          VSIX_PACKAGE_FORMAT,
          `Selected extension/package.json holds more than ${String(input.max_json_values)} JSON values, above the value allowance for its parsed document.`,
          {
            name: "json_values",
            maximum: input.max_json_values,
            lowerBound: values,
          },
        );
      packageParsed = parsePackageJsonDocument(packageText, limitations);
    }
    let contributes = packageParsed?.contributes;
    if (
      contributes?.commands.some(
        ({ title }) => commandTitleKey(title) !== undefined,
      )
    ) {
      const member = uniqueByPath(DEFAULT_COMMAND_TITLES_PATH);
      if (member !== undefined) {
        try {
          const localized = await readManifest(member, undefined, "JSON");
          if (localized?.text !== undefined)
            contributes = addDefaultCommandTitles(
              contributes,
              localized.text,
              input,
              limitations,
            );
        } catch (cause: unknown) {
          const windowRefused =
            cause instanceof ArtifactReaderFailure &&
            cause.reason === "limit" &&
            cause.fixedAllowance === ZIP_ZSTANDARD_WINDOW_CEILING;
          if (
            signal?.aborted ||
            (!(cause instanceof ParseFailureError) && !windowRefused)
          )
            throw cause;
          limitations.push(
            `Could not read default command titles from ${DEFAULT_COMMAND_TITLES_PATH}: ${cause.message}`,
          );
        }
      }
    }
    const interestingMembers: VsixPackage["interesting_members"] = [];
    const kindCounts = emptyKindCounts();
    const expansion = new Budget(artifactExpansionBudgetBytes(bytes.length));
    for (const [index, file] of files.entries()) {
      let kind = file.kind;
      let classification: "observed" | "inferred" = "inferred";
      const modeExecutable = kind === "unknown" && unixExecutable(file.entry);
      const shouldHash = isVsixInterestingMemberKind(kind) || modeExecutable;
      let hashed: Uint8Array | undefined;
      if (shouldHash && !file.traverses && !file.encrypted) {
        const declared = zipMemberSize(file.entry.uncompressedSize);
        const allowance = Math.min(input.max_member_bytes, expansion.remaining);
        const unread = () =>
          allowance < input.max_member_bytes
            ? VSIX_LIMITATIONS.packageExpansionSpent(
                file.path,
                expansion.maximum,
              )
            : VSIX_LIMITATIONS.memberOversize(
                file.path,
                input.max_member_bytes,
              );
        if (
          (expansion.remaining === 0 && input.max_member_bytes > 0) ||
          (declared !== null && declared > allowance)
        ) {
          limitations.push(
            declared !== null && declared > input.max_member_bytes
              ? VSIX_LIMITATIONS.memberOversize(
                  file.path,
                  input.max_member_bytes,
                )
              : unread(),
          );
        } else {
          try {
            hashed = await readMemberBytes(
              file.entry,
              signal,
              allowance,
              `Member ${file.path}`,
              "max_member_bytes",
            );
            expansion.chargeOverCommitting(hashed.length);
          } catch (cause: unknown) {
            if (
              cause instanceof ParseFailureError &&
              cause.failure.kind === "limit" &&
              cause.failure.limit?.name === "max_member_bytes"
            ) {
              expansion.chargeOverCommitting(allowance);
              limitations.push(unread());
            } else throw cause;
          }
        }
      } else if (shouldHash && file.encrypted) {
        limitations.push(
          `Member ${JSON.stringify(file.path)} is encrypted and was not hashed.`,
        );
      }
      if (hashed !== undefined) {
        const magicKind = vsixMemberMagicKind(hashed);
        const resolved = resolveKind(
          modeExecutable && magicKind === undefined ? "executable" : kind,
          magicKind,
        );
        kind = resolved.kind;
        classification = resolved.classification;
        contents[index] = { ...contents[index]!, kind };
      } else if (modeExecutable) {
        kind = "executable";
        contents[index] = { ...contents[index]!, kind };
      }
      if (isVsixInterestingMemberKind(kind))
        interestingMembers.push({
          path: file.path,
          kind,
          bytes: hashed?.length ?? zipMemberSize(file.entry.uncompressedSize),
          sha256: hashed === undefined ? null : sha256Hex(hashed),
          classification,
        });
      kindCounts[kind] += 1;
    }
    const vsixIdentity = vsixParsed?.identity ?? null;
    const packageIdentity = packageParsed?.identity ?? null;
    const vsixEngine = vsixParsed?.engine ?? null;
    const packageEngine = packageParsed?.engine ?? null;
    const mainDeclared = packageParsed?.main ?? null;
    const browserDeclared = packageParsed?.browser ?? null;
    const mainPath =
      mainDeclared?.kind === "resolved" ? mainDeclared.path : null;
    const mainDirectoryOnly = packageParsed?.mainDirectoryOnly ?? false;
    const browserPath =
      browserDeclared?.kind === "resolved" ? browserDeclared.path : null;
    let mainDirectoryMain: DirectoryManifestMain = { kind: "none" };
    const mainManifestMatches =
      mainPath === null
        ? []
        : files.filter((file) => file.path === `${mainPath}/package.json`);
    const mainManifest =
      mainManifestMatches.length === 1 ? mainManifestMatches[0] : undefined;
    const directoryLookupApplies =
      mainPath !== null &&
      (mainDirectoryOnly ||
        !resolveEntryPoint(mainPath, NODE_FILE_CANDIDATES, pathCounts).present);
    if (
      directoryLookupApplies &&
      mainManifestMatches.length > 0 &&
      (mainManifest === undefined ||
        mainManifest.traverses ||
        mainManifest.encrypted)
    ) {
      mainDirectoryMain = { kind: "unread" };
      limitations.push(
        VSIX_LIMITATIONS.unreadMainDirectoryPackageJson(
          `${mainPath}/package.json`,
        ),
      );
    } else if (
      mainManifest !== undefined &&
      mainPath !== null &&
      directoryLookupApplies
    ) {
      let decoded: Uint8Array | undefined;
      try {
        decoded = await readMemberBytes(
          mainManifest.entry,
          signal,
          input.max_manifest_bytes,
          `Member ${mainManifest.path}`,
          "max_manifest_bytes",
        );
      } catch (cause: unknown) {
        if (!(
          cause instanceof ParseFailureError &&
          cause.failure.kind === "limit" &&
          cause.failure.limit?.name === "max_manifest_bytes"
        ))
          throw cause;
        mainDirectoryMain = { kind: "unread" };
        limitations.push(
          VSIX_LIMITATIONS.oversizedMainDirectoryPackageJson(
            mainManifest.path,
            input.max_manifest_bytes,
          ),
        );
      }
      if (decoded !== undefined) {
        examined += decoded.length;
        let text: string | undefined;
        try {
          text = decodeStrictUtf8(decoded, "strip-signature");
        } catch {
          text = undefined;
        }
        mainDirectoryMain =
          text === undefined
            ? { kind: "malformed" }
            : directoryManifestMain(
                mainPath,
                text,
                input.max_json_values,
                limitations,
              );
        if (mainDirectoryMain.kind === "unread")
          limitations.push(
            VSIX_LIMITATIONS.overgrownMainDirectoryPackageJson(
              mainManifest.path,
              input.max_json_values,
            ),
          );
        if (mainDirectoryMain.kind === "malformed")
          limitations.push(
            VSIX_LIMITATIONS.malformedMainDirectoryPackageJson(
              mainManifest.path,
            ),
          );
      }
    }
    const declaredIds = (
      vsixmanifest: string[] | null,
      packageJson: string[] | null,
    ): VsixPackage["extension_dependencies"] => ({
      vsixmanifest,
      package_json: packageJson,
      disagreement:
        vsixmanifest !== null &&
        packageJson !== null &&
        !sameIdSet(vsixmanifest, packageJson),
    });
    const extensionDependencies = declaredIds(
      vsixParsed?.extensionDependencies ?? null,
      packageParsed?.extensionDependencies ?? null,
    );
    const extensionPack = declaredIds(
      vsixParsed?.extensionPack ?? null,
      packageParsed?.extensionPack ?? null,
    );
    const resolve = (
      declared: string,
      lookups: readonly EntryPointLookup[],
    ) => {
      for (const [path, suffixes] of lookups) {
        const entry = resolveEntryPoint(path, suffixes, pathCounts);
        if (entry.present) return entry;
      }
      const backslashPath = declared.includes("\\")
        ? declared
        : lookups.find(([path]) => path.includes("\\"))?.[0];
      if (backslashPath !== undefined)
        limitations.push(VSIX_LIMITATIONS.entryPointBackslash(backslashPath));
      for (const [path, suffixes] of lookups) {
        const member = caseOnlyEntryPointMatch(
          path,
          suffixes,
          foldedMemberPaths,
        );
        if (member === undefined) continue;
        limitations.push(
          VSIX_LIMITATIONS.entryPointCaseOnlyMatch(path, member),
        );
        break;
      }
      return { path: declared, present: false };
    };
    const mainEntry =
      mainDeclared === null
        ? null
        : mainPath === null
          ? { path: mainDeclared.path, present: false }
          : resolve(
              mainPath,
              nodeEntryPointLookups(
                mainPath,
                mainDirectoryMain,
                mainDirectoryOnly,
              ),
            );
    const browserSuffix =
      browserPath !== null && posix.extname(browserPath) === "" ? ".js" : "";
    const browserEntry =
      browserDeclared === null
        ? null
        : browserPath === null || browserPath === "extension"
          ? { path: browserDeclared.path, present: false }
          : resolve(browserPath, [[browserPath, [browserSuffix]]]);
    const signatures = {
      p7s: foldedMemberPaths.has("extension.signature.p7s"),
      manifest: foldedMemberPaths.has(".signature.manifest"),
    };
    return {
      artifact: {
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      },
      vsix_identity: vsixIdentity,
      package_identity: packageIdentity,
      identity_disagreements: identityDisagreements(
        vsixIdentity,
        packageIdentity,
      ),
      engine: {
        vsixmanifest: vsixEngine,
        package_json: packageEngine,
        disagreement:
          vsixEngine !== null &&
          packageEngine !== null &&
          vsixEngine !== packageEngine,
      },
      target_platform: vsixIdentity?.target_platform ?? null,
      entry_points: {
        main: mainEntry,
        browser: browserEntry,
      },
      activation_events: (packageParsed?.activationEvents ?? []).map(
        (event) => ({
          event,
          eager: vsixActivationIsEager(event),
        }),
      ),
      contributes: contributes ?? {
        keys: [],
        commands: [],
        commands_total: 0,
        commands_omitted: 0,
      },
      extension_dependencies: extensionDependencies,
      extension_pack: extensionPack,
      extension_kind:
        (packageParsed?.extensionKind.length ?? 0) > 0
          ? (packageParsed?.extensionKind ?? [])
          : (vsixParsed?.extensionKind ?? []),
      capabilities: packageParsed?.capabilities ?? {
        untrusted_workspaces: null,
        virtual_workspaces: null,
      },
      enabled_api_proposals: packageParsed?.enabledApiProposals ?? [],
      assets: vsixParsed?.assets ?? [],
      signatures,
      contents,
      member_kind_counts: kindCounts,
      interesting_members: interestingMembers,
      duplicate_paths: duplicatePaths,
      vsixmanifest: vsix?.manifest ?? null,
      package_json: packageManifest?.manifest ?? null,
      coverage: {
        status: listing.status,
        entries: contents.length,
        examined_manifest_bytes: examined,
      },
      limitations,
    };
  } finally {
    await reader.close().catch(() => undefined);
  }
};

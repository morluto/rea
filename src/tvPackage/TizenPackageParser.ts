import type { Element as XmlElement } from "@xmldom/xmldom";
import { posix } from "node:path";
import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";

import {
  ZIP_READER_OPTIONS,
  isZipFileEntry,
  readBoundedZipMember,
  throwZipPackageFailure,
  zipEntryNameLimitations,
  zipEntryPath,
  zipListingCoverage,
  zipLocalRecord,
  zipMemberSize,
} from "../resources/index.js";
import { accountZipMemberRegion } from "../domain/zip/zipMemberRegion.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import {
  isXmlElement,
  xmlChildElements,
  parseXmlDocumentWithinNodeLimit,
  xmlFirstChildNamed,
  xmlTrimmedAttribute,
  xmlTrimmedDirectText,
} from "../domain/xmlDocument.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { boundedList } from "../domain/boundedList.js";
import {
  decodeLimit,
  malformedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  MAX_TV_PACKAGE_MANIFEST_XML_NODES,
  TIZEN_PACKAGE_FORMAT,
  isTvInterestingMemberKind,
  tvMemberMagicKind,
  tvPackageLogicalPath,
  tvPackagePathKind,
  tvPackagePathTraverses,
  type InspectTizenPackageInput,
  type TizenPackage,
  type TvMemberKind,
} from "../domain/tvPackage/tvPackage.js";

export const TIZEN_LIMITATIONS = {
  noExecution:
    "This workflow reads the .wgt ZIP, config.xml and signature XMLs without installing, executing, or contacting a TV or app store.",
  signaturesUnverified:
    "Signature files are reported as present or absent with referenced URIs; this workflow does not verify XML signatures.",
  memberKinds:
    "Member kinds are derived from ZIP paths and, for hashed members, from leading magic bytes.",
  noConfigXml: "No config.xml was found in the .wgt package.",
  configXmlBeyondLimit:
    "config.xml appears beyond the max_entries limit and was not parsed.",
  malformedConfigXml: "config.xml is not well-formed XML.",
  malformedSignatureXml: (path: string): string =>
    `Signature ${JSON.stringify(path)} is not well-formed XML.`,
  encryptedConfigXml: "config.xml is encrypted and could not be read.",
  encryptedSignatureXml: (path: string): string =>
    `Signature ${JSON.stringify(path)} is encrypted and could not be read.`,
  duplicatePath: (path: string): string =>
    `Duplicate ZIP member path ${JSON.stringify(path)}; manifest selection refuses ambiguous duplicates.`,
  oversizedManifest: (path: string, limit: number): string =>
    `Manifest ${JSON.stringify(path)} exceeds the ${String(limit)}-byte manifest budget and was not read.`,
  overgrownManifest: (path: string, limit: number): string =>
    `Manifest ${JSON.stringify(path)} exceeds ${String(limit)} XML nodes and was not parsed.`,
  traversalMember: (path: string): string =>
    `Member ${JSON.stringify(path)} contains a path-traversal or rooted segment.`,
} as const;

const xmlDescendantsNamed = (
  root: XmlElement,
  localName: string,
): XmlElement[] => {
  const matches: XmlElement[] = [];
  const stack: XmlElement[] = xmlChildElements(root);
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.localName === localName) {
      matches.push(current);
    }
    for (
      let child = current.lastChild;
      child !== null;
      child = child.previousSibling
    ) {
      if (isXmlElement(child)) stack.push(child);
    }
  }
  return matches;
};

const xmlChildLocal = (
  parent: XmlElement,
  localName: string,
): XmlElement | null => {
  const direct = xmlFirstChildNamed(parent, localName);
  if (direct !== undefined) return direct;
  for (const child of xmlChildElements(parent)) {
    if (child.localName === localName) {
      return child;
    }
  }
  return null;
};

const xmlChildrenLocal = (
  parent: XmlElement,
  localName: string,
): XmlElement[] =>
  xmlChildElements(parent).filter((child) => child.localName === localName);

const parseSubdomainsAttr = (value: string | null): boolean | null => {
  if (value === null) return null;
  if (value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  return null;
};

const parseConfigXmlFields = (
  root: XmlElement,
  memberPaths: ReadonlySet<string>,
  truncated: boolean,
) => {
  const widgetId = xmlTrimmedAttribute(root, "id");
  const widgetVersion = xmlTrimmedAttribute(root, "version");
  const nameEl = xmlChildLocal(root, "name");
  const name = nameEl === null ? null : xmlTrimmedDirectText(nameEl);
  const contentEl = xmlChildLocal(root, "content");
  const contentSrc =
    contentEl === null ? null : xmlTrimmedAttribute(contentEl, "src");
  let normalizedContentSrc: string | null = null;
  if (
    contentSrc !== null &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(contentSrc) &&
    !contentSrc.startsWith("/")
  ) {
    try {
      normalizedContentSrc = posix.normalize(
        tvPackageLogicalPath(
          decodeURIComponent(contentSrc.split(/[?#]/u, 1)[0]!),
        ),
      );
    } catch {
      // An invalid escape does not identify an archive member.
    }
  }
  const contentSrcPresent =
    normalizedContentSrc === null
      ? null
      : memberPaths.has(normalizedContentSrc)
        ? true
        : truncated
          ? null
          : false;

  const appEl = xmlChildLocal(root, "application");
  const tizenApplication =
    appEl === null
      ? null
      : {
          id: xmlTrimmedAttribute(appEl, "id"),
          package: xmlTrimmedAttribute(appEl, "package"),
          required_version: xmlTrimmedAttribute(appEl, "required_version"),
        };

  const privileges = xmlChildrenLocal(root, "privilege")
    .map((el) => xmlTrimmedAttribute(el, "name"))
    .filter((v): v is string => v !== null);
  const features = xmlChildrenLocal(root, "feature")
    .map((el) => xmlTrimmedAttribute(el, "name"))
    .filter((v): v is string => v !== null);
  const accessOrigins = xmlChildrenLocal(root, "access")
    .map((el) => {
      const origin = xmlTrimmedAttribute(el, "origin");
      if (origin === null) return null;
      return {
        origin,
        subdomains: parseSubdomainsAttr(xmlTrimmedAttribute(el, "subdomains")),
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  const metadata = xmlChildrenLocal(root, "metadata")
    .map((el) => {
      const key = xmlTrimmedAttribute(el, "key");
      const value = xmlTrimmedAttribute(el, "value");
      if (key === null || value === null) return null;
      return { key, value };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  const appControls = xmlChildrenLocal(root, "app-control").map((el) => ({
    operation: xmlTrimmedAttribute(
      xmlChildLocal(el, "operation") ?? el,
      "name",
    ),
    uri: xmlTrimmedAttribute(xmlChildLocal(el, "uri") ?? el, "name"),
    mime: xmlTrimmedAttribute(xmlChildLocal(el, "mime") ?? el, "name"),
    src: xmlTrimmedAttribute(xmlChildLocal(el, "src") ?? el, "name"),
  }));

  return {
    widget_id: widgetId,
    widget_version: widgetVersion,
    name,
    content_src: contentSrc,
    content_src_present: contentSrcPresent,
    tizen_application: tizenApplication,
    privileges,
    features,
    access_origins: accessOrigins,
    metadata,
    app_controls: appControls,
  };
};

export interface ParsedTizenArchive {
  readonly package_kind: "wgt";
  readonly config_xml: TizenPackage["config_xml"];
  readonly signatures: TizenPackage["signatures"];
  readonly contents: TizenPackage["contents"];
  readonly interesting_members: TizenPackage["interesting_members"];
  readonly coverage: TizenPackage["coverage"];
}

type TizenArchiveState = {
  selectedEntries: FileEntry[];
  limitations: Set<string>;
  duplicatePaths: Set<string>;
  memberPaths: Set<string>;
  contents: TizenPackage["contents"];
  entryByLogicalPath: Map<string, FileEntry>;
  encryptedEntries: number;
  unreadableEntries: number;
  examinedManifestBytes: number;
  configXml: TizenPackage["config_xml"];
  input: InspectTizenPackageInput;
  truncated: boolean;
  configXmlExists: boolean;
  readMember: (
    entry: FileEntry,
    maximum: number,
    name: "max_manifest_bytes" | "max_member_bytes",
  ) => Promise<Uint8Array>;
  distributorSignatures: string[];
  referencedUris: Set<string>;
  interestingItems: TizenPackage["interesting_members"];
  signal: AbortSignal | undefined;
};

const collectEntries = (state: TizenArchiveState) => {
  for (const entry of state.selectedEntries) {
    const rawPath = zipEntryPath(entry);
    const logicalPath = tvPackageLogicalPath(rawPath);
    if (tvPackagePathTraverses(rawPath)) {
      state.limitations.add(TIZEN_LIMITATIONS.traversalMember(rawPath));
    }
    if (!state.entryByLogicalPath.has(logicalPath)) {
      state.entryByLogicalPath.set(logicalPath, entry);
    }
    state.memberPaths.add(logicalPath);
    if (entry.encrypted) state.encryptedEntries += 1;
    const kind = tvPackagePathKind(logicalPath);
    const size = zipMemberSize(entry.uncompressedSize);
    const compressedSize = zipMemberSize(entry.compressedSize);
    if (size === null || compressedSize === null)
      throw malformedInput(TIZEN_PACKAGE_FORMAT, "Invalid ZIP member size.");
    state.contents.push({
      path: logicalPath,
      bytes: size,
      compressed_bytes: compressedSize,
      kind,
      encrypted: entry.encrypted,
    });
  }
};

const malformedConfig = (
  memberBytes: Uint8Array,
  digest: string,
): NonNullable<TizenPackage["config_xml"]> => ({
  present: true,
  path: "config.xml",
  bytes: memberBytes.byteLength,
  sha256: digest,
  well_formed: false,
  widget_id: null,
  widget_version: null,
  name: null,
  content_src: null,
  content_src_present: null,
  tizen_application: null,
  privileges: [],
  features: [],
  access_origins: [],
  metadata: [],
  app_controls: [],
});

const readConfig = async (state: TizenArchiveState) => {
  const configEntry = state.entryByLogicalPath.get("config.xml");
  if (configEntry === undefined) {
    state.limitations.add(
      state.configXmlExists
        ? TIZEN_LIMITATIONS.configXmlBeyondLimit
        : TIZEN_LIMITATIONS.noConfigXml,
    );
  } else if (state.duplicatePaths.has("config.xml")) {
    state.unreadableEntries += 1;
  } else if (configEntry.encrypted) {
    state.unreadableEntries += 1;
    state.limitations.add(TIZEN_LIMITATIONS.encryptedConfigXml);
  } else if (configEntry.uncompressedSize > state.input.max_manifest_bytes) {
    state.unreadableEntries += 1;
    state.limitations.add(
      TIZEN_LIMITATIONS.oversizedManifest(
        "config.xml",
        state.input.max_manifest_bytes,
      ),
    );
  } else {
    const memberBytes = await state.readMember(
      configEntry,
      state.input.max_manifest_bytes,
      "max_manifest_bytes",
    );
    state.examinedManifestBytes += memberBytes.byteLength;
    const digest = sha256Hex(memberBytes);
    const text = decodeUtf8PreservingBomOrNull(memberBytes);
    if (text === null) {
      state.unreadableEntries += 1;
      state.limitations.add(TIZEN_LIMITATIONS.malformedConfigXml);
      state.configXml = malformedConfig(memberBytes, digest);
    } else {
      try {
        const doc = parseXmlDocumentWithinNodeLimit(text, {
          maximumNodes: MAX_TV_PACKAGE_MANIFEST_XML_NODES,
          lineEndings: "normalize",
        });
        const widgetRoot =
          doc.ok && doc.value.documentElement?.localName === "widget"
            ? doc.value.documentElement
            : null;
        if (widgetRoot === null) {
          state.limitations.add(
            !doc.ok && doc.error.kind === "node-limit"
              ? TIZEN_LIMITATIONS.overgrownManifest(
                  "config.xml",
                  doc.error.maximum,
                )
              : TIZEN_LIMITATIONS.malformedConfigXml,
          );
          state.configXml = malformedConfig(memberBytes, digest);
        } else {
          state.configXml = {
            present: true,
            path: "config.xml",
            bytes: memberBytes.byteLength,
            sha256: digest,
            well_formed: true,
            ...parseConfigXmlFields(
              widgetRoot,
              state.memberPaths,
              state.truncated,
            ),
          };
        }
      } catch (cause) {
        if (
          cause instanceof Error &&
          "failure" in cause &&
          (cause as { failure?: { kind?: string } }).failure?.kind === "limit"
        ) {
          state.limitations.add(
            TIZEN_LIMITATIONS.overgrownManifest(
              "config.xml",
              MAX_TV_PACKAGE_MANIFEST_XML_NODES,
            ),
          );
        } else {
          state.limitations.add(TIZEN_LIMITATIONS.malformedConfigXml);
        }
        state.configXml = malformedConfig(memberBytes, digest);
      }
    }
  }
};

const readSignatures = async (state: TizenArchiveState) => {
  for (const [logicalPath, entry] of state.entryByLogicalPath) {
    if (
      logicalPath !== "author-signature.xml" &&
      !/^signature\d+\.xml$/iu.test(logicalPath)
    ) {
      continue;
    }
    if (logicalPath !== "author-signature.xml") {
      state.distributorSignatures.push(logicalPath);
    }
    if (
      entry.encrypted ||
      state.duplicatePaths.has(logicalPath) ||
      entry.uncompressedSize > state.input.max_manifest_bytes
    ) {
      state.unreadableEntries += 1;
      if (entry.encrypted) {
        state.limitations.add(
          TIZEN_LIMITATIONS.encryptedSignatureXml(logicalPath),
        );
      }
      if (entry.uncompressedSize > state.input.max_manifest_bytes) {
        state.limitations.add(
          TIZEN_LIMITATIONS.oversizedManifest(
            logicalPath,
            state.input.max_manifest_bytes,
          ),
        );
      }
      continue;
    }
    const sigBytes = await state.readMember(
      entry,
      state.input.max_manifest_bytes,
      "max_manifest_bytes",
    );
    state.examinedManifestBytes += sigBytes.byteLength;
    const sigText = decodeUtf8PreservingBomOrNull(sigBytes);
    const sigDoc =
      sigText === null
        ? null
        : parseXmlDocumentWithinNodeLimit(sigText, {
            maximumNodes: MAX_TV_PACKAGE_MANIFEST_XML_NODES,
            lineEndings: "normalize",
          });
    if (sigDoc?.ok && sigDoc.value.documentElement !== null) {
      for (const ref of xmlDescendantsNamed(
        sigDoc.value.documentElement,
        "Reference",
      )) {
        const uri = xmlTrimmedAttribute(ref, "URI");
        if (uri !== null && uri.length > 0) state.referencedUris.add(uri);
      }
    } else {
      state.unreadableEntries += 1;
      state.limitations.add(
        sigDoc !== null && !sigDoc.ok && sigDoc.error.kind === "node-limit"
          ? TIZEN_LIMITATIONS.overgrownManifest(
              logicalPath,
              sigDoc.error.maximum,
            )
          : TIZEN_LIMITATIONS.malformedSignatureXml(logicalPath),
      );
    }
  }
};

const collectInterestingMembers = async (state: TizenArchiveState) => {
  for (const item of state.contents) {
    const entry = state.entryByLogicalPath.get(item.path);
    let effectiveKind: TvMemberKind = item.kind;
    let memberHash: string | null = null;
    let memberByteCount: number | null = null;
    const shouldProbe =
      isTvInterestingMemberKind(item.kind) || item.kind === "unknown";
    if (
      shouldProbe &&
      entry !== undefined &&
      !entry.encrypted &&
      !state.duplicatePaths.has(item.path) &&
      entry.uncompressedSize <= state.input.max_member_bytes
    ) {
      try {
        const memberBytes = await state.readMember(
          entry,
          state.input.max_member_bytes,
          "max_member_bytes",
        );
        effectiveKind = tvMemberMagicKind(memberBytes, item.kind);
        if (isTvInterestingMemberKind(effectiveKind)) {
          memberHash = sha256Hex(memberBytes);
          memberByteCount = memberBytes.byteLength;
        }
      } catch (cause) {
        state.signal?.throwIfAborted();
        if (
          cause instanceof Error &&
          "failure" in cause &&
          (cause as { failure?: { kind?: string } }).failure?.kind === "limit"
        )
          throw cause;
        state.unreadableEntries += 1;
      }
    }
    if (isTvInterestingMemberKind(effectiveKind)) {
      state.interestingItems.push({
        path: item.path,
        kind: effectiveKind,
        bytes: memberByteCount,
        sha256: memberHash,
      });
    }
  }
};

const createMemberReader = (
  bytes: Uint8Array,
  signal?: AbortSignal,
): TizenArchiveState["readMember"] => {
  const expansionBudget = new Budget(
    artifactExpansionBudgetBytes(bytes.byteLength),
  );
  return async (
    entry: FileEntry,
    maximum: number,
    name: "max_manifest_bytes" | "max_member_bytes",
  ) => {
    const limit = Math.min(maximum, expansionBudget.remaining);
    const result = await readBoundedZipMember(
      entry,
      signal,
      limit,
      (required) =>
        decodeLimit(TIZEN_PACKAGE_FORMAT, "ZIP member exceeds its budget.", {
          name: limit < maximum ? "max_expansion_bytes" : name,
          maximum: limit < maximum ? expansionBudget.maximum : limit,
          ...(required === undefined
            ? {}
            : {
                required:
                  limit < maximum ? expansionBudget.used + required : required,
              }),
        }),
    );
    expansionBudget.charge(result.byteLength, () =>
      decodeLimit(TIZEN_PACKAGE_FORMAT, "ZIP expansion budget exceeded.", {
        name: "max_expansion_bytes",
        maximum: expansionBudget.maximum,
      }),
    );
    return result;
  };
};

const finishArchive = async (
  state: TizenArchiveState,
  reader: ZipReader<Uint8Array>,
  archive: {
    rawEntries: Parameters<typeof zipLocalRecord>[0][];
    bytes: Uint8Array;
    totalEntries: number;
  },
): Promise<ParsedTizenArchive> => {
  const { rawEntries, bytes, totalEntries } = archive;
  const {
    interestingItems,
    input,
    truncated,
    limitations,
    signal,
    distributorSignatures,
    referencedUris,
    contents,
  } = state;
  const authorSigPresent = state.entryByLogicalPath.has("author-signature.xml");
  const interestingList = boundedList(interestingItems, input.max_entries);

  const hasPartial =
    truncated ||
    state.encryptedEntries > 0 ||
    state.unreadableEntries > 0 ||
    state.configXml === null ||
    !state.configXml.well_formed;

  const listingCoverage = zipListingCoverage(
    reader.directoryOffset === undefined
      ? undefined
      : await accountZipMemberRegion(
          rawEntries.map(zipLocalRecord),
          reader.directoryOffset,
          (at, length) => Promise.resolve(bytes.subarray(at, at + length)),
        ),
  );
  for (const note of listingCoverage.limitations) limitations.add(note);
  if (
    listingCoverage.status !== "complete" &&
    state.configXml?.content_src_present === false
  ) {
    state.configXml.content_src_present = null;
  }
  signal?.throwIfAborted();

  return {
    package_kind: "wgt",
    config_xml: state.configXml,
    signatures: {
      author_signature_present: authorSigPresent
        ? true
        : truncated || listingCoverage.status !== "complete"
          ? null
          : false,
      distributor_signatures: distributorSignatures.sort(),
      referenced_uris: [...referencedUris].sort(),
      verified: false,
    },
    contents,
    interesting_members: [...interestingList.items],
    coverage: {
      status:
        listingCoverage.status === "unknown"
          ? "unknown"
          : hasPartial || listingCoverage.status !== "complete"
            ? "partial"
            : "complete",
      entries: contents.length,
      total_entries: totalEntries,
      truncated,
      examined_manifest_bytes: state.examinedManifestBytes,
      encrypted_entries: state.encryptedEntries,
      unreadable_entries: state.unreadableEntries,
      limitations: [...limitations],
    },
  };
};

const createArchiveState = (
  rawEntries: Parameters<typeof zipLocalRecord>[0][],
  bytes: Uint8Array,
  input: InspectTizenPackageInput,
  signal?: AbortSignal,
): { state: TizenArchiveState; totalEntries: number } => {
  const fileEntries = rawEntries.filter(isZipFileEntry);
  const totalEntries = fileEntries.length;
  const truncated = totalEntries > input.max_entries;
  const selectedEntries = fileEntries.slice(0, input.max_entries);

  const limitations = new Set<string>([
    TIZEN_LIMITATIONS.noExecution,
    TIZEN_LIMITATIONS.signaturesUnverified,
    TIZEN_LIMITATIONS.memberKinds,
  ]);
  for (const entry of selectedEntries) {
    for (const entryNote of zipEntryNameLimitations(entry))
      limitations.add(entryNote);
  }

  const readMember = createMemberReader(bytes, signal);
  const seenPaths = new Set<string>();
  const duplicatePaths = new Set<string>();
  for (const entry of fileEntries) {
    const path = tvPackageLogicalPath(zipEntryPath(entry));
    if (seenPaths.has(path)) {
      duplicatePaths.add(path);
      limitations.add(TIZEN_LIMITATIONS.duplicatePath(path));
    }
    seenPaths.add(path);
  }
  const memberPaths = new Set<string>();
  const contents: TizenPackage["contents"] = [];
  const entryByLogicalPath = new Map<string, FileEntry>();
  let encryptedEntries = 0;
  let unreadableEntries = 0;

  let examinedManifestBytes = 0;
  let configXml: TizenPackage["config_xml"] = null;

  const distributorSignatures: string[] = [];

  const referencedUris = new Set<string>();

  const interestingItems: TizenPackage["interesting_members"][number][] = [];

  const state: TizenArchiveState = {
    selectedEntries,
    limitations,
    duplicatePaths,
    memberPaths,
    contents,
    entryByLogicalPath,
    encryptedEntries,
    unreadableEntries,
    examinedManifestBytes,
    configXml,
    input,
    truncated,
    configXmlExists: seenPaths.has("config.xml"),
    readMember,
    distributorSignatures,
    referencedUris,
    interestingItems,
    signal,
  };
  return { state, totalEntries };
};

/** Parse a Samsung Tizen .wgt ZIP buffer into a bounded inspection report. */
export const parseTizenPackage = async (
  bytes: Uint8Array,
  input: InspectTizenPackageInput,
  signal?: AbortSignal,
): Promise<ParsedTizenArchive> => {
  signal?.throwIfAborted();
  if (!hasZipSignature(bytes)) {
    throw unrecognizedInput(
      TIZEN_PACKAGE_FORMAT,
      "Input does not start with a ZIP local file or end-of-central-directory signature.",
    );
  }

  const reader = new ZipReader(new Uint8ArrayReader(bytes), ZIP_READER_OPTIONS);
  try {
    const rawEntries = await reader
      .getEntries()
      .catch((cause: unknown) =>
        throwZipPackageFailure(cause, TIZEN_PACKAGE_FORMAT, "Tizen package"),
      );
    const { state, totalEntries } = createArchiveState(
      rawEntries,
      bytes,
      input,
      signal,
    );
    collectEntries(state);

    await readConfig(state);

    await readSignatures(state);

    await collectInterestingMembers(state);

    return await finishArchive(state, reader, {
      rawEntries,
      bytes,
      totalEntries,
    });
  } catch (cause) {
    signal?.throwIfAborted();
    if (
      cause instanceof Error &&
      "failure" in cause &&
      typeof (cause as { failure?: unknown }).failure === "object"
    ) {
      throw cause;
    }
    throw malformedInput(TIZEN_PACKAGE_FORMAT, errorMessage(cause), { cause });
  } finally {
    await reader.close().catch(() => {});
  }
};

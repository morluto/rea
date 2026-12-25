import type { Element as XmlElement } from "@xmldom/xmldom";
import { posix } from "node:path";
import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";

import {
  ZIP_READER_OPTIONS,
  Zip64TailReader,
  zipDirectoryRecords,
  isZipFileEntry,
  readBoundedZipMember,
  throwZipPackageFailure,
  zipEntryNameLimitations,
  zipEntryPath,
  zipMemberCoverage as zipListingCoverage,
  zipListingRecord as zipLocalRecord,
  zipMemberSize,
} from "../resources/index.js";
import { accountZipMemberRegion } from "../domain/zip/zipMemberRegion.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import {
  isXmlElement,
  isXmlElementDepthLimit,
  xmlChildElements,
  parseXmlDocumentWithinNodeLimit,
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

const WIDGET_NS = "http://www.w3.org/ns/widgets";
const TIZEN_NS = "http://tizen.org/ns/widgets";

const matchesConfigElement = (
  root: XmlElement,
  element: XmlElement,
  localName: string,
  namespace: string,
): boolean => {
  if (element.localName !== localName) return false;
  return (
    element.namespaceURI === namespace ||
    (namespace === WIDGET_NS &&
      !element.namespaceURI &&
      (!root.getAttribute("xmlns") || root.getAttribute("xmlns") === WIDGET_NS))
  );
};

const xmlChildrenConfig = (
  root: XmlElement,
  parent: XmlElement,
  localName: string,
  namespace: string,
): XmlElement[] =>
  xmlChildElements(parent).filter((child) =>
    matchesConfigElement(root, child, localName, namespace),
  );
const xmlChildConfig = (
  root: XmlElement,
  parent: XmlElement,
  localName: string,
  namespace: string,
): XmlElement | null =>
  xmlChildrenConfig(root, parent, localName, namespace)[0] ?? null;

const parseSubdomainsAttr = (value: string | null): boolean | null => {
  if (value === null) return null;
  if (value.toLowerCase() === "true") return true;
  if (value.toLowerCase() === "false") return false;
  return null;
};

const parseConfigXmlFields = (
  root: XmlElement,
  entryByLogicalPath: ReadonlyMap<string, FileEntry>,
  truncated: boolean,
) => {
  const widgetId = xmlTrimmedAttribute(root, "id");
  const widgetVersion = xmlTrimmedAttribute(root, "version");
  const nameEl = xmlChildConfig(root, root, "name", WIDGET_NS);
  const name = nameEl === null ? null : xmlTrimmedDirectText(nameEl);
  const contentEl = xmlChildConfig(root, root, "content", WIDGET_NS);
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
      : entryByLogicalPath.has(normalizedContentSrc)
        ? true
        : truncated
          ? null
          : false;

  const appEl = xmlChildConfig(root, root, "application", TIZEN_NS);
  const tizenApplication =
    appEl === null
      ? null
      : {
          id: xmlTrimmedAttribute(appEl, "id"),
          package: xmlTrimmedAttribute(appEl, "package"),
          required_version: xmlTrimmedAttribute(appEl, "required_version"),
        };

  const privileges = xmlChildrenConfig(root, root, "privilege", TIZEN_NS)
    .map((el) => xmlTrimmedAttribute(el, "name"))
    .filter((v): v is string => v !== null);
  const features = xmlChildrenConfig(root, root, "feature", WIDGET_NS)
    .map((el) => xmlTrimmedAttribute(el, "name"))
    .filter((v): v is string => v !== null);
  const accessOrigins = xmlChildrenConfig(root, root, "access", WIDGET_NS)
    .map((el) => {
      const origin = xmlTrimmedAttribute(el, "origin");
      if (origin === null) return null;
      return {
        origin,
        subdomains: parseSubdomainsAttr(xmlTrimmedAttribute(el, "subdomains")),
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  const metadata = xmlChildrenConfig(root, root, "metadata", TIZEN_NS)
    .map((el) => {
      const key = xmlTrimmedAttribute(el, "key");
      const value = xmlTrimmedAttribute(el, "value");
      if (key === null || value === null) return null;
      return { key, value };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  const appControls = xmlChildrenConfig(
    root,
    root,
    "app-control",
    TIZEN_NS,
  ).map((el) => ({
    operation: xmlTrimmedAttribute(
      xmlChildConfig(root, el, "operation", TIZEN_NS) ?? el,
      "name",
    ),
    uri: xmlTrimmedAttribute(
      xmlChildConfig(root, el, "uri", TIZEN_NS) ?? el,
      "name",
    ),
    mime: xmlTrimmedAttribute(
      xmlChildConfig(root, el, "mime", TIZEN_NS) ?? el,
      "name",
    ),
    src: xmlTrimmedAttribute(
      xmlChildConfig(root, el, "src", TIZEN_NS) ?? el,
      "name",
    ),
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
  signatureReferenceBudget: Budget;
  referencesComplete: boolean;
  referenceRetentionStopped: boolean;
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
        if (!doc.ok && isXmlElementDepthLimit(doc.error)) throw doc.error;
        const widgetRoot =
          doc.ok &&
          doc.value.documentElement?.localName === "widget" &&
          ((!doc.value.documentElement.prefix &&
            (!doc.value.documentElement.namespaceURI ||
              doc.value.documentElement.namespaceURI === WIDGET_NS)) ||
            (!!doc.value.documentElement.prefix &&
              doc.value.documentElement.namespaceURI === WIDGET_NS &&
              doc.value.documentElement.getAttribute(
                `xmlns:${doc.value.documentElement.prefix}`,
              ) === WIDGET_NS))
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
              state.entryByLogicalPath,
              state.truncated,
            ),
          };
        }
      } catch (cause) {
        if (isXmlElementDepthLimit(cause)) throw cause;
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

const isSignaturePath = (path: string): boolean =>
  path === "author-signature.xml" || /^signature\d+\.xml$/iu.test(path);

const readSignatures = async (state: TizenArchiveState) => {
  for (const [logicalPath, entry] of state.entryByLogicalPath) {
    if (!isSignaturePath(logicalPath)) continue;
    if (logicalPath !== "author-signature.xml") {
      state.distributorSignatures.push(logicalPath);
    }
    if (
      entry.encrypted ||
      state.duplicatePaths.has(logicalPath) ||
      entry.uncompressedSize > state.input.max_manifest_bytes
    ) {
      state.unreadableEntries += 1;
      state.referencesComplete = false;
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
    if (state.referenceRetentionStopped) continue;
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
    if (sigDoc !== null && !sigDoc.ok && isXmlElementDepthLimit(sigDoc.error))
      throw sigDoc.error;
    if (sigDoc?.ok && sigDoc.value.documentElement !== null) {
      for (const ref of xmlDescendantsNamed(
        sigDoc.value.documentElement,
        "Reference",
      )) {
        const uri = xmlTrimmedAttribute(ref, "URI");
        if (uri === null || uri.length === 0 || state.referencedUris.has(uri))
          continue;
        // Retained UTF-16 storage and a conservative string/set-entry allowance.
        if (!state.signatureReferenceBudget.tryCharge(2 * uri.length + 64)) {
          state.referencesComplete = false;
          state.referenceRetentionStopped = true;
          state.limitations.add(
            "Signature URI retention reached max_signature_reference_bytes=" +
              String(state.input.max_signature_reference_bytes) +
              "; raise that option to retain more references.",
          );
          break;
        }
        state.referencedUris.add(uri);
      }
    } else {
      state.unreadableEntries += 1;
      state.referencesComplete = false;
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
    let unreadable = false;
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
        unreadable = true;
      }
    }
    if (isTvInterestingMemberKind(effectiveKind)) {
      if (memberHash === null) {
        unreadable = true;
        state.limitations.add(
          "Hash unavailable for " +
            JSON.stringify(item.path) +
            ": the member is unreadable, ambiguous, encrypted, or exceeds max_member_bytes=" +
            String(state.input.max_member_bytes) +
            ".",
        );
      }
      state.interestingItems.push({
        path: item.path,
        kind: effectiveKind,
        bytes: memberByteCount,
        sha256: memberHash,
      });
    }
    if (unreadable) state.unreadableEntries += 1;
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

const archiveObservation = (
  state: TizenArchiveState,
  totalEntries: number,
  listingStatus: "complete" | "partial" | "unknown",
  completed: boolean,
): ParsedTizenArchive => {
  const {
    interestingItems,
    input,
    truncated,
    limitations,
    distributorSignatures,
    referencedUris,
    contents,
  } = state;
  const authorSigPresent = state.entryByLogicalPath.has("author-signature.xml");
  const interestingList = boundedList(interestingItems, input.max_entries);

  const hasPartial =
    !completed ||
    truncated ||
    state.encryptedEntries > 0 ||
    state.unreadableEntries > 0 ||
    state.configXml === null ||
    !state.configXml.well_formed ||
    !state.referencesComplete;

  return {
    package_kind: "wgt",
    config_xml:
      listingStatus !== "complete" &&
      state.configXml?.content_src_present === false
        ? { ...state.configXml, content_src_present: null }
        : state.configXml,
    signatures: {
      author_signature_present: authorSigPresent
        ? true
        : !completed || truncated || listingStatus !== "complete"
          ? null
          : false,
      distributor_signatures: [...distributorSignatures].sort(),
      referenced_uris: [...referencedUris].sort(),
      references_complete: completed && state.referencesComplete && !truncated,
      verified: false,
    },
    contents: [...contents],
    interesting_members: [...interestingList.items],
    coverage: {
      status: !completed
        ? "partial"
        : listingStatus === "unknown"
          ? "unknown"
          : hasPartial || listingStatus !== "complete"
            ? "partial"
            : "complete",
      entries: contents.length,
      total_entries: totalEntries,
      truncated,
      examined_manifest_bytes: state.examinedManifestBytes,
      encrypted_entries: state.encryptedEntries,
      unreadable_entries: state.unreadableEntries,
      limitations: [
        ...limitations,
        ...(!completed
          ? [
              "Tizen package inspection stopped before completion; retained observations cover completed stages only.",
            ]
          : []),
      ],
    },
  };
};

const finishArchive = async (
  state: TizenArchiveState,
  reader: ZipReader<Uint8Array>,
  archive: {
    records: ReturnType<typeof zipLocalRecord>[];
    bytes: Uint8Array;
    totalEntries: number;
    directoryComplete: boolean;
  },
): Promise<ParsedTizenArchive> => {
  const { records, bytes, totalEntries, directoryComplete } = archive;
  if (!directoryComplete) {
    state.referencesComplete = false;
    state.limitations.add(
      "ZIP physical-record verification stopped at max_entries; unexamined records leave source coverage unknown.",
    );
  }
  const listingCoverage = zipListingCoverage(
    !directoryComplete || reader.directoryOffset === undefined
      ? undefined
      : await accountZipMemberRegion(
          records,
          reader.directoryOffset,
          (at, length) => Promise.resolve(bytes.subarray(at, at + length)),
        ),
  );
  for (const note of listingCoverage.limitations) state.limitations.add(note);
  state.signal?.throwIfAborted();

  return archiveObservation(state, totalEntries, listingCoverage.status, true);
};

const createArchiveState = (
  selectedEntries: FileEntry[],
  totalEntries: number,
  configXmlExists: boolean,
  duplicatePaths: Set<string>,
  bytes: Uint8Array,
  input: InspectTizenPackageInput,
  signal?: AbortSignal,
): { state: TizenArchiveState; totalEntries: number } => {
  const truncated = totalEntries > input.max_entries;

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
  for (const path of duplicatePaths)
    limitations.add(TIZEN_LIMITATIONS.duplicatePath(path));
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
    contents,
    entryByLogicalPath,
    encryptedEntries,
    unreadableEntries,
    examinedManifestBytes,
    configXml,
    input,
    truncated,
    configXmlExists,
    readMember,
    distributorSignatures,
    referencedUris,
    signatureReferenceBudget: new Budget(input.max_signature_reference_bytes),
    referencesComplete: !truncated,
    referenceRetentionStopped: false,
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
  observe?: (partial: ParsedTizenArchive) => void,
): Promise<ParsedTizenArchive> => {
  signal?.throwIfAborted();
  if (!hasZipSignature(bytes)) {
    throw unrecognizedInput(
      TIZEN_PACKAGE_FORMAT,
      "Input does not start with a ZIP local file or end-of-central-directory signature.",
    );
  }

  const reader = new ZipReader(
    new Zip64TailReader(new Uint8ArrayReader(bytes)),
    ZIP_READER_OPTIONS,
  );
  try {
    const records: ReturnType<typeof zipLocalRecord>[] = [];
    const selectedEntries: FileEntry[] = [];
    const seenPaths = new Set<string>();
    const duplicatePaths = new Set<string>();
    let totalEntries = 0;
    let directoryComplete = true;
    let configXmlExists = false;
    try {
      for await (const { entry } of zipDirectoryRecords(
        reader,
        signal === undefined ? {} : { signal },
      )) {
        signal?.throwIfAborted();
        if (records.length < input.max_entries)
          records.push(zipLocalRecord(entry));
        else directoryComplete = false;
        if (!isZipFileEntry(entry)) continue;
        totalEntries += 1;
        const selected = totalEntries <= input.max_entries;
        if (selected) selectedEntries.push(entry);
        const path = tvPackageLogicalPath(zipEntryPath(entry));
        if (path === "config.xml") configXmlExists = true;
        if (seenPaths.has(path)) duplicatePaths.add(path);
        if (selected) seenPaths.add(path);
      }
    } catch (cause) {
      signal?.throwIfAborted();
      throwZipPackageFailure(
        cause,
        TIZEN_PACKAGE_FORMAT,
        "Samsung Tizen .wgt package",
      );
    }
    const { state } = createArchiveState(
      selectedEntries,
      totalEntries,
      configXmlExists,
      duplicatePaths,
      bytes,
      input,
      signal,
    );
    collectEntries(state);

    try {
      await readConfig(state);
      await readSignatures(state);
      await collectInterestingMembers(state);
      return await finishArchive(state, reader, {
        records,
        bytes,
        totalEntries,
        directoryComplete,
      });
    } catch (cause) {
      observe?.(archiveObservation(state, totalEntries, "unknown", false));
      throw cause;
    }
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

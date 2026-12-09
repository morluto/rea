import { posix } from "node:path";
import { accountZipMemberRegion } from "../domain/zip/zipMemberRegion.js";
import {
  decodeLimit,
  malformedInput,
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
  zipDirectoryRecords,
  zipEntryNameLimitations,
  throwZipPackageFailure,
  ZIP_READER_OPTIONS,
  zipEntryPath,
  zipListingCoverage,
  zipLocalRecord,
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
} from "../domain/xmlDocument.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  ROKU_ENTRY_POINT_NAMES,
  ROKU_PACKAGE_FORMAT,
  rokuPackageLogicalPath,
  rokuPackagePathKind,
  rokuPackagePathTraverses,
  type InspectRokuPackageInput,
  type RokuMemberKind,
  type RokuPackage,
} from "../domain/roku/rokuPackage.js";
import { parseRokuManifest } from "../domain/roku/rokuManifest.js";
import { indexBrightScript } from "../domain/roku/brightScriptIndex.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import type { JsonValue } from "../domain/jsonValue.js";

type Component = RokuPackage["components"][number];
type Unparsed = RokuPackage["unparsed_members"][number];

/** Limitation wording owned by the parser; tests assert delivery through these. */
export const ROKU_LIMITATIONS = {
  noExecution:
    "This workflow reads the developer package ZIP, its manifest, SceneGraph XML and BrightScript text without sideloading, running, or contacting a device.",
  staticIndex:
    "BrightScript is indexed line by line: calls are distinct names written before `(` inside each function, not a resolved call graph, and dynamic calls (callFunc, eval, string handlers) are not followed.",
  directories:
    "Directory ZIP markers are omitted from contents; only file members are listed.",
  noManifest: "No root manifest member was found.",
  manifestNotUtf8: "The root manifest is not valid UTF-8 text.",
  duplicatePath: (path: string): string =>
    `ZIP member ${JSON.stringify(path)} appears more than once; no copy was parsed.`,
  traverses: (name: string): string =>
    `ZIP member ${JSON.stringify(name)} leaves the package root and was not extracted.`,
  encrypted: (path: string): string =>
    `ZIP member ${JSON.stringify(path)} is encrypted and was not extracted.`,
  nestedArchive: (path: string): string =>
    `Member ${JSON.stringify(path)} is a nested archive and was not opened.`,
  oversized: (path: string, maximum: number): string =>
    `Member ${JSON.stringify(path)} exceeds the ${String(maximum)}-byte source budget and was not parsed.`,
  expansionSpent: (path: string, maximum: number): string =>
    `Member ${JSON.stringify(path)} was not parsed because the package's ${String(maximum)}-byte total decode budget was spent.`,
  notUtf8: (path: string): string =>
    `Member ${JSON.stringify(path)} is not valid UTF-8 text and was not parsed.`,
  malformedXml: (path: string): string =>
    `SceneGraph member ${JSON.stringify(path)} is not well-formed XML and was not parsed.`,
  xmlDepthLimit: (path: string): string =>
    `SceneGraph member ${JSON.stringify(path)} nests deeper than the XML element depth allowance and was not parsed.`,
  notComponent: (path: string, root: string): string =>
    `SceneGraph member ${JSON.stringify(path)} has root element <${root}>, not <component>, and is not listed as a component.`,
  unnamedComponent: (path: string): string =>
    `SceneGraph member ${JSON.stringify(path)} declares a <component> without a name and is not listed.`,
  duplicateComponent: (name: string, paths: readonly string[]): string =>
    `SceneGraph component ${JSON.stringify(name)} is declared in ${paths.map((path) => JSON.stringify(path)).join(", ")}.`,
  extendsCycle: (cycle: readonly string[]): string =>
    `SceneGraph components ${cycle.map((name) => JSON.stringify(name)).join(" -> ")} extend each other in a cycle.`,
  inlineScripts: (path: string): string =>
    `SceneGraph member ${JSON.stringify(path)} holds inline <script> text, which is counted and not indexed.`,
} as const;

const emptyKindCounts = (): RokuPackage["member_kind_counts"] => ({
  manifest: 0,
  brightscript: 0,
  scenegraph_xml: 0,
  image: 0,
  font: 0,
  nested_archive: 0,
  unknown: 0,
});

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
    ROKU_PACKAGE_FORMAT,
    "Roku developer package",
    compressionMethod,
  );
};

const readMemberBytes = async (
  entry: FileEntry,
  signal: AbortSignal | undefined,
  maximum: number,
  label: string,
  limitName: "max_manifest_bytes" | "max_source_bytes",
): Promise<Uint8Array> => {
  const exceeded = (required?: number) =>
    decodeLimit(
      ROKU_PACKAGE_FORMAT,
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

const decodeText = (bytes: Uint8Array): string | undefined => {
  try {
    return decodeStrictUtf8(bytes, "strip-signature");
  } catch {
    return undefined;
  }
};

/**
 * The package member a `<script uri>` names. `pkg:/` is the package root and
 * a bare path is relative to the XML file; other schemes (libpkg:, common:,
 * http:) point outside the package and resolve to null.
 */
export const resolveRokuScriptUri = (
  uri: string,
  xmlPath: string,
): string | null => {
  const pkg = /^pkg:\/*/iu.exec(uri);
  let joined: string;
  if (pkg !== null) joined = uri.slice(pkg[0].length);
  else if (/^[a-z][a-z0-9+.-]*:/iu.test(uri)) return null;
  else joined = posix.join(posix.dirname(xmlPath), uri);
  const normalized = posix.normalize(joined);
  if (
    normalized === "." ||
    normalized.startsWith("../") ||
    normalized === ".." ||
    normalized.startsWith("/")
  )
    return null;
  return normalized;
};

// Blank comments, CDATA and processing instructions (keeping newlines), so a
// `<component` written inside them is not taken for the root tag.
const markupOnly = (text: string): string =>
  text.replace(
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/gu,
    (match) => match.replace(/[^\n]/gu, " "),
  );

const lineOf = (text: string, index: number): number => {
  let line = 1;
  for (let at = 0; at < index; at++) if (text.charCodeAt(at) === 10) line++;
  return line;
};

type ComponentParse =
  | { readonly component: Component }
  | { readonly reason: Unparsed["reason"] }
  | { readonly limitation: string };

const parseComponent = (
  path: string,
  text: string,
  presentPaths: ReadonlySet<string>,
  maximumNodes: number,
): ComponentParse => {
  const normalized = text.replace(/\r\n?/gu, "\n");
  // Every XML node takes at least one source byte, so the caller's source
  // budget also bounds the node count; there is no separate node ceiling.
  const parsed = parseXmlDocumentWithinNodeLimit(normalized, {
    maximumNodes,
    lineEndings: "normalize",
  });
  if (!parsed.ok)
    return {
      reason:
        parsed.error.kind === "limit" ? "xml_depth_limit" : "malformed_xml",
    };
  const root = parsed.value.documentElement;
  if (!isXmlElement(root)) return { reason: "malformed_xml" };
  if (root.localName !== "component")
    return { limitation: ROKU_LIMITATIONS.notComponent(path, root.tagName) };
  const name = xmlTrimmedAttribute(root, "name");
  if (name === null)
    return { limitation: ROKU_LIMITATIONS.unnamedComponent(path) };
  const iface = xmlFirstChildNamed(root, "interface");
  const scripts: Component["scripts"] = [];
  let inline = 0;
  for (const script of xmlChildrenNamed(root, "script")) {
    const uri = script.getAttribute("uri");
    if (uri === null) {
      inline++;
      continue;
    }
    const resolved = resolveRokuScriptUri(uri.trim(), path);
    scripts.push({
      uri,
      path: resolved === "" ? null : resolved,
      present: resolved !== null && presentPaths.has(resolved),
    });
  }
  const start = /<component\b/u.exec(markupOnly(normalized));
  return {
    component: {
      name,
      extends: xmlTrimmedAttribute(root, "extends"),
      extends_component: false,
      path,
      line: start === null ? null : lineOf(normalized, start.index),
      interface_fields:
        iface === undefined
          ? []
          : xmlChildrenNamed(iface, "field").flatMap((field) => {
              const id = xmlTrimmedAttribute(field, "id");
              return id === null
                ? []
                : [
                    {
                      id,
                      type: xmlTrimmedAttribute(field, "type"),
                      on_change: xmlTrimmedAttribute(field, "onChange"),
                      always_notify: xmlTrimmedAttribute(field, "alwaysNotify"),
                      alias: xmlTrimmedAttribute(field, "alias"),
                    },
                  ];
            }),
      interface_functions:
        iface === undefined
          ? []
          : xmlChildrenNamed(iface, "function").flatMap((fn) => {
              const fnName = xmlTrimmedAttribute(fn, "name");
              return fnName === null ? [] : [fnName];
            }),
      scripts,
      inline_scripts: inline,
    },
  };
};

/** Each `extends` cycle among package components, once, from its least name. */
export const rokuExtendsCycles = (
  components: readonly Pick<Component, "name" | "extends">[],
): string[][] => {
  const parent = new Map<string, string | null>();
  for (const component of components)
    if (!parent.has(component.name))
      parent.set(component.name, component.extends);
  // Each name is walked once: a walk stops at a name an earlier walk finished.
  const finished = new Set<string>();
  const cycles: string[][] = [];
  for (const name of parent.keys()) {
    const chain: string[] = [];
    const position = new Map<string, number>();
    let at: string | null | undefined = name;
    while (
      at !== null &&
      at !== undefined &&
      parent.has(at) &&
      !finished.has(at)
    ) {
      const seen = position.get(at);
      if (seen !== undefined) {
        const cycle = chain.slice(seen);
        let least = 0;
        for (let index = 1; index < cycle.length; index++)
          if (cycle[index]! < cycle[least]!) least = index;
        cycles.push([...cycle.slice(least), ...cycle.slice(0, least)]);
        break;
      }
      position.set(at, chain.length);
      chain.push(at);
      at = parent.get(at);
    }
    for (const visited of chain) finished.add(visited);
  }
  return cycles;
};

interface InventoriedMember {
  readonly entry: FileEntry;
  readonly sourceName: string;
  readonly path: string;
  readonly kind: RokuMemberKind;
  readonly traverses: boolean;
  readonly encrypted: boolean;
}

/** Inspect one Roku developer package ZIP without running or sideloading it. */
export const parseRokuPackage = async (
  bytes: Uint8Array,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectRokuPackageInput,
  signal?: AbortSignal,
): Promise<RokuPackage> => {
  if (bytes.length !== artifact.bytes)
    throw malformedInput(
      ROKU_PACKAGE_FORMAT,
      "Selected artifact length disagrees with the retained bytes.",
    );
  if (!hasZipSignature(bytes))
    throw unrecognizedInput(
      ROKU_PACKAGE_FORMAT,
      "Selected file is not a ZIP archive (Roku developer package). A signed .pkg is encrypted and is not decoded by this workflow.",
    );
  const reader = new ZipReader(new Uint8ArrayReader(bytes), ZIP_READER_OPTIONS);
  const limitations: string[] = [
    ROKU_LIMITATIONS.noExecution,
    ROKU_LIMITATIONS.staticIndex,
    ROKU_LIMITATIONS.directories,
  ];
  try {
    const entries: Entry[] = [];
    try {
      for await (const { entry, declaredEntries } of zipDirectoryRecords(
        reader,
        signal === undefined ? {} : { signal },
      )) {
        if (entries.length >= input.max_entries)
          throw decodeLimit(
            ROKU_PACKAGE_FORMAT,
            `Roku package ZIP declares ${String(declaredEntries)} entries, above the ${String(input.max_entries)}-entry budget.`,
            {
              name: "max_entries",
              maximum: input.max_entries,
              required: declaredEntries,
            },
          );
        entries.push(entry);
      }
    } catch (cause: unknown) {
      return wrapZipFailure(cause, signal);
    }
    const directoryOffset = reader.directoryOffset;
    const listing = zipListingCoverage(
      directoryOffset === undefined
        ? undefined
        : await accountZipMemberRegion(
            entries.map(zipLocalRecord),
            directoryOffset,
            (at, length) => Promise.resolve(bytes.subarray(at, at + length)),
          ),
    );
    limitations.push(...listing.limitations);
    const files: InventoriedMember[] = [];
    const contents: RokuPackage["contents"] = [];
    const pathCounts = new Map<string, number>();
    const kindCounts = emptyKindCounts();
    for (const entry of entries) {
      if (!isZipFileEntry(entry)) continue;
      const sourceName = zipEntryPath(entry);
      const path = rokuPackageLogicalPath(sourceName);
      if (path === "") continue;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(
          `ZIP member ${JSON.stringify(sourceName)}: ${limitation}`,
        );
      const traverses = rokuPackagePathTraverses(sourceName);
      const kind = rokuPackagePathKind(path);
      pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      kindCounts[kind] += 1;
      const encrypted = entry.encrypted === true;
      files.push({ entry, sourceName, path, kind, traverses, encrypted });
      contents.push({
        name: sourceName,
        path,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        encrypted,
        kind,
        traverses,
      });
    }
    const duplicatePaths = [...pathCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([path]) => path);
    for (const path of duplicatePaths)
      limitations.push(ROKU_LIMITATIONS.duplicatePath(path));
    const presentPaths = new Set(files.map((file) => file.path));
    const unparsed: Unparsed[] = [];
    const reported = new Set<string>();
    // Members the parser cannot read are reported once, whatever their kind.
    const refuse = (
      file: InventoriedMember,
      reason: Unparsed["reason"],
      limitation?: string,
    ) => {
      const key = `${file.path}\u0000${reason}`;
      if (reported.has(key)) return;
      reported.add(key);
      unparsed.push({ path: file.path, kind: file.kind, reason });
      if (limitation !== undefined) limitations.push(limitation);
    };
    const readable = (file: InventoriedMember): boolean => {
      if (file.traverses)
        refuse(file, "traverses", ROKU_LIMITATIONS.traverses(file.sourceName));
      else if (file.encrypted)
        refuse(file, "encrypted", ROKU_LIMITATIONS.encrypted(file.path));
      // The duplicate path itself was already reported with the inventory.
      else if (pathCounts.get(file.path) !== 1) refuse(file, "duplicate");
      else return true;
      return false;
    };

    // Package-controlled source can declare far more rows than its decoded
    // bytes suggest, so each fact group is measured before the report keeps
    // it and the read is refused rather than truncated.
    let reportBytes = 0;
    const retain = <T>(value: T): T => {
      reportBytes += jsonValueByteLength(
        value as JsonValue,
        input.max_report_bytes - reportBytes + 1,
      );
      if (reportBytes > input.max_report_bytes)
        throw decodeLimit(
          ROKU_PACKAGE_FORMAT,
          `Roku package facts exceed the ${String(input.max_report_bytes)}-byte report budget.`,
          {
            name: "max_report_bytes",
            maximum: input.max_report_bytes,
            required: reportBytes,
          },
        );
      return value;
    };
    retain(contents);

    let manifest: RokuPackage["manifest"] = null;
    let identity: RokuPackage["identity"] = null;
    let manifestEntries: RokuPackage["manifest_entries"] = [];
    const manifestFile = files.find((file) => file.kind === "manifest");
    if (manifestFile === undefined)
      limitations.push(ROKU_LIMITATIONS.noManifest);
    else if (!readable(manifestFile))
      manifest = { path: "manifest", bytes: null };
    else {
      const decoded = await readMemberBytes(
        manifestFile.entry,
        signal,
        input.max_manifest_bytes,
        "Selected manifest",
        "max_manifest_bytes",
      );
      manifest = { path: "manifest", bytes: decoded.length };
      const text = decodeText(decoded);
      if (text === undefined)
        refuse(manifestFile, "not_utf8", ROKU_LIMITATIONS.manifestNotUtf8);
      else {
        const parsed = parseRokuManifest(text);
        identity = parsed.identity;
        manifestEntries = retain(parsed.entries);
        for (const limitation of parsed.limitations)
          limitations.push(limitation);
      }
    }

    const expansion = new Budget(artifactExpansionBudgetBytes(bytes.length));
    let examined = 0;
    // Decode one source member within its own budget and the package's
    // total decode budget; a member that does not fit is listed, not parsed.
    const readSource = async (
      file: InventoriedMember,
    ): Promise<string | undefined> => {
      if (!readable(file)) return undefined;
      const declared = zipMemberSize(file.entry.uncompressedSize);
      const allowance = Math.min(input.max_source_bytes, expansion.remaining);
      const refuseSize = () =>
        allowance < input.max_source_bytes &&
        (declared === null || declared <= input.max_source_bytes)
          ? refuse(
              file,
              "expansion_budget",
              ROKU_LIMITATIONS.expansionSpent(file.path, expansion.maximum),
            )
          : refuse(
              file,
              "oversized",
              ROKU_LIMITATIONS.oversized(file.path, input.max_source_bytes),
            );
      if (
        expansion.remaining === 0 ||
        (declared !== null && declared > allowance)
      ) {
        refuseSize();
        return undefined;
      }
      let decoded: Uint8Array;
      try {
        decoded = await readMemberBytes(
          file.entry,
          signal,
          allowance,
          `Member ${file.path}`,
          "max_source_bytes",
        );
      } catch (cause: unknown) {
        if (
          cause instanceof ParseFailureError &&
          cause.failure.kind === "limit" &&
          cause.failure.limit?.name === "max_source_bytes"
        ) {
          // A header that understates the size still decoded the whole
          // allowance, so that work counts against the package budget.
          expansion.chargeOverCommitting(allowance);
          refuseSize();
          return undefined;
        }
        throw cause;
      }
      expansion.chargeOverCommitting(decoded.length);
      examined += decoded.length;
      const text = decodeText(decoded);
      if (text === undefined)
        refuse(file, "not_utf8", ROKU_LIMITATIONS.notUtf8(file.path));
      return text;
    };

    const components: Component[] = [];
    const sourceFiles: RokuPackage["source_files"] = [];
    for (const file of files) {
      if (file.kind === "nested_archive") {
        refuse(
          file,
          "nested_archive",
          ROKU_LIMITATIONS.nestedArchive(file.path),
        );
        continue;
      }
      if (file.kind === "brightscript") {
        const text = await readSource(file);
        if (text !== undefined)
          sourceFiles.push(
            retain(indexBrightScript(file.path, text, Buffer.byteLength(text))),
          );
        continue;
      }
      if (file.kind !== "scenegraph_xml") {
        // Members that are only inventoried are still reported when they
        // are encrypted or leave the package root.
        if (file.kind !== "manifest") readable(file);
        continue;
      }
      const text = await readSource(file);
      if (text === undefined) continue;
      const parsed = parseComponent(
        file.path,
        text,
        presentPaths,
        input.max_source_bytes,
      );
      if ("reason" in parsed)
        refuse(
          file,
          parsed.reason,
          parsed.reason === "xml_depth_limit"
            ? ROKU_LIMITATIONS.xmlDepthLimit(file.path)
            : ROKU_LIMITATIONS.malformedXml(file.path),
        );
      else if ("limitation" in parsed) limitations.push(parsed.limitation);
      else {
        components.push(retain(parsed.component));
        if (parsed.component.inline_scripts > 0)
          limitations.push(ROKU_LIMITATIONS.inlineScripts(file.path));
      }
    }

    const byName = new Map<string, string[]>();
    for (const component of components) {
      const paths = byName.get(component.name);
      if (paths === undefined) byName.set(component.name, [component.path]);
      else paths.push(component.path);
    }
    const duplicateNames = [...byName.entries()]
      .filter(([, paths]) => paths.length > 1)
      .map(([name, paths]) => {
        limitations.push(ROKU_LIMITATIONS.duplicateComponent(name, paths));
        return name;
      });
    const linked = components.map((component) => ({
      ...component,
      extends_component:
        component.extends !== null && byName.has(component.extends),
    }));
    const cycles = rokuExtendsCycles(linked);
    for (const cycle of cycles)
      limitations.push(ROKU_LIMITATIONS.extendsCycle([...cycle, cycle[0]!]));

    const entryPoints: RokuPackage["entry_points"] = sourceFiles.flatMap(
      (file) =>
        file.functions
          .filter((fn) =>
            (ROKU_ENTRY_POINT_NAMES as readonly string[]).includes(
              fn.name.toLowerCase(),
            ),
          )
          .map((fn) => ({ name: fn.name, path: file.path, line: fn.line })),
    );

    return {
      artifact,
      manifest,
      identity,
      manifest_entries: manifestEntries,
      components: linked,
      duplicate_component_names: duplicateNames,
      extends_cycles: cycles,
      source_files: sourceFiles,
      entry_points: entryPoints,
      contents,
      member_kind_counts: kindCounts,
      unparsed_members: unparsed,
      duplicate_paths: duplicatePaths,
      coverage: {
        status: listing.status,
        entries: contents.length,
        examined_source_bytes: examined,
      },
      limitations,
    };
  } finally {
    await reader.close().catch(() => undefined);
  }
};

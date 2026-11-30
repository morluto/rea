import { basename, extname, posix } from "node:path";

import {
  findWithinRoot,
  isSidecar,
  projectAppleDirectoryBundles,
} from "../../domain/apple/appleBundleAnatomy.js";
import type {
  AppleLocalizationBundle,
  AppleLocalizationFile,
  AppleLocalizationInput,
} from "../../domain/apple/appleLocalization.js";
import { decodeLocalizationInfoPlist } from "../../domain/apple/localizationTables.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { readFileHandleRange } from "../../filesystem/readFileHandleRange.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  ArtifactReaderFailure,
  DirectoryArtifactReader,
  DirectoryArtifactTraversalLimit,
  assertArtifactReadActive,
  type ArtifactEntry,
  type StableArtifactSnapshot,
} from "../../resources/index.js";
import {
  ArtifactTraversalObservation,
  declaredArtifactEntries,
} from "../ArtifactTraversalObservation.js";

type BundleInventory = ReturnType<typeof projectAppleDirectoryBundles>[number];
export type FileSource = Pick<
  AppleLocalizationFile,
  "path" | "bundle_path" | "localization" | "table" | "extension"
>;
type ReadSource = (
  entry: ArtifactEntry,
  remaining: number,
) => Promise<StableArtifactSnapshot>;

export const localizationName = (name: string): string | null =>
  /^(.+)\.lproj$/iu.exec(name)?.[1] ?? null;

export const localizationExtension = (
  name: string,
): FileSource["extension"] | undefined => {
  const extension = extname(name).toLowerCase();
  if (
    extension === ".strings" ||
    extension === ".stringsdict" ||
    extension === ".xcstrings" ||
    extension === ".loctable"
  )
    return extension;
  return undefined;
};

const enclosingLocalization = (
  path: string,
  bundle: string,
): string | undefined => {
  let parent = posix.dirname(path);
  while (parent !== bundle && parent !== ".") {
    if (localizationName(posix.basename(parent)) !== null) return parent;
    parent = posix.dirname(parent);
  }
  return undefined;
};

export const fileSource = (
  path: string,
  bundle: string | null,
  localization: string | null,
  extension: FileSource["extension"],
): FileSource => ({
  path,
  bundle_path: bundle,
  localization,
  table: posix.basename(path).slice(0, -extension.length),
  extension,
});

export interface InspectionInventory {
  readonly bundles: AppleLocalizationBundle[];
  readonly tables: {
    source: FileSource;
    contentRoot: string | null;
    read?: () => Promise<StableArtifactSnapshot>;
    documents: readonly string[];
  }[];
  readonly baseValues: ReadonlyMap<string, Record<string, JsonValue>>;
  readonly limitations: string[];
  readonly inventory: "complete" | "unknown";
}

const sourceRead =
  (
    reader: DirectoryArtifactReader,
    signal: AbortSignal | undefined,
  ): ReadSource =>
  async (entry, remaining) =>
    reader.inspectFile(
      entry,
      async (file) => {
        const { size } = await file.stat({ bigint: true });
        if (size > remaining)
          throw new ArtifactReaderFailure(
            "limit",
            "remaining max_input_bytes is " + String(remaining),
          );
        const bytes = await readFileHandleRange(file, 0, Number(size), () =>
          assertArtifactReadActive(signal),
        );
        if (BigInt(bytes.length) !== size)
          throw new ArtifactReaderFailure(
            "integrity",
            "File ended before its observed size",
            { integrityCheck: "read-coverage" },
          );
        return { bytes, sha256: sha256Hex(bytes) };
      },
      signal,
    );

export const recoverableFileFailure = (cause: unknown): boolean =>
  cause instanceof ParseFailureError ||
  (cause instanceof ArtifactReaderFailure &&
    cause.reason !== "cancelled" &&
    cause.cleanup === undefined) ||
  (cause instanceof Error &&
    "code" in cause &&
    (cause.code === "EACCES" ||
      cause.code === "EPERM" ||
      cause.code === "ENOENT"));

type LocalizationDirectory = AppleLocalizationBundle["localizations"][number];

const observeInfoPlist = async (input: {
  selection: BundleInventory["infoPlist"];
  entry: ArtifactEntry | undefined;
  inventory: InspectionInventory;
  read: (entry: ArtifactEntry) => Promise<StableArtifactSnapshot>;
  budget: number;
}): Promise<{
  infoPlist: AppleLocalizationBundle["info_plist"];
  values?: Record<string, JsonValue>;
}> => {
  const { selection, entry, inventory, read, budget } = input;
  const { path, status } = selection;
  if (status === "unknown") inventory.limitations.push(selection.limitation);
  if (status !== "selected" || entry === undefined)
    return {
      infoPlist: {
        path,
        status:
          status === "absent" && inventory.inventory === "complete"
            ? "absent"
            : "unknown",
      },
    };
  let sha256: string | undefined;
  try {
    const snapshot = await read(entry);
    sha256 = snapshot.sha256;
    const { values, limitations } = decodeLocalizationInfoPlist(
      snapshot.bytes,
      budget,
    );
    for (const limitation of limitations)
      inventory.limitations.push(path + ": " + limitation);
    return { infoPlist: { path, status: "decoded", sha256 }, values };
  } catch (cause: unknown) {
    if (!recoverableFileFailure(cause)) throw cause;
    inventory.limitations.push(path + ": " + errorMessage(cause));
    return {
      infoPlist: {
        path,
        status: "unreadable",
        ...(sha256 === undefined ? {} : { sha256 }),
      },
    };
  }
};

const inventoryMembers = async (
  reader: DirectoryArtifactReader,
  maxMembers: number,
  signal: AbortSignal | undefined,
) => {
  const observation = new ArtifactTraversalObservation();
  const members: ArtifactEntry[] = [];
  try {
    for await (const entry of declaredArtifactEntries(reader, signal, {
      onCoverage: observation.record,
      onOmission: observation.omit,
      maximumEntries: maxMembers,
    })) {
      if (isSidecar(entry.path)) continue;
      const name = posix.basename(entry.path);
      const localizations = localizationName(name);
      if (entry.kind === "symlink" && localizations !== null) {
        observation.record({
          status: "unknown",
          limitations: [
            entry.path + ": localization directory symlink was not followed.",
          ],
        });
      }
      if (
        entry.kind === "directory" ||
        localizationExtension(name) !== undefined ||
        posix.extname(name).toLowerCase() === ".nib" ||
        name.toLowerCase() === "info.plist" ||
        (entry.kind === "symlink" &&
          ["contents", "resources", "versions", "current"].includes(
            name.toLowerCase(),
          ))
      )
        members.push(entry);
    }
  } catch (cause: unknown) {
    if (!(cause instanceof DirectoryArtifactTraversalLimit)) throw cause;
    observation.record({
      status: "unknown",
      limitations: [
        "Directory traversal stopped at max_members " +
          String(maxMembers) +
          ".",
      ],
    });
  }
  members.sort((a, b) => compareUnicodeCodePoints(a.path, b.path));
  return { members, traversal: observation.snapshot() };
};

const localizationDirectories = (
  root: string,
  members: readonly ArtifactEntry[],
) => {
  const directories = new Map<string, LocalizationDirectory>();
  const selected = localizationName(basename(root));
  if (selected !== null)
    directories.set(".", { directory: ".", localization: selected, files: [] });
  for (const { path, kind } of members) {
    if (kind !== "directory") continue;
    const localization = localizationName(posix.basename(path));
    if (localization !== null)
      directories.set(path, { directory: path, localization, files: [] });
  }
  return directories;
};

/** Match candidate nibs in sibling localization directories of the same bundle. */
const documentKey = (
  bundle: string,
  directory: string,
  path: string,
  table: string,
) =>
  JSON.stringify([
    bundle,
    posix.dirname(directory),
    posix.relative(directory, posix.dirname(path)),
    table,
  ]);

const collectTables = (input: {
  members: readonly ArtifactEntry[];
  directories: ReadonlyMap<string, LocalizationDirectory>;
  bundlePath: (path: string) => string;
  contentRoot: (path: string) => string;
  read: (entry: ArtifactEntry) => Promise<StableArtifactSnapshot>;
}) => {
  const { members, directories, bundlePath, contentRoot, read } = input;
  const sources: {
    source: FileSource;
    contentRoot: string;
    read?: () => Promise<StableArtifactSnapshot>;
    candidateKey: string | undefined;
  }[] = [];
  const baseDocuments = new Map<string, string[]>();
  for (const entry of members) {
    const { path, kind } = entry;
    const bundle = bundlePath(path);
    const directory = enclosingLocalization(path, bundle) ?? bundle;
    const localization = directories.get(directory);
    const extension = localizationExtension(path);
    if (extension !== undefined && kind !== "directory") {
      localization?.files.push(path);
      const source = fileSource(
        path,
        bundle,
        localization?.localization ?? null,
        extension,
      );
      sources.push({
        source,
        contentRoot: contentRoot(path),
        candidateKey:
          localization === undefined
            ? undefined
            : documentKey(bundle, directory, path, source.table),
        ...(kind === "file" ? { read: () => read(entry) } : {}),
      });
    }
    const documentExtension = posix.extname(path).toLowerCase();
    if (
      kind !== "symlink" &&
      documentExtension === ".nib" &&
      localization?.localization === "Base"
    ) {
      const name = posix.basename(path).slice(0, -documentExtension.length);
      const key = documentKey(bundle, directory, path, name);
      const documents = baseDocuments.get(key) ?? [];
      documents.push(path);
      baseDocuments.set(key, documents);
    }
  }
  return sources.map(({ candidateKey, ...table }) => ({
    ...table,
    documents:
      candidateKey === undefined ? [] : (baseDocuments.get(candidateKey) ?? []),
  }));
};

export const collectDirectory = async (
  reader: DirectoryArtifactReader,
  root: string,
  input: AppleLocalizationInput,
  signal: AbortSignal | undefined,
): Promise<InspectionInventory> => {
  const { members, traversal } = await inventoryMembers(
    reader,
    input.max_members,
    signal,
  );
  const bundles = projectAppleDirectoryBundles(
    members.map(({ path, kind, linkTarget }) => ({
      path,
      kind,
      component: undefined,
      ...(linkTarget === undefined ? {} : { linkTarget }),
    })),
    traversal.status === "complete",
  );
  const roots = new Set(bundles.map(({ path }) => path));
  const bundlePath = (path: string) => findWithinRoot(path, roots) ?? ".";
  const contentRoots = new Set(roots);
  const infoPaths = new Set<string | null>();
  for (const bundle of bundles) {
    infoPaths.add(bundle.infoPlist.path);
    for (const version of bundle.versions) {
      contentRoots.add(version.path);
      infoPaths.add(version.infoPlist.path);
    }
  }
  const infoFiles = new Map(
    members
      .filter(({ path }) => infoPaths.has(path))
      .map((entry) => [entry.path, entry]),
  );
  const directories = localizationDirectories(root, members);
  const byBundle = new Map<string, LocalizationDirectory[]>();
  for (const directory of directories.values()) {
    const owner = bundlePath(directory.directory);
    const list = byBundle.get(owner) ?? [];
    list.push(directory);
    byBundle.set(owner, list);
  }

  let remaining = input.max_input_bytes;
  const readSource = sourceRead(reader, signal);
  const read = async (
    entry: ArtifactEntry,
  ): Promise<StableArtifactSnapshot> => {
    const snapshot = await readSource(entry, remaining);
    remaining -= snapshot.bytes.length;
    return snapshot;
  };
  const tables = collectTables({
    members,
    directories,
    bundlePath,
    contentRoot: (path) => findWithinRoot(path, contentRoots) ?? ".",
    read,
  });
  const infoTableRoots = new Set(
    tables.flatMap(({ source, contentRoot }) =>
      source.table === "InfoPlist" ? [contentRoot] : [],
    ),
  );
  const baseValues = new Map<string, Record<string, JsonValue>>();
  const inventory: InspectionInventory = {
    bundles: [],
    tables,
    baseValues,
    limitations: [...traversal.limitations],
    inventory: traversal.status,
  };
  const observe = (selection: BundleInventory["infoPlist"]) =>
    observeInfoPlist({
      selection,
      entry: infoFiles.get(selection.path ?? ""),
      inventory,
      read,
      budget: input.max_plist_decode_bytes,
    });
  for (const bundle of bundles) {
    const { infoPlist, values } = await observe(bundle.infoPlist);
    if (values !== undefined && infoTableRoots.has(bundle.infoPlistRoot))
      baseValues.set(bundle.infoPlistRoot, values);
    const { CFBundleDevelopmentRegion, CFBundleLocalizations } = values ?? {};
    inventory.bundles.push({
      path: bundle.path,
      info_plist: infoPlist,
      ...(CFBundleDevelopmentRegion === undefined
        ? {}
        : { CFBundleDevelopmentRegion }),
      ...(CFBundleLocalizations === undefined ? {} : { CFBundleLocalizations }),
      localizations: byBundle.get(bundle.path) ?? [],
    });
  }
  // Reuse the bundle-wide observation above for its selected version.
  for (const bundle of bundles)
    for (const version of bundle.versions) {
      if (
        version.path === bundle.infoPlistRoot ||
        !infoTableRoots.has(version.path)
      )
        continue;
      const { values } = await observe(version.infoPlist);
      if (values !== undefined) baseValues.set(version.path, values);
    }
  return inventory;
};

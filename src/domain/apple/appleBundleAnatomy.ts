import { parentPath } from "../inventoryParentPath.js";
import { z } from "zod";

import { addToMapSet } from "../addToMapSet.js";
import type { ProjectedInventoryEntry } from "../mobileApplicationGraphProjection.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { APPLE_BUNDLE_EXTENSION } from "./appleBundleTypes.js";

const pathSchema = z.string().min(1);

const MACH_O_FORMATS: readonly string[] = ["mach-o", "mach-o-universal"];

/** One application root or nested bundle classified by path convention. */
export const appleBundleSchema = z.strictObject({
  path: pathSchema,
  parent_path: pathSchema.nullable(),
  layout: z.enum(["shallow", "macos-deep", "versioned-framework"]),
  role: z.enum([
    "application",
    "app-extension",
    "xpc-service",
    "framework",
    "login-item",
    "system-extension",
    "driver-extension",
    "plug-in",
    "resource-bundle",
    "bundle",
    "helper-application",
    "nested-application",
  ]),
  role_basis: z.literal("path-convention"),
  info_plist_path: pathSchema.nullable(),
  executable_candidates: z.array(pathSchema),
  signing_paths: z.array(pathSchema),
});

type Bundle = z.infer<typeof appleBundleSchema>;

/** Inventory facts the anatomy indexes: path, entry kind, and content identity. */
export type AppleAnatomyEntry = Pick<
  ProjectedInventoryEntry,
  "path" | "kind" | "component"
>;
type Entry = AppleAnatomyEntry;

/** Report whether an inventory format is a thin or universal Mach-O. */
export const isMachOFormat = (format: string): boolean =>
  MACH_O_FORMATS.includes(format);

/** AppleDouble metadata written beside archived files (`._name`, `__MACOSX/`). */
export const isSidecar = (path: string): boolean => {
  const segments = path.split("/");
  return (
    segments.includes("__MACOSX") || (segments.at(-1) ?? "").startsWith("._")
  );
};

/** Check whether `path` lies at or beneath any root in `rootSet` in O(path depth). */
export const isWithinAnyRoot = (
  path: string,
  rootSet: ReadonlySet<string>,
): boolean => rootSet.has(".") || findWithinRoot(path, rootSet) !== null;

/** Find the path or its closest exact ancestor, with `"."` as the selected-root fallback. */
export const findWithinRoot = (
  path: string,
  rootSet: ReadonlySet<string>,
): string | null => {
  if (rootSet.size === 0) return null;
  if (rootSet.has(path)) return path;
  let slash = path.lastIndexOf("/");
  while (slash > 0) {
    const ancestor = path.slice(0, slash);
    if (rootSet.has(ancestor)) return ancestor;
    slash = path.lastIndexOf("/", slash - 1);
  }
  return rootSet.has(".") ? "." : null;
};

/**
 * English (en-US) case fold used only for Apple's fixed anatomy vocabulary.
 * Reported paths keep the archive spelling. Inventory identity stays case-sensitive.
 */
export const anatomyNameIs = (actual: string, expected: string): boolean =>
  actual.toLocaleLowerCase("en-US") === expected.toLocaleLowerCase("en-US");

/** Directory entry that folds to one vocabulary word. The exact spelling wins. */
export const anatomyChild = (
  names: Iterable<string> | undefined,
  expected: string,
): string | null => {
  if (names === undefined) return null;
  let exact: string | undefined;
  let folded: string | undefined;
  for (const name of names) {
    if (name === expected) exact = name;
    else if (
      anatomyNameIs(name, expected) &&
      (folded === undefined || compare(name, folded) < 0)
    )
      folded = name;
  }
  return exact ?? folded ?? null;
};

/**
 * Whether `path`'s tail matches anatomy vocabulary. `*` matches one segment
 * that is not itself a vocabulary comparison.
 */
export const anatomyTailMatches = (
  path: string,
  expected: readonly string[],
): boolean => {
  const actual = path.split("/");
  if (actual.length < expected.length) return false;
  const tail = actual.slice(-expected.length);
  return expected.every((name, index) => {
    const segment = tail[index];
    if (segment === undefined || segment.length === 0) return false;
    return name === "*" || anatomyNameIs(segment, name);
  });
};

/** Interpret bundle roots and anatomy from the same directory and file indexes. */
export const projectAppleBundleAnatomy = (
  entries: readonly Entry[],
  subject: { readonly name: string; readonly format: string },
  includePlacement: boolean,
): AppleBundleAnatomy => {
  const tree = indexTree(entries);
  const roots = applicationRoots(tree, subject);
  return { tree, roots, bundles: detectBundles(tree, roots, includePlacement) };
};

/** Application roots and bundles with the tree index they were read from. */
export interface AppleBundleAnatomy {
  readonly tree: AppleBundleTree;
  readonly roots: string[];
  readonly bundles: Bundle[];
}

/**
 * Outermost iOS (`Payload/X.app`) and macOS (`X.app/Contents/…`) applications.
 * An inventoried `.app` directory is its own root, `.`.
 */
const applicationRoots = (
  tree: Tree,
  subject: { readonly name: string; readonly format: string },
): string[] => {
  // A selected `.app` directory is the application, even when its inventory
  // is partial or lacks Contents/; coverage and limitations describe that.
  if (subject.format === "directory" && /\.app$/iu.test(subject.name))
    return ["."];
  const found = new Set<string>();
  for (const path of directoryPaths(tree)) {
    const segments = path.split("/");
    const app = segments[1];
    if (subject.format === "ipa") {
      if (
        anatomyNameIs(segments[0] ?? "", "Payload") &&
        app !== undefined &&
        /\.app$/iu.test(app)
      )
        found.add(`${segments[0]}/${app}`);
      continue;
    }
    const index = segments.findIndex(
      (segment, position) =>
        /\.app$/iu.test(segment) &&
        anatomyNameIs(segments[position + 1] ?? "", "Contents"),
    );
    if (index >= 0) found.add(segments.slice(0, index + 1).join("/"));
  }
  return [...found]
    .filter((root) => !isWithinAnyRoot(parentPath(root), found))
    .sort(compare);
};

const tailOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * The base inventory retains its path-convention bundle list. Placement rules
 * use corroborated anatomy, including dotted names outside the known suffixes.
 */
const detectBundles = (
  tree: Tree,
  roots: readonly string[],
  includePlacement: boolean,
): Bundle[] => {
  const rootSet = new Set<string>(roots);
  const paths = new Set<string>(roots);
  for (const path of directoryPaths(tree)) {
    if (!isWithinAnyRoot(path, rootSet)) continue;
    const tail = tailOf(path);
    const eligible = includePlacement
      ? tail.includes(".") && !isInventoriedFile(tree, path)
      : APPLE_BUNDLE_EXTENSION.test(tail);
    if (eligible) paths.add(path);
  }
  const observed = [...paths].sort(compare).flatMap((path) => {
    const { layout, directories } = bundleLayout(path, tree);
    const role = rootSet.has(path)
      ? "application"
      : APPLE_BUNDLE_EXTENSION.test(tailOf(path))
        ? bundleRole(path)
        : "bundle";
    const bundle = {
      path,
      layout,
      role,
      role_basis: "path-convention",
      info_plist_path: infoPlistPath(directories, layout, tree),
      executable_candidates: executableCandidates(directories, layout, tree),
      signing_paths: signingPaths(directories, tree),
    } satisfies Omit<Bundle, "parent_path">;
    return !includePlacement ||
      rootSet.has(path) ||
      hasBundleAnatomy(bundle, directories, tree)
      ? [bundle]
      : [];
  });
  const observedPaths = new Set(observed.map(({ path }) => path));
  return observed.map((bundle) => ({
    ...bundle,
    parent_path: enclosingBundle(bundle.path, observedPaths),
  }));
};

/**
 * A layout directory alone can be an empty grouping folder. An Info.plist in
 * any content directory corroborates the bundle: with several framework
 * versions the applicable plist is unknown, but each one was still observed.
 */
const hasBundleAnatomy = (
  bundle: Omit<Bundle, "parent_path">,
  directories: readonly string[],
  tree: Tree,
): boolean => {
  if (
    directories.some((directory) => {
      const plist = infoPlistIn(directory, bundle.layout, tree);
      return plist !== null && !tree.duplicateFiles.has(plist);
    })
  )
    return true;
  const name = tailOf(bundle.path).replace(/\.framework$/iu, "");
  return bundle.executable_candidates.some(
    (path) =>
      !tree.duplicateFiles.has(path) &&
      (bundle.layout === "macos-deep" ||
        (bundle.role === "framework" && anatomyNameIs(tailOf(path), name))),
  );
};

/**
 * Keep directory identity separate from authenticated file content before name
 * selection. Symlinks are indexed by name only; their targets are not inventoried.
 */
export interface AppleBundleTree {
  readonly directories: ReadonlyMap<string, ReadonlySet<string>>;
  readonly files: ReadonlyMap<string, ReadonlyMap<string, Entry>>;
  readonly links: ReadonlyMap<string, ReadonlySet<string>>;
  /** File paths that occur more than once; `files` keeps only the last occurrence. */
  readonly duplicateFiles: ReadonlySet<string>;
  /** Directories the inventory lists; `directories` also holds those implied by deeper paths. */
  readonly listedDirectories: ReadonlySet<string>;
}
type Tree = AppleBundleTree;

const indexTree = (entries: readonly Entry[]): Tree => {
  const directories = new Map<string, Set<string>>();
  const files = new Map<string, Map<string, Entry>>();
  const links = new Map<string, Set<string>>();
  const duplicateFiles = new Set<string>();
  const listedDirectories = new Set<string>();
  for (const entry of entries) {
    const { path, kind } = entry;
    if (isSidecar(path)) continue;
    if (kind === "directory") listedDirectories.add(path);
    const segments = path.split("/");
    let parent = "";
    for (const [index, segment] of segments.entries()) {
      const leaf = index === segments.length - 1;
      if (!leaf || kind === "directory") {
        addToMapSet(directories, parent, segment);
      } else if (kind === "file") {
        const children = files.get(parent) ?? new Map<string, Entry>();
        if (children.has(segment)) duplicateFiles.add(path);
        children.set(segment, entry);
        files.set(parent, children);
      } else if (kind === "symlink") {
        addToMapSet(links, parent, segment);
      }
      parent = joinPath(parent, segment);
    }
  }
  return { directories, files, links, duplicateFiles, listedDirectories };
};

const isInventoriedFile = (tree: Tree, path: string): boolean => {
  const slash = path.lastIndexOf("/");
  const parent = slash === -1 ? "" : path.slice(0, slash);
  return tree.files.get(parent)?.has(path.slice(slash + 1)) === true;
};

function* directoryPaths(tree: Tree): Iterable<string> {
  for (const [parent, names] of tree.directories)
    for (const name of names) yield joinPath(parent, name);
}

export const joinPath = (directory: string, name: string): string =>
  directory === "" ? name : `${directory}/${name}`;

/** Tree key of a bundle path; the inventoried root bundle `.` is the empty key. */
export const directoryOf = (bundle: string): string =>
  bundle === "." ? "" : bundle;

const enclosingBundle = (
  path: string,
  bundles: ReadonlySet<string>,
): string | null => {
  if (path === ".") return null;
  return findWithinRoot(parentPath(path), bundles);
};

/** Resolve the layout and its applicable directories from the same tree. */
const bundleLayout = (
  bundle: string,
  tree: Tree,
): { layout: Bundle["layout"]; directories: readonly string[] } => {
  const directory = directoryOf(bundle);
  const contents = namedDirectory(tree, directory, "Contents");
  if (contents !== null)
    return { layout: "macos-deep", directories: [contents] };
  const versions = namedDirectory(tree, directory, "Versions");
  if (versions === null) return { layout: "shallow", directories: [directory] };
  // Only real version directories count: Current is a symlink, and files
  // such as .DS_Store are not versions.
  return {
    layout: "versioned-framework",
    directories: [...(tree.directories.get(versions) ?? [])]
      .filter((version) => !anatomyNameIs(version, "Current"))
      .map((version) => joinPath(versions, version))
      .sort(compare),
  };
};

/** Content directories; `Versions/Current` is a symlink outside the inventory. */
export const contentDirectories = (
  bundle: string,
  tree: Tree,
): readonly string[] => bundleLayout(bundle, tree).directories;

const bundleRole = (bundle: string): Bundle["role"] => {
  const segments = bundle.split("/");
  const name = (segments.at(-1) ?? "").toLowerCase();
  const container = segments.at(-2);
  if (name.endsWith(".appex")) return "app-extension";
  if (name.endsWith(".xpc")) return "xpc-service";
  if (name.endsWith(".framework")) return "framework";
  if (name.endsWith(".systemextension")) return "system-extension";
  if (name.endsWith(".dext")) return "driver-extension";
  if (name.endsWith(".bundle")) {
    if (anatomyNameIs(container ?? "", "PlugIns")) return "plug-in";
    return anatomyNameIs(container ?? "", "Resources")
      ? "resource-bundle"
      : "bundle";
  }
  if (!name.endsWith(".app")) return "plug-in";
  if (
    anatomyNameIs(container ?? "", "LoginItems") &&
    anatomyNameIs(segments.at(-3) ?? "", "Library")
  )
    return "login-item";
  if (anatomyNameIs(container ?? "", "Helpers")) return "helper-application";
  return "nested-application";
};

/** Files directly inside one directory; nested bundles are deeper paths. */
const directFiles = (directory: string, tree: Tree): Entry[] =>
  [...(tree.files.get(directory)?.values() ?? [])].sort((left, right) =>
    compare(left.path, right.path),
  );

/** Select applicable entry kinds before applying Apple's case preference. */
export const namedDirectory = (
  tree: Tree,
  directory: string,
  expected: string,
): string | null => {
  const name = anatomyChild(tree.directories.get(directory), expected);
  return name === null ? null : joinPath(directory, name);
};

export const namedFile = (
  tree: Tree,
  directory: string,
  expected: string,
): string | null => {
  const name = anatomyChild(tree.files.get(directory)?.keys(), expected);
  return name === null ? null : joinPath(directory, name);
};

const infoPlistPath = (
  directories: readonly string[],
  layout: Bundle["layout"],
  tree: Tree,
): string | null => {
  // With several real versions, Versions/Current (a symlink outside the
  // inventory) decides which plist applies, so the plist stays unknown.
  if (directories.length !== 1) return null;
  const directory = directories[0];
  return directory === undefined ? null : infoPlistIn(directory, layout, tree);
};

/** The Info.plist one content directory holds, by its layout's convention. */
const infoPlistIn = (
  directory: string,
  layout: Bundle["layout"],
  tree: Tree,
): string | null => {
  if (layout === "macos-deep") return namedFile(tree, directory, "Info.plist");
  // A framework version keeps Info.plist in Resources/ (CoreFoundation's
  // version-0 layout). A flattened macOS framework is that directory without
  // the Versions/ wrapper; an iOS-style shallow bundle keeps it at its root,
  // which takes precedence.
  const resources = namedDirectory(tree, directory, "Resources");
  const resourcePlist =
    resources === null ? null : namedFile(tree, resources, "Info.plist");
  if (layout === "versioned-framework") return resourcePlist;
  return namedFile(tree, directory, "Info.plist") ?? resourcePlist;
};

const executableCandidates = (
  directories: readonly string[],
  layout: Bundle["layout"],
  tree: Tree,
): string[] =>
  directories
    .flatMap((directory) => {
      const executableDirectory =
        layout === "macos-deep"
          ? namedDirectory(tree, directory, "MacOS")
          : directory;
      return executableDirectory === null
        ? []
        : directFiles(executableDirectory, tree);
    })
    .filter(
      ({ component }) =>
        component !== undefined && isMachOFormat(component.format),
    )
    .map(({ path }) => path);

const signingPaths = (directories: readonly string[], tree: Tree): string[] =>
  directories
    .flatMap((directory) => {
      const signature = namedDirectory(tree, directory, "_CodeSignature");
      return [
        signature === null ? null : namedFile(tree, signature, "CodeResources"),
        namedFile(tree, directory, "embedded.provisionprofile"),
        namedFile(tree, directory, "embedded.mobileprovision"),
      ];
    })
    .filter((path): path is string => path !== null)
    .sort(compare);

/**
 * A shallow bundle with Info.plist at its root has an iOS-family layout. The
 * layout alone does not tell iOS, tvOS, watchOS, and visionOS apart. An empty
 * or partial bundle has no Contents/ either, and a flattened macOS framework
 * keeps Info.plist in Resources/.
 */
export const hasIosFamilyLayout = ({
  path,
  layout,
  info_plist_path: plist,
}: Bundle): boolean =>
  layout === "shallow" &&
  plist !== null &&
  parentPath(plist) === directoryOf(path);

/** Platforms of application roots whose layout was observed, not assumed. */
export const platformsOf = (bundles: readonly Bundle[]): ("ios" | "macos")[] =>
  [
    ...new Set(
      bundles.flatMap((bundle) => {
        if (bundle.role !== "application") return [];
        if (bundle.layout === "macos-deep") return ["macos" as const];
        if (hasIosFamilyLayout(bundle)) return ["ios" as const];
        return [];
      }),
    ),
  ].sort(compare);

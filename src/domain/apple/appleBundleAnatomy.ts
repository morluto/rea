import { parentPath } from "../inventoryParentPath.js";
import { z } from "zod";

import { addToMapSet } from "../addToMapSet.js";
import { isMachOFormat } from "../binaryTargetTypes.js";
import type { ProjectedInventoryEntry } from "../mobileApplicationGraphProjection.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { APPLE_BUNDLE_EXTENSION } from "./appleBundleTypes.js";

const pathSchema = z.string().min(1);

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

export type AppleAnatomyEntry = Pick<
  ProjectedInventoryEntry,
  "path" | "kind" | "component"
>;
type Entry = AppleAnatomyEntry;

export const isSidecar = (path: string): boolean => {
  const segments = path.split("/");
  return (
    segments.includes("__MACOSX") || (segments.at(-1) ?? "").startsWith("._")
  );
};

export const isWithinAnyRoot = (
  path: string,
  rootSet: ReadonlySet<string>,
): boolean => rootSet.has(".") || findWithinRoot(path, rootSet) !== null;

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

export const anatomyNameIs = (actual: string, expected: string): boolean =>
  actual.toLocaleLowerCase("en-US") === expected.toLocaleLowerCase("en-US");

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

export const isPrivilegedHelperPath = (path: string): boolean =>
  anatomyTailMatches(path, ["Contents", "Library", "LaunchServices", "*"]);

interface AnatomySubject {
  readonly name: string;
  readonly format: string;
  readonly acceptsShallowApps?: true;
}

export const projectAppleBundleAnatomy = (
  entries: readonly Entry[],
  subject: AnatomySubject,
  includePlacement = false,
): AppleBundleAnatomy => {
  const tree = indexTree(entries);
  const roots = applicationRoots(tree, subject);
  return { tree, roots, bundles: detectBundles(tree, roots, includePlacement) };
};

export interface AppleBundleAnatomy {
  readonly tree: AppleBundleTree;
  readonly roots: string[];
  readonly bundles: Bundle[];
}

const applicationRoots = (tree: Tree, subject: AnatomySubject): string[] => {
  if (subject.format === "directory" && /\.app$/iu.test(subject.name))
    return ["."];
  const found = new Set<string>();
  if (subject.format === "ipa") {
    for (const payload of tree.directories.get("") ?? []) {
      if (!anatomyNameIs(payload, "Payload")) continue;
      for (const app of tree.directories.get(payload) ?? [])
        if (/\.app$/iu.test(app)) found.add(joinPath(payload, app));
    }
  } else {
    for (const path of directoryPaths(tree))
      if (
        /\.app$/iu.test(path) &&
        (namedDirectory(tree, path, "Contents") !== null ||
          (subject.acceptsShallowApps === true &&
            namedFile(tree, path, "Info.plist") !== null))
      )
        found.add(path);
  }
  return [...found]
    .filter((root) => !isWithinAnyRoot(parentPath(root), found))
    .sort(compare);
};

const tailOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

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

export interface AppleBundleTree {
  readonly directories: ReadonlyMap<string, ReadonlySet<string>>;
  readonly files: ReadonlyMap<string, ReadonlyMap<string, Entry>>;
  readonly links: ReadonlyMap<string, ReadonlySet<string>>;
  readonly duplicateFiles: ReadonlySet<string>;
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

export const directoryOf = (bundle: string): string =>
  bundle === "." ? "" : bundle;

const enclosingBundle = (
  path: string,
  bundles: ReadonlySet<string>,
): string | null => {
  if (path === ".") return null;
  return findWithinRoot(parentPath(path), bundles);
};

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
  return {
    layout: "versioned-framework",
    directories: [...(tree.directories.get(versions) ?? [])]
      .filter((version) => !anatomyNameIs(version, "Current"))
      .map((version) => joinPath(versions, version))
      .sort(compare),
  };
};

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
  if (directories.length !== 1) return null;
  const directory = directories[0];
  return directory === undefined ? null : infoPlistIn(directory, layout, tree);
};

const infoPlistIn = (
  directory: string,
  layout: Bundle["layout"],
  tree: Tree,
): string | null => {
  if (layout === "macos-deep") return namedFile(tree, directory, "Info.plist");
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
  directories.flatMap((directory) => {
    const executableDirectory =
      layout === "macos-deep"
        ? namedDirectory(tree, directory, "MacOS")
        : directory;
    if (executableDirectory === null) return [];
    const files = tree.files.get(executableDirectory)?.values() ?? [];
    const paths: string[] = [];
    for (const { path, component } of files)
      if (component !== undefined && isMachOFormat(component.format))
        paths.push(path);
    return paths.sort(compare);
  });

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

export const hasIosFamilyLayout = ({
  path,
  layout,
  info_plist_path: plist,
}: Bundle): boolean =>
  layout === "shallow" &&
  plist !== null &&
  parentPath(plist) === directoryOf(path);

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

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

type Entry = Pick<ProjectedInventoryEntry, "path" | "kind" | "component">;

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
) => {
  const tree = indexTree(entries);
  const roots = applicationRoots(tree, subject);
  return { roots, bundles: detectBundles(tree, roots) };
};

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

const detectBundles = (tree: Tree, roots: readonly string[]): Bundle[] => {
  const rootSet = new Set<string>(roots);
  const paths = new Set<string>(roots);
  for (const path of directoryPaths(tree)) {
    const slash = path.lastIndexOf("/");
    const tail = slash < 0 ? path : path.slice(slash + 1);
    if (APPLE_BUNDLE_EXTENSION.test(tail) && isWithinAnyRoot(path, rootSet))
      paths.add(path);
  }
  return [...paths].sort(compare).map((path) => {
    const { layout, directories } = bundleLayout(path, tree);
    return {
      path,
      parent_path: enclosingBundle(path, paths),
      layout,
      role: rootSet.has(path) ? "application" : bundleRole(path),
      role_basis: "path-convention",
      info_plist_path: infoPlistPath(directories, layout, tree),
      executable_candidates: executableCandidates(directories, layout, tree),
      signing_paths: signingPaths(directories, tree),
    } satisfies Bundle;
  });
};

interface Tree {
  readonly directories: ReadonlyMap<string, ReadonlySet<string>>;
  readonly files: ReadonlyMap<string, ReadonlyMap<string, Entry>>;
}

const indexTree = (entries: readonly Entry[]): Tree => {
  const directories = new Map<string, Set<string>>();
  const files = new Map<string, Map<string, Entry>>();
  for (const entry of entries) {
    const { path, kind } = entry;
    if (isSidecar(path)) continue;
    const segments = path.split("/");
    let parent = "";
    for (const [index, segment] of segments.entries()) {
      const leaf = index === segments.length - 1;
      if (!leaf || kind === "directory") {
        addToMapSet(directories, parent, segment);
      } else if (kind === "file") {
        const children = files.get(parent) ?? new Map<string, Entry>();
        children.set(segment, entry);
        files.set(parent, children);
      }
      parent = joinPath(parent, segment);
    }
  }
  return { directories, files };
};

function* directoryPaths(tree: Tree): Iterable<string> {
  for (const [parent, names] of tree.directories)
    for (const name of names) yield joinPath(parent, name);
}

const joinPath = (directory: string, name: string): string =>
  directory === "" ? name : `${directory}/${name}`;

const directoryOf = (bundle: string): string => (bundle === "." ? "" : bundle);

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

const namedDirectory = (
  tree: Tree,
  directory: string,
  expected: string,
): string | null => {
  const name = anatomyChild(tree.directories.get(directory), expected);
  return name === null ? null : joinPath(directory, name);
};

const namedFile = (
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
  if (directory === undefined) return null;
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

export const platformsOf = (bundles: readonly Bundle[]): ("ios" | "macos")[] =>
  [
    ...new Set(
      bundles.flatMap(({ path, role, layout, info_plist_path: plist }) => {
        if (role !== "application") return [];
        if (layout === "macos-deep") return ["macos" as const];
        if (
          layout === "shallow" &&
          plist !== null &&
          parentPath(plist) === directoryOf(path)
        )
          return ["ios" as const];
        return [];
      }),
    ),
  ].sort(compare);

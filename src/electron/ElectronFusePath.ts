import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { assertArtifactReadActive } from "../resources/index.js";
import type { BigIntStats } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, sep } from "node:path";

import { isPathWithinRoot } from "../domain/localPath.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";

const FRAMEWORK_EXTENSION = ".framework";
const STANDARD_FRAMEWORK_NAME = `Electron Framework${FRAMEWORK_EXTENSION}`;
const PRODUCT_FRAMEWORK_NAME = /^.+ Framework\.framework$/u;
const APPLICATION_LAYOUTS = [
  ["app.asar"],
  ["default_app.asar"],
  ["app", "package.json"],
] as const;
const MAX_SYMLINK_HOPS = 32;

export interface ElectronFusePathNode {
  readonly path: string;
  readonly metadata: BigIntStats;
}
export interface ResolvedElectronFuseFile {
  readonly path: string;
  readonly metadata: BigIntStats;
  readonly nodes: readonly ElectronFusePathNode[];
}
export interface ResolvedElectronFuseTarget {
  readonly selectedPath: string;
  readonly file: ResolvedElectronFuseFile;
}

export class ElectronFusePathFailure extends Error {
  constructor(
    readonly reason: "invalid_value" | "invalid_format",
    message: string,
  ) {
    super(message);
    this.name = "ElectronFusePathFailure";
  }
}

type WalkResult =
  | ({ readonly kind: "file" } & ResolvedElectronFuseFile)
  | { readonly kind: "absent" | "escapes" | "not-file" | "loop" };

export const resolveElectronFuseTarget = async (
  selectedPath: string,
  signal?: AbortSignal,
): Promise<ResolvedElectronFuseTarget> => {
  assertArtifactReadActive(signal);
  const metadata = await lstat(selectedPath, { bigint: true });
  let file: ResolvedElectronFuseFile;
  if (metadata.isSymbolicLink())
    file = await resolveFrameworkSymlink(selectedPath, signal);
  else if (metadata.isFile())
    file =
      frameworkRootOf(selectedPath) === null
        ? { path: selectedPath, metadata, nodes: [] }
        : await resolveFrameworkSymlink(selectedPath, signal);
  else if (metadata.isDirectory()) {
    file = await resolveBundleBinary(selectedPath, signal);
    file = {
      ...file,
      nodes: [{ path: selectedPath, metadata }, ...file.nodes],
    };
  } else
    throw new ElectronFusePathFailure(
      "invalid_format",
      `Expected a regular file or Electron app bundle: ${selectedPath}`,
    );
  return { selectedPath, file };
};

const resolveFrameworkSymlink = async (
  selectedPath: string,
  signal?: AbortSignal,
): Promise<ResolvedElectronFuseFile> => {
  const root = frameworkRootOf(selectedPath);
  if (root === null)
    throw new ElectronFusePathFailure(
      "invalid_format",
      `Expected a regular file without a symlink: ${selectedPath}`,
    );
  const nodes = await requireFrameworkRoot(root, selectedPath);
  const relativePath = relativeInside(root, selectedPath);
  if (relativePath === null) throw pathWalkFailure("escapes", selectedPath);
  return requireFile(
    await resolveInside(root, relativePath, signal),
    selectedPath,
    nodes,
  );
};

const resolveBundleBinary = async (
  selectedPath: string,
  signal?: AbortSignal,
): Promise<ResolvedElectronFuseFile> => {
  const directory = await resolveDirectorySuffix(selectedPath, signal);
  const name = basename(directory.path);
  let file: ResolvedElectronFuseFile;
  if (PRODUCT_FRAMEWORK_NAME.test(name))
    file = await resolveKnownBinary(directory.path, selectedPath, signal);
  else if (name.endsWith(".app"))
    file = await resolveKnownBinary(
      await applicationFramework(directory.path),
      selectedPath,
      signal,
    );
  else
    throw new ElectronFusePathFailure(
      "invalid_format",
      `Expected an Electron .app bundle, ${STANDARD_FRAMEWORK_NAME} directory, or executable file: ${selectedPath}`,
    );
  return { ...file, nodes: [...directory.nodes, ...file.nodes] };
};

const applicationFramework = async (app: string): Promise<string> => {
  const contents = appendPath(app, "Contents");
  const frameworks = appendPath(contents, "Frameworks");
  const standard = appendPath(frameworks, STANDARD_FRAMEWORK_NAME);
  if ((await pathExists(standard)) || !(await holdsElectronLayout(contents)))
    return standard;
  const renamed = (await directoryNames(frameworks)).filter((name) =>
    PRODUCT_FRAMEWORK_NAME.test(name),
  );
  return renamed.length === 1 ? appendPath(frameworks, renamed[0]!) : standard;
};

const holdsElectronLayout = async (contents: string): Promise<boolean> => {
  for (const layout of APPLICATION_LAYOUTS)
    if (await pathExists(appendPath(contents, "Resources", ...layout)))
      return true;
  return false;
};

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return true;
  } catch (cause: unknown) {
    if (isMissingPathError(cause)) return false;
    throw cause;
  }
};

const directoryNames = async (path: string): Promise<readonly string[]> => {
  try {
    return await readdir(path);
  } catch (cause: unknown) {
    if (isMissingPathError(cause)) return [];
    throw cause;
  }
};

const resolveDirectorySuffix = async (
  selectedPath: string,
  signal?: AbortSignal,
): Promise<{
  readonly path: string;
  readonly nodes: readonly ElectronFusePathNode[];
}> => {
  let path = selectedPath;
  const pending: string[] = [];
  const nodes: ElectronFusePathNode[] = [];
  while (true) {
    assertArtifactReadActive(signal);
    const name = basename(path);
    if (name !== "") while (path.endsWith(sep)) path = path.slice(0, -1);
    if (name === "." || name === "..") {
      pending.push(name);
      path = dirname(path);
      continue;
    }
    const component = pending.pop();
    if (component === undefined) return { path, nodes };
    if (component === ".") continue;
    const metadata = await lstat(path, { bigint: true });
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new ElectronFusePathFailure(
        "invalid_value",
        `A bundle path ending in '..' requires a real directory before each parent segment: ${selectedPath}`,
      );
    nodes.push({ path, metadata });
    path = dirname(path);
  }
};

const resolveKnownBinary = async (
  root: string,
  bundle: string,
  signal: AbortSignal | undefined,
): Promise<ResolvedElectronFuseFile> => {
  const nodes = await requireFrameworkRoot(root, bundle);
  const binary = basename(root, FRAMEWORK_EXTENSION);
  for (const candidate of [
    binary,
    `Versions/Current/${binary}`,
    `Versions/A/${binary}`,
  ]) {
    const selected = await resolveInside(root, candidate, signal);
    if (selected.kind === "file") return requireFile(selected, bundle, nodes);
    if (selected.kind !== "absent")
      throw pathWalkFailure(selected.kind, bundle);
  }
  throw new ElectronFusePathFailure(
    "invalid_value",
    `Electron Framework binary was not found inside ${bundle}.`,
  );
};

const resolveInside = async (
  root: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<WalkResult> => {
  const pending = relativePath.split("/").filter((segment) => segment !== "");
  const resolved: string[] = [];
  const nodes: ElectronFusePathNode[] = [];
  let fileMetadata: BigIntStats | undefined;
  let hops = 0;
  let last: "file" | "directory" | undefined;
  while (pending.length > 0) {
    assertArtifactReadActive(signal);
    const segment = pending.shift() ?? "";
    if (segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) return { kind: "escapes" };
      resolved.pop();
      last = "directory";
      continue;
    }
    const absolute = appendPath(root, ...resolved, segment);
    if (!isPathWithinRoot(root, absolute)) return { kind: "escapes" };
    let metadata;
    try {
      metadata = await lstat(absolute, { bigint: true });
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return { kind: "absent" };
      throw cause;
    }
    if (metadata.isSymbolicLink()) {
      nodes.push({ path: absolute, metadata });
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return { kind: "loop" };
      const rawTarget = await readlink(absolute, { encoding: "buffer" });
      let target: string;
      try {
        target = decodeStrictUtf8(rawTarget, "preserve");
      } catch {
        throw new ElectronFusePathFailure(
          "invalid_value",
          `Framework symlink target is not valid UTF-8 (raw target bytes: ${rawTarget.toString("hex")}): ${absolute}`,
        );
      }
      const absoluteTarget = isAbsolute(target);
      const relativeTarget = absoluteTarget
        ? relativeInside(root, target)
        : target;
      if (relativeTarget === null) return { kind: "escapes" };
      if (absoluteTarget) resolved.length = 0;
      pending.unshift(...symlinkTargetSegments(relativeTarget));
      continue;
    }
    if (metadata.isDirectory()) {
      nodes.push({ path: absolute, metadata });
      resolved.push(segment);
      last = "directory";
      continue;
    }
    if (!metadata.isFile() || pending.length > 0) return { kind: "not-file" };
    resolved.push(segment);
    fileMetadata = metadata;
    last = "file";
  }
  if (last !== "file" || fileMetadata === undefined)
    return { kind: "not-file" };
  const path = appendPath(root, ...resolved);
  return isPathWithinRoot(root, path)
    ? { kind: "file", path, metadata: fileMetadata, nodes }
    : { kind: "escapes" };
};

const requireFrameworkRoot = async (
  root: string,
  selectedPath: string,
): Promise<readonly ElectronFusePathNode[]> => {
  const frameworks = dirname(root);
  const contents = dirname(frameworks);
  const app = dirname(contents);
  if (
    basename(frameworks) === "Frameworks" &&
    basename(contents) === "Contents" &&
    basename(app).endsWith(".app")
  )
    return requireRealDirectories(
      dirname(app),
      [basename(app), "Contents", "Frameworks", basename(root)],
      selectedPath,
    );
  else
    return requireRealDirectories(
      dirname(root),
      [basename(root)],
      selectedPath,
    );
};

const requireRealDirectories = async (
  anchor: string,
  segments: readonly string[],
  selectedPath: string,
): Promise<readonly ElectronFusePathNode[]> => {
  let current = anchor;
  const nodes: ElectronFusePathNode[] = [];
  for (const segment of segments) {
    current = appendPath(current, segment);
    let metadata;
    try {
      metadata = await lstat(current, { bigint: true });
    } catch (cause: unknown) {
      if (isMissingPathError(cause))
        throw new ElectronFusePathFailure(
          "invalid_value",
          `Electron Framework binary was not found inside ${selectedPath}.`,
        );
      throw cause;
    }
    nodes.push({ path: current, metadata });
    if (metadata.isSymbolicLink())
      throw pathWalkFailure("escapes", selectedPath);
    if (!metadata.isDirectory())
      throw pathWalkFailure("not-file", selectedPath);
  }
  return nodes;
};

const requireFile = (
  walk: WalkResult,
  selectedPath: string,
  nodes: readonly ElectronFusePathNode[],
): ResolvedElectronFuseFile => {
  if (walk.kind === "file")
    return {
      path: walk.path,
      metadata: walk.metadata,
      nodes: [...nodes, ...walk.nodes],
    };
  if (walk.kind === "absent")
    throw new ElectronFusePathFailure(
      "invalid_value",
      `Electron Framework symlink target was not found: ${selectedPath}`,
    );
  throw pathWalkFailure(walk.kind, selectedPath);
};

const pathWalkFailure = (
  kind: "escapes" | "not-file" | "loop",
  path: string,
): ElectronFusePathFailure =>
  new ElectronFusePathFailure(
    "invalid_value",
    kind === "escapes"
      ? `Framework symlink escapes its framework: ${path}`
      : kind === "loop"
        ? `Framework symlink hop limit exceeded: ${path}`
        : `Electron Framework path is not a regular file: ${path}`,
  );

const frameworkRootOf = (path: string): string | null => {
  let current = dirname(path);
  while (!PRODUCT_FRAMEWORK_NAME.test(basename(current))) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
};

const relativeInside = (root: string, path: string): string | null => {
  const platformRoot = root.split("/").join(sep);
  const platformPath = path.split("/").join(sep);
  const prefix = platformRoot.endsWith(sep)
    ? platformRoot
    : `${platformRoot}${sep}`;
  if (!platformPath.startsWith(prefix)) return null;
  const value = platformPath.slice(prefix.length);
  return value === "" ? null : value.split(sep).join("/");
};

const appendPath = (parent: string, ...segments: readonly string[]): string =>
  `${parent}${parent.endsWith(sep) ? "" : sep}${segments.join(sep)}`;

const symlinkTargetSegments = (target: string): readonly string[] => {
  const separator = HOST_PLATFORM.platform === "win32" ? /[\\/]/u : /\//u;
  const parts = target.split(separator).filter((part) => part !== "");
  if (separator.test(target.slice(-1))) parts.push(".");
  return parts;
};

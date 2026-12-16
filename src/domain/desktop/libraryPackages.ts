import { appendAll } from "../appendAll.js";
import { posix } from "node:path";

import type { Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { fromUbuntuNobleArchive } from "./appExportInstall.js";
import { isWithinAny } from "./desktopStateDiff.js";
import type {
  ElfDependencies,
  ElfDependenciesFailure,
  ElfLibraryIdentity,
} from "./elfDependencies.js";

export interface LinkerCacheEntry {
  readonly soname: string;
  readonly flags: readonly string[];
  readonly path: string;
}

const CACHE_LINE = /^\s+(?<soname>\S+) \((?<flags>[^)]*)\) => (?<path>\/.+)$/u;

export const parseLinkerCache = (output: string): readonly LinkerCacheEntry[] =>
  output.split("\n").flatMap((line) => {
    const groups = CACHE_LINE.exec(line)?.groups;
    return groups?.soname === undefined || groups.path === undefined
      ? []
      : [
          {
            soname: groups.soname,
            flags: (groups.flags ?? "").split(",").map((flag) => flag.trim()),
            path: groups.path,
          },
        ];
  });

const CACHE_FLAGS: ReadonlyMap<number, string> = new Map([
  [62, "x86-64"],
  [183, "AArch64"],
]);
const MACHINE_FLAGS = new Set(CACHE_FLAGS.values());

const cachedPaths = (
  cache: readonly LinkerCacheEntry[],
  soname: string,
  machine: number,
): readonly string[] => {
  const matching = cache.filter((entry) => entry.soname === soname);
  const flag = CACHE_FLAGS.get(machine);
  if (flag !== undefined)
    return matching
      .filter((entry) => entry.flags.includes(flag))
      .map((entry) => entry.path);
  const unclassified = matching.filter(
    (entry) => !entry.flags.some((name) => MACHINE_FLAGS.has(name)),
  );
  return (unclassified.length > 0 ? unclassified : matching).map(
    (entry) => entry.path,
  );
};

interface LoadedObject {
  readonly path: string;
  readonly dependencies: ElfDependencies;
  readonly loader: LoadedObject | undefined;
}

const HOST_LOADER_TOKEN =
  /\$(?:(?:LIB|PLATFORM)(?![A-Za-z0-9_])|\{(?:LIB|PLATFORM)\})/u;
const ORIGIN_TOKEN = /\$(?:ORIGIN(?![A-Za-z0-9_])|\{ORIGIN\})/gu;

const expandOrigin = (owner: string, declaration: string): string =>
  declaration.replace(ORIGIN_TOKEN, () => posix.dirname(owner));

const expanded = (
  owner: string,
  directories: readonly string[],
): readonly string[] =>
  directories
    .filter((path) => !path.replace(ORIGIN_TOKEN, "").includes("$"))
    .map((path) => expandOrigin(owner, path))
    .filter((path) => path.startsWith("/"));

const searchDirectories = (object: LoadedObject): readonly string[] => {
  const rpaths: string[] = [];
  if (object.dependencies.runpath === undefined)
    for (let at: LoadedObject | undefined = object; at; at = at.loader)
      appendAll(rpaths, expanded(at.path, at.dependencies.rpath));
  return [
    ...new Set([
      ...rpaths,
      ...expanded(object.path, object.dependencies.runpath ?? []),
    ]),
  ];
};

async function* libraryCandidates(
  request: string,
  directories: readonly string[],
  machine: number,
  cache: readonly LinkerCacheEntry[],
  host: LibraryWalkHost,
): AsyncGenerator<{ path: string; unprobed: boolean }> {
  if (request.startsWith("/")) {
    yield { path: request, unprobed: false };
    return;
  }
  const unprobed: string[] = [];
  if (!request.includes("/"))
    for (const directory of directories) {
      const candidate = `${directory}/${request}`;
      const probe = await host.isFile(candidate);
      if (probe.kind === "file") {
        if (probe.isFile) yield { path: candidate, unprobed: false };
      } else if (probe.unreachable) unprobed.push(candidate);
      else yield { path: candidate, unprobed: false };
    }
  for (const path of cachedPaths(cache, request, machine))
    yield { path, unprobed: false };
  for (const path of unprobed) yield { path, unprobed: true };
}

export interface LibraryLookupAlias {
  readonly path: string;
  readonly ownershipPath: string;
}

export interface LibraryPath {
  readonly path: string;
  readonly ownershipPath: string;
  readonly resolvedPath: string;
  readonly fileIdentity: string;
  readonly requiredAliases: readonly LibraryLookupAlias[];
}

export type LibraryFileProbe =
  | { readonly kind: "file"; readonly isFile: boolean }
  | {
      readonly kind: "unknown";
      readonly unreachable: boolean;
    };
export interface LibraryWalkHost {
  readonly resolvePath: (path: string) => Promise<LibraryPath | undefined>;
  readonly dependencies: (
    path: string,
    expected: ElfLibraryIdentity,
  ) => Promise<Result<ElfDependencies, ElfDependenciesFailure>>;
  readonly isFile: (path: string) => Promise<LibraryFileProbe>;
}

export interface LibraryClosure {
  readonly requiredAliases: readonly LibraryLookupAlias[];
  readonly libraries: readonly {
    readonly soname: string;
    readonly ownershipPath: string;
    readonly path: string;
    readonly resolvedPath: string;
  }[];
  readonly missing: readonly string[];
  readonly unreadable: readonly {
    readonly path: string;
    readonly reason: string;
  }[];
  readonly truncated: boolean;
}

export const libraryClosure = async (
  executable: { readonly path: string; readonly dependencies: ElfDependencies },
  cache: readonly LinkerCacheEntry[],
  host: LibraryWalkHost,
  limit: number,
): Promise<LibraryClosure> => {
  const resolvedLookups = new Map<string, LibraryPath>();
  const seen = new Set<string>();
  const closure = {
    requiredAliases: [] as LibraryLookupAlias[],
    libraries: [] as LibraryClosure["libraries"][number][],
    missing: [] as string[],
    unreadable: [] as LibraryClosure["unreadable"][number][],
    truncated: false,
  };
  const rootPath = await host.resolvePath(executable.path);
  if (rootPath === undefined) {
    closure.unreadable.push({
      path: executable.path,
      reason: "the executable's filesystem path could not be resolved",
    });
    return closure;
  }
  const root = { ...executable, path: rootPath.resolvedPath };
  const ownFolder = posix.dirname(root.path);
  const queue: LoadedObject[] = [{ ...root, loader: undefined }];
  const walkedObjects = new Set([rootPath.fileIdentity]);
  const retainedAliases = new Set<string>();
  for (const object of queue) {
    const directories = searchDirectories(object);
    for (const soname of object.dependencies.needed) {
      const expandedRequest = expandOrigin(object.path, soname);
      const unsupported =
        HOST_LOADER_TOKEN.test(soname) ||
        (expandedRequest !== soname &&
          soname.replace(ORIGIN_TOKEN, "").includes("$"));
      const direct = !unsupported && expandedRequest.startsWith("/");
      let directPath = direct
        ? resolvedLookups.get(expandedRequest)
        : undefined;
      if (direct && directPath === undefined) {
        if (seen.size >= limit) return { ...closure, truncated: true };
        directPath = await host.resolvePath(expandedRequest);
        if (directPath !== undefined && resolvedLookups.size < limit)
          resolvedLookups.set(expandedRequest, directPath);
      }
      const request = directPath?.path ?? expandedRequest;
      const key =
        unsupported || (direct && directPath === undefined)
          ? compositeKey(["unresolved", object.path, soname])
          : compositeKey([
              "lookup",
              request,
              directPath?.ownershipPath ?? request,
              ...(directPath?.requiredAliases.flatMap((alias) => [
                alias.path,
                alias.ownershipPath,
              ]) ?? []),
            ]);
      if (seen.has(key)) continue;
      if (seen.size >= limit) return { ...closure, truncated: true };
      seen.add(key);
      if (unsupported) {
        closure.unreadable.push({
          path: object.path,
          reason: `DT_NEEDED ${JSON.stringify(soname)} contains an unsupported dynamic token or dollar expression`,
        });
        continue;
      }
      if (direct && directPath === undefined) {
        closure.unreadable.push({
          path: expandedRequest,
          reason: "the library's filesystem path could not be resolved",
        });
        continue;
      }
      let selected:
        | (LibraryPath & {
            lookupPath: string;
            dependencies: Result<ElfDependencies, ElfDependenciesFailure>;
          })
        | undefined;
      let unresolved = false;
      let unprobed: LibraryClosure["unreadable"][number] | undefined;
      for await (const {
        path: candidate,
        unprobed: couldNotProbe,
      } of libraryCandidates(
        request,
        directories,
        object.dependencies.machine,
        cache,
        host,
      )) {
        const resolved = request.startsWith("/")
          ? directPath
          : await host.resolvePath(candidate);
        if (resolved === undefined) {
          if (couldNotProbe) {
            unprobed ??= {
              path: candidate,
              reason: "the library's filesystem path could not be resolved",
            };
            continue;
          }
          closure.unreadable.push({
            path: candidate,
            reason: "the library's filesystem path could not be resolved",
          });
          unresolved = true;
          break;
        }
        const { path, resolvedPath } = resolved;
        const dependencies = await host.dependencies(
          resolvedPath,
          object.dependencies,
        );
        if (!dependencies.ok && dependencies.error.identity === null) {
          if (couldNotProbe) {
            unprobed ??= { path, reason: dependencies.error.reason };
            continue;
          }
          closure.unreadable.push({
            path,
            reason: dependencies.error.reason,
          });
          unresolved = true;
          break;
        }
        if (!dependencies.ok && dependencies.error.kind === "incompatible") {
          if (request.startsWith("/")) {
            closure.unreadable.push({
              path,
              reason: dependencies.error.reason,
            });
            unresolved = true;
            break;
          }
          continue;
        }
        selected = {
          path,
          resolvedPath,
          fileIdentity: resolved.fileIdentity,
          lookupPath: request.startsWith("/") ? expandedRequest : candidate,
          ownershipPath: resolved.ownershipPath,
          requiredAliases: resolved.requiredAliases,
          dependencies,
        };
        break;
      }
      if (selected === undefined) {
        if (unprobed !== undefined) closure.unreadable.push(unprobed);
        else if (!unresolved) closure.missing.push(soname);
        continue;
      }
      const { path, resolvedPath, fileIdentity, lookupPath, dependencies } =
        selected;
      for (const alias of selected.requiredAliases) {
        const key = compositeKey([alias.path, alias.ownershipPath]);
        if (isWithinAny(alias.path, [ownFolder]) || retainedAliases.has(key))
          continue;
        retainedAliases.add(key);
        closure.requiredAliases.push(alias);
      }
      if (
        !isWithinAny(path, [ownFolder]) ||
        !isWithinAny(resolvedPath, [ownFolder])
      )
        closure.libraries.push({
          soname,
          ownershipPath: selected.ownershipPath,
          path,
          resolvedPath,
        });
      if (dependencies.ok) {
        if (!walkedObjects.has(fileIdentity)) {
          walkedObjects.add(fileIdentity);
          queue.push({
            path: lookupPath,
            dependencies: dependencies.value,
            loader: object,
          });
        }
      } else
        closure.unreadable.push({ path, reason: dependencies.error.reason });
    }
  }
  return closure;
};

export const libraryPackageNames = (
  owners: readonly string[],
  ownPackage: string,
): readonly string[] =>
  [
    ...new Set(
      owners
        .map((owner) => owner.split(":")[0] ?? owner)
        .filter((name) => name !== ownPackage.split(":")[0]),
    ),
  ].sort();

export const installableLibraryPackages = (
  names: readonly string[],
  available: {
    readonly sources: ReadonlyMap<string, readonly string[]>;
    readonly origins: ReadonlyMap<string, string | null> | undefined;
    readonly declared: ReadonlySet<string>;
  },
): {
  readonly installable: string[];
  readonly uninstallable: string[];
  readonly supplied: ReadonlyMap<string, readonly string[]>;
} => {
  const installable: string[] = [];
  const uninstallable: string[] = [];
  const supplied = new Map<string, readonly string[]>();
  for (const name of names) {
    const sources = available.sources.get(name) ?? [];
    const declared = sources.filter((source) => available.declared.has(source));
    const archive = fromUbuntuNobleArchive(
      sources,
      available.origins === undefined
        ? undefined
        : sources.map((source) => available.origins?.get(source) ?? null),
    );
    if (archive || declared.length > 0) installable.push(name);
    else uninstallable.push(name);
    if (!archive && declared.length > 0) supplied.set(name, declared);
  }
  return { installable, uninstallable, supplied };
};

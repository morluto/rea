import { deb822Paragraphs } from "./aptRepositories.js";
import type { DesktopPackage, DesktopPackageFile } from "./desktopCapture.js";

/** The control fields REA asks `dpkg-deb --field` for, in its order. */
export const PACKAGE_FILE_FIELDS = [
  "Package",
  "Version",
  "Architecture",
  "Depends",
  "Pre-Depends",
] as const;

/** A package file's control fields, each relationship field split into its entries. */
export type PackageFileFields = Omit<
  DesktopPackageFile,
  "name" | "sha256" | "size"
>;

/** Debian policy's package names: lowercase letters, digits, `+`, `-` and `.`, at least two long. */
export const DEBIAN_PACKAGE_NAME = /^[a-z0-9][a-z0-9+.\x2d]+$/u;

/** The comma-separated entries of a relationship field, each on one line with its spacing collapsed. */
const relationEntries = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.replace(/\s+/gu, " ").trim())
    .filter((entry) => entry.length > 0);

/**
 * The fields `dpkg-deb --field FILE Package Version Architecture Depends
 * Pre-Depends` prints as `Name: value` lines, a field the file lacks left
 * out; undefined without Package, Version and Architecture.
 */
export const parseDpkgDebFields = (
  output: string,
): PackageFileFields | undefined => {
  const fields = deb822Paragraphs(output)[0];
  const name = fields?.get("package") ?? "";
  const version = fields?.get("version") ?? "";
  const architecture = fields?.get("architecture") ?? "";
  if (name.length === 0 || version.length === 0 || architecture.length === 0)
    return undefined;
  return {
    package: name,
    version,
    architecture,
    depends: relationEntries(fields?.get("depends")),
    pre_depends: relationEntries(fields?.get("pre-depends")),
  };
};

/** Why a package file is not the installed version, or undefined when its name, version and architecture are dpkg's. */
export const packageFileMismatch = (
  fields: PackageFileFields,
  installed: Pick<DesktopPackage, "name" | "version" | "architecture">,
): string | undefined => {
  const name = installed.name?.split(":")[0] ?? null;
  if (
    fields.package === name &&
    fields.version === installed.version &&
    fields.architecture === installed.architecture
  )
    return undefined;
  return `holds ${fields.package} ${fields.version} (${fields.architecture}), not the installed ${name ?? "package"} ${installed.version ?? "of unknown version"} (${installed.architecture ?? "unknown architecture"})`;
};

const alternativeName = (alternative: string): string =>
  alternative.trim().split(/[\s(:[<]/u)[0] ?? "";

const resolveAlternative = (
  alternatives: readonly string[],
  librarySet: ReadonlySet<string>,
): string => {
  const [first = ""] = alternatives;
  const directMatch = alternatives.find((alt) => librarySet.has(alt));
  if (directMatch !== undefined) return directMatch;
  const t64Match = alternatives
    .map((alt) => `${alt}t64`)
    .find((t64) => librarySet.has(t64));
  return t64Match ?? first;
};

/**
 * The packages apt installs before a package file: each Depends and
 * Pre-Depends entry resolved to an installable package without its
 * architecture qualifier (`:any`) or version constraint, once each. When
 * `installedLibraries` is provided, an entry resolves to a matching installed
 * alternative or its Ubuntu 24.04 `t64` transition package (e.g. `libasound2`
 * -> `libasound2t64`) instead of emitting an unresolvable virtual target. An
 * entry whose first alternative names no package is returned apart.
 */
export const dependencyPackages = (
  file: Pick<DesktopPackageFile, "depends" | "pre_depends">,
  installedLibraries: readonly string[] = [],
): {
  readonly names: readonly string[];
  readonly unread: readonly string[];
} => {
  const names = new Set<string>();
  const unread: string[] = [];
  const librarySet = new Set(installedLibraries);
  for (const entry of [...file.depends, ...file.pre_depends]) {
    const rawAlternatives = entry.split("|");
    const first = alternativeName(rawAlternatives[0] ?? "");
    if (!DEBIAN_PACKAGE_NAME.test(first)) {
      unread.push(entry);
      continue;
    }
    const alternatives = rawAlternatives
      .map(alternativeName)
      .filter((name) => DEBIAN_PACKAGE_NAME.test(name));
    names.add(
      librarySet.size === 0
        ? first
        : resolveAlternative(alternatives, librarySet),
    );
  }
  return { names: [...names], unread };
};

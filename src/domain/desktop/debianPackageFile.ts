import { deb822Paragraphs } from "./aptRepositories.js";
import type { DesktopPackage, DesktopPackageFile } from "./desktopCapture.js";

export const PACKAGE_FILE_FIELDS = [
  "Package",
  "Version",
  "Architecture",
  "Depends",
  "Pre-Depends",
] as const;

export type PackageFileFields = Omit<
  DesktopPackageFile,
  "name" | "sha256" | "size"
>;

export const DEBIAN_PACKAGE_NAME = /^[a-z0-9][a-z0-9+.\x2d]+$/u;

const relationEntries = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.replace(/\s+/gu, " ").trim())
    .filter((entry) => entry.length > 0);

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

const relationName = (relation: string): string =>
  relation.trim().split(/[\s(:[<]/u)[0] ?? "";

const declaredDependencies = (
  file: Pick<DesktopPackageFile, "depends" | "pre_depends">,
): {
  readonly names: readonly string[];
  readonly unread: readonly string[];
} => {
  const names = new Set<string>();
  const unread: string[] = [];
  for (const entry of [...file.depends, ...file.pre_depends]) {
    const name = relationName(entry.split("|")[0] ?? "");
    if (DEBIAN_PACKAGE_NAME.test(name)) names.add(name);
    else unread.push(entry);
  }
  return { names: [...names], unread };
};

export const dependencyPackages = (
  file: Pick<
    DesktopPackageFile,
    "depends" | "pre_depends" | "dependency_providers"
  >,
): {
  readonly names: readonly string[];
  readonly unread: readonly string[];
} => {
  const { names, unread } = declaredDependencies(file);
  const providers = new Map(Object.entries(file.dependency_providers ?? {}));
  return {
    names: [...new Set(names.flatMap((name) => providers.get(name) ?? [name]))],
    unread,
  };
};

export const DPKG_PROVIDES_FORMAT =
  "${Package}\\t${db:Status-Status}\\t${Provides}\\n";

export const parseDependencyProviders = (
  output: string,
  file: Pick<DesktopPackageFile, "depends" | "pre_depends">,
): Record<string, string[]> | undefined => {
  const installed = new Set<string>();
  const provided = new Map<string, Set<string>>();
  for (const row of output.split("\n")) {
    if (row.length === 0) continue;
    const [name = "", status, provides, ...rest] = row.split("\t");
    if (
      !DEBIAN_PACKAGE_NAME.test(name) ||
      status === undefined ||
      provides === undefined ||
      rest.length > 0
    )
      return undefined;
    if (status !== "installed") continue;
    installed.add(name);
    for (const relation of provides.split(",")) {
      const virtual = relationName(relation);
      if (virtual.length === 0) continue;
      if (!DEBIAN_PACKAGE_NAME.test(virtual)) return undefined;
      provided.set(virtual, (provided.get(virtual) ?? new Set()).add(name));
    }
  }
  const providers: Record<string, string[]> = {};
  for (const name of declaredDependencies(file).names) {
    const by = provided.get(name);
    if (!installed.has(name) && by !== undefined) providers[name] = [...by];
  }
  return providers;
};

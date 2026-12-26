const PACKAGE_MANIFEST = "package.json";

export const npmInstalledPath = (storedName: string): string | null => {
  const firstSlash = storedName.indexOf("/");
  if (firstSlash === -1) return null;
  const root =
    /\/(?!\/\?\/)|[a-z]:[\\/]?|[\\/]{2}[^\\/]+[\\/]+[^\\/]+(?:[\\/]|$)|[\\/]/iuy;
  let start = firstSlash + 1;
  root.lastIndex = start;
  while (root.test(storedName)) start = root.lastIndex;
  const relative = storedName.slice(start);
  if (relative.split(/[\\/]/u).includes("..")) return null;
  const installed = relative
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  return installed === "" ? null : installed;
};

export const npmBundledPackageLocation = (
  installedPath: string,
): string | undefined => {
  const segments = installedPath.split("/");
  if (segments.pop() !== PACKAGE_MANIFEST || segments.length === 0)
    return undefined;
  let index = 0;
  while (index < segments.length) {
    if (segments[index] !== "node_modules") return undefined;
    const name = segments[index + 1];
    if (name === undefined) return undefined;
    const packageName = name.startsWith("@") ? segments[index + 2] : name;
    if (packageName === undefined || packageName.startsWith("."))
      return undefined;
    index += name.startsWith("@") ? 3 : 2;
  }
  return segments.join("/");
};

const INSTALL_INPUT = /(?:^|\/)(?:package\.json|binding\.gyp)$/iu;

export const npmInstallInputVariant = (
  storedName: string,
): string | undefined => {
  const installed = npmInstalledPath(storedName.replaceAll("\\", "/"));
  if (installed === null || !INSTALL_INPUT.test(installed)) return undefined;
  const path = installed
    .replace(/(?<=^|\/)node_modules(?=\/)/giu, "node_modules")
    .replace(/[^/]+$/u, (name) => name.toLowerCase());
  if (path === npmInstalledPath(storedName)) return undefined;
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  return directory === "" ||
    npmBundledPackageLocation(`${directory}${PACKAGE_MANIFEST}`) !== undefined
    ? path
    : undefined;
};

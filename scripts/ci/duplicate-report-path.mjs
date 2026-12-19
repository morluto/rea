import path from "node:path";

const ordinaryWindowsPath = (value) => {
  const normalized = path.win32.normalize(value);
  const { root } = path.win32.parse(normalized);
  if (root.toLowerCase() === "\\\\?\\unc\\")
    return `\\\\${normalized.slice(root.length)}`;
  return /^\\\\\?\\[A-Za-z]:\\$/u.test(root) ? normalized.slice(4) : normalized;
};

export const duplicateReportPath = (root, filename, paths = path) => {
  if (paths.sep !== "\\") return paths.relative(root, filename);
  const from = ordinaryWindowsPath(root);
  const to = ordinaryWindowsPath(filename);
  const differentVolume =
    paths.isAbsolute(to) &&
    paths.parse(from).root.toLowerCase() !== paths.parse(to).root.toLowerCase();
  return (
    differentVolume ? paths.normalize(filename) : paths.relative(from, to)
  )
    .split(paths.sep)
    .join("/");
};

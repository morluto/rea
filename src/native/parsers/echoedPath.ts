export const withoutEchoedPathHeader = (
  output: string,
  path: string | undefined,
): string => {
  if (path === undefined || !output.startsWith(path)) return output;
  const header = /^(?: \(architecture [^)\n]*\)| \[[^\]\n]*\])?:\r?\n/u.exec(
    output.slice(path.length),
  );
  return header === null
    ? output
    : output.slice(path.length + header[0].length);
};

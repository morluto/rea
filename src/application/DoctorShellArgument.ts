export const doctorShellArgument = (
  value: string,
  platform: NodeJS.Platform,
): string => {
  if (platform === "win32")
    return /^(?!@)[\w./:@%+=-]+$/u.test(value)
      ? value
      : `'${value.replaceAll("'", "''")}'`;
  return /^[\w./:@%+=,-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
};

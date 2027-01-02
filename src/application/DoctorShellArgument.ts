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

export const doctorShellCommand = (
  argv: readonly string[],
  platform: NodeJS.Platform,
): string => {
  const command = argv
    .map((argument) => doctorShellArgument(argument, platform))
    .join(" ");
  return platform === "win32" && command.startsWith("'")
    ? `& ${command}`
    : command;
};

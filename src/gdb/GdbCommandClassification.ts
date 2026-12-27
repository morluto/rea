const GDB_BUILTIN_ALIASES: ReadonlyMap<string, string> = new Map([
  ["d", "delete"],
  ["p", "print"],
  ["pi", "python-interactive"],
  ["s", "step"],
  ["t", "thread"],
  ["w", "with"],
]);

const gdbCommandWord = (
  command: string,
): { readonly word: string; readonly rest: string } | undefined => {
  const match = /^\s*([\w.-]+)/u.exec(command);
  if (match?.[1] === undefined) return undefined;
  const word = match[1].toLowerCase();
  return {
    word: GDB_BUILTIN_ALIASES.get(word) ?? word,
    rest: command.slice(match[0].length),
  };
};

export const gdbOneShotCommandMayInvalidateDetachProof = (
  command: string,
): boolean => {
  if (commandMayChangeInferiorOutput(command)) return true;
  const firstToken = gdbCommandWord(command)?.word;
  if (
    firstToken !== undefined &&
    (["source", "define", "alias"].some((name) =>
      name.startsWith(firstToken),
    ) ||
      "python-interactive".startsWith(firstToken))
  )
    return true;
  return /[<>]{1,2}|&>|[\r\n;]/u.test(command);
};

export const commandMayChangeInferiorOutput = (command: string): boolean => {
  // These exact read-only TTY inspections ("show inferior-tty", "help
  // inferior-tty", MI "-inferior-tty-show") cannot reconfigure the output
  // sink, so they must not revoke the startup verification. Keep compound
  // commands and abbreviations under the conservative rules below
  // (fail-closed).
  if (
    /^[ \t]*(?:show|help)[ \t]+inferior-tty[ \t]*$/iu.test(command) ||
    /^[ \t]*-inferior-tty-show[ \t]*$/iu.test(command)
  )
    return false;
  const parsed = gdbCommandWord(command);
  const firstToken = parsed?.word;
  const setting =
    firstToken === "set" || firstToken === "with"
      ? /^\s+(\S+)/u.exec(parsed?.rest ?? "")?.[1]
      : undefined;
  const maySetInferiorTty =
    setting !== undefined && "inferior-tty".startsWith(setting.toLowerCase());
  const mayBeTtyCommand =
    firstToken !== undefined && "tty".startsWith(firstToken);
  const mayDefineAlias =
    firstToken !== undefined && "alias".startsWith(firstToken);
  const mayRunWithOutputRedirection =
    firstToken !== undefined &&
    ["run", "start", "starti"].some((name) => name.startsWith(firstToken)) &&
    /[<>]{1,2}|&>/u.test(parsed?.rest ?? "");
  return (
    maySetInferiorTty ||
    mayBeTtyCommand ||
    mayDefineAlias ||
    /\binferior-tty\b/iu.test(command) ||
    /^\s*(?:source|define)\b/iu.test(command) ||
    (firstToken !== undefined &&
      (firstToken === "wit" ||
        firstToken === "with" ||
        firstToken.startsWith("py"))) ||
    mayRunWithOutputRedirection
  );
};

import { win32 } from "node:path";

import { snapshotEnvironment } from "./snapshotEnvironment.js";

export type WindowsBatchCommandFailure =
  | "invalid_comspec"
  | "empty"
  | "metacharacter";

export class WindowsBatchCommandError extends Error {
  constructor(
    readonly reason: WindowsBatchCommandFailure,
    message: string,
  ) {
    super(message);
    this.name = "WindowsBatchCommandError";
  }
}

export interface WindowsBatchCommand {
  readonly command: string;
  readonly arguments: readonly string[];
}

export const isWindowsBatchFile = (command: string): boolean =>
  /\.(?:bat|cmd)$/iu.test(command);

const percentExpansion = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== "%") continue;
    const next = value.indexOf("%", index + 1);
    if (next === -1) return false;
    if (next > index + 1) return true;
  }
  return false;
};

export const quoteWindowsBatchToken = (value: string): string => {
  if (value.length === 0)
    throw new WindowsBatchCommandError(
      "empty",
      "Windows batch arguments cannot be empty",
    );
  if (
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n") ||
    value.includes('"') ||
    percentExpansion(value)
  )
    throw new WindowsBatchCommandError(
      "metacharacter",
      "Windows batch arguments cannot contain command-interpreter metacharacters",
    );
  return `"${value}"`;
};

export const windowsBatchCommand = (options: {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly batchPath: string;
  readonly arguments: readonly string[];
  readonly comSpec?: string;
}): WindowsBatchCommand => {
  const environment = snapshotEnvironment(options.environment, "win32");
  const systemRoot = environment.SYSTEMROOT;
  const comSpec =
    options.comSpec ??
    environment.COMSPEC ??
    (systemRoot === undefined
      ? "C:\\Windows\\System32\\cmd.exe"
      : win32.join(systemRoot, "System32", "cmd.exe"));
  if (
    !win32.isAbsolute(comSpec) ||
    win32.basename(comSpec).toLowerCase() !== "cmd.exe"
  )
    throw new WindowsBatchCommandError(
      "invalid_comspec",
      "Windows ComSpec must be an absolute cmd.exe path",
    );
  const tokens = [options.batchPath, ...options.arguments].map(
    quoteWindowsBatchToken,
  );
  const joined = tokens.join(" ");
  if (percentExpansion(joined))
    throw new WindowsBatchCommandError(
      "metacharacter",
      "Windows batch arguments cannot contain command-interpreter metacharacters",
    );
  return {
    command: comSpec,
    arguments: ["/d", "/e:on", "/v:off", "/s", "/c", `"${joined}"`],
  };
};

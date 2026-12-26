import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { appendCallerPath } from "../filesystem/callerPath.js";

const HOMEBREW_COMMANDS = [
  "brew",
  "/opt/homebrew/bin/brew",
  "/usr/local/bin/brew",
] as const;

export const probeHomebrew = async <T>(
  probe: (command: string) => Promise<T | undefined>,
): Promise<T | undefined> => {
  for (const command of HOMEBREW_COMMANDS) {
    const result = await probe(command);
    if (result !== undefined) return result;
  }
  return undefined;
};

const caskDirectoriesSchema = z
  .object({ appdir: z.string().min(1).optional() })
  .loose();
const caskConfigSchema = z
  .object({
    default: caskDirectoriesSchema.optional(),
    env: caskDirectoriesSchema.optional(),
    explicit: caskDirectoriesSchema.optional(),
  })
  .loose();

export const installedCaskAppdir = async (
  caskroom: string,
  token: string,
  home: string,
): Promise<string | undefined> => {
  let text: string;
  try {
    text = await readFile(
      join(caskroom, token, ".metadata", "config.json"),
      "utf8",
    );
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause: unknown) {
    void cause;
    return undefined;
  }
  const config = caskConfigSchema.safeParse(parsed);
  if (!config.success) return undefined;
  const appdir =
    config.data.explicit?.appdir ??
    config.data.env?.appdir ??
    config.data.default?.appdir;
  if (appdir === undefined) return undefined;
  return appdir.startsWith("~/")
    ? appendCallerPath(home, appdir.slice(2))
    : appdir;
};

import { resolve } from "node:path";

import type { z } from "zod";

import { createCli } from "../../../src/cli.js";
import { parseCliArgv } from "../../../src/cli/argvParser.js";
import { cliCommands } from "../../../src/cli/commandRegistry.js";
import { isJavaScriptApplicationPath } from "../../../src/cli/coreBinaryCommands.js";

const commands = new Map(
  cliCommands(createCli({})).map((entry) => [entry.name, entry] as const),
);
export const cliDetailCommands = [...commands.values()]
  .filter(({ definition }) => {
    const detail: z.ZodType | undefined = definition.options?.shape.detail;
    return (
      typeof detail?.safeParse === "function" &&
      detail.safeParse("complete").success
    );
  })
  .map(({ name }) => name);

const analyzeEntry = commands.get("analyze");
const jsOptionKeys = new Set(
  Object.keys(
    commands.get("analyze-javascript-application")?.definition.options?.shape ??
      {},
  ),
);

export const selectsAnalyzeJavaScriptRoute = async (
  commandArgs: readonly string[],
  cwd: string | undefined,
): Promise<boolean> => {
  if (analyzeEntry === undefined) return false;
  const parsed = parseCliArgv(commandArgs, analyzeEntry.definition);
  if (!parsed.ok) return false;
  const suppliedOptions = Object.entries(parsed.value.options)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  if (!suppliedOptions.every((key) => jsOptionKeys.has(key))) return false;
  const target = parsed.value.args.path;
  if (typeof target !== "string" || target.length === 0) return false;
  return isJavaScriptApplicationPath(resolve(cwd ?? process.cwd(), target));
};

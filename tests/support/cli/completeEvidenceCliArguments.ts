import { inject } from "vitest";
import { parseCliGlobalArguments } from "../../../src/cliBuiltinArguments.js";
import { COMPLETE_DETAIL } from "../completeDetail.js";

export const completeEvidenceCliArguments = async (
  arguments_: readonly string[],
  cwd?: string,
): Promise<readonly string[]> => {
  const [command, ...rest] = arguments_;
  if (command === undefined) return arguments_;
  const global = parseCliGlobalArguments(arguments_);
  if (
    global.flags.has("--help") ||
    global.flags.has("-h") ||
    global.flags.has("--schema")
  )
    return arguments_;
  const selects = (flag: string) =>
    rest.some(
      (argument) => argument === flag || argument.startsWith(`${flag}=`),
    );
  if (selects("--detail") || selects("--view")) return arguments_;
  const commands =
    inject("cliDetailCommands") ??
    (await import("./cliDetailMetadata.js")).cliDetailCommands;
  if (!commands.includes(command)) return arguments_;
  if (command === "analyze") {
    const { selectsAnalyzeJavaScriptRoute } =
      await import("./cliDetailMetadata.js");
    if (!(await selectsAnalyzeJavaScriptRoute(global.command.slice(1), cwd)))
      return arguments_;
  }
  return [command, ...COMPLETE_DETAIL, ...rest];
};

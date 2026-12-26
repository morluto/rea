import { createCommandCli } from "./commandCli.js";
import pino from "pino";

import { registerProcessCommands } from "../../../src/cli/processCommands.js";
import { serveInProcessCli } from "./serveInProcessCli.js";

export const compareProcessCaptureFiles = async (
  left: string,
  right: string,
  traceSpecification?: string,
): Promise<unknown> => {
  const cli = createCommandCli();
  registerProcessCommands(cli, pino({ level: "silent" }), {});
  const { stdout } = await serveInProcessCli(cli, [
    "compare-process-captures",
    left,
    right,
    ...(traceSpecification === undefined ? [] : [traceSpecification]),
    "--json",
  ]);
  return JSON.parse(stdout) as unknown;
};

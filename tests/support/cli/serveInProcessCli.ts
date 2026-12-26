import type { CliInstance } from "../../../src/cli/types.js";

export interface ServedCli {
  readonly stdout: string;
  readonly exitCode: number;
}

export const serveInProcessCli = async (
  cli: Pick<CliInstance, "serve">,
  argv: readonly string[],
): Promise<ServedCli> => {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  let stdout = "";
  let explicitExit: number | undefined;
  try {
    await cli.serve([...argv], {
      env: {},
      exit: (code) => {
        explicitExit = code;
      },
      stdout: (text) => {
        stdout += text;
      },
    });
    return {
      stdout,
      exitCode: explicitExit ?? Number(process.exitCode ?? 0),
    };
  } finally {
    process.exitCode = previousExitCode;
  }
};

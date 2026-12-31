import { expect } from "vitest";

import { createCli } from "../../../src/cli.js";
import {
  serveInProcessCli,
  type ServedCli,
} from "../../support/cli/serveInProcessCli.js";

type Environment = Readonly<Record<string, string | undefined>>;

export const createCaseCli = (environment: Environment = {}) => {
  const cli = createCli(environment);
  return (argv: readonly string[]): Promise<ServedCli> =>
    serveInProcessCli(cli, argv);
};

export const serveCli = (
  argv: readonly string[],
  environment: Environment = {},
): Promise<ServedCli> => createCaseCli(environment)(argv);

export const expectConfigurationRefusal = (
  result: ServedCli,
  reason: string,
  repair: string,
): void => {
  expect(result.exitCode, result.stdout).toBe(1);
  const output = JSON.parse(result.stdout) as {
    code?: unknown;
    message?: unknown;
    remediation?: { action?: unknown };
  };
  expect(output.code).toBe("capability_unavailable");
  expect(output.message).toEqual(expect.stringContaining(reason));
  expect(output.remediation?.action).toEqual(expect.stringContaining(repair));
};

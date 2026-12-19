import { isRecord } from "../../../src/kernel/isRecord.js";
import type { ProcessResult } from "../process/processFixture.js";

export interface CliResult extends ProcessResult {
  readonly json: unknown | undefined;
}

const parseCliStdout = (stdout: string): unknown | undefined => {
  const document = stdout.trim();
  if (document.length === 0) return undefined;
  try {
    return JSON.parse(document) as unknown;
  } catch {
    return undefined;
  }
};

export const withParsedStdout = (result: ProcessResult): CliResult => ({
  ...result,
  json: parseCliStdout(result.stdout),
});

export const normalizedResult = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value) || !isRecord(value.normalized_result))
    throw new TypeError("Missing CLI normalized result");
  return value.normalized_result;
};

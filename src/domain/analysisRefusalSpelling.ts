import { AsyncLocalStorage } from "node:async_hooks";
import type { AnalysisCallerLifetime } from "./analysisErrorBase.js";

export interface AnalysisRefusalSpelling {
  readonly operationLabel?: (operation: string) => string | undefined;
  readonly callerLifetime?: AnalysisCallerLifetime;
  readonly control: (parameter: string, operation: string) => string;
  readonly call: (operation: string) => string;
  readonly providerSelection?: (providerId: string) => string | undefined;
}

export const MCP_REFUSAL_SPELLING: AnalysisRefusalSpelling = {
  operationLabel: (operation) => operation,
  control: (parameter) => parameter,
  call: (operation) => `the next ${operation} call`,
  providerSelection: (providerId) =>
    `open_binary with provider_id "${providerId}"`,
};

const spellings = new AsyncLocalStorage<AnalysisRefusalSpelling>();

export const runWithAnalysisRefusalSpelling = <Value>(
  spelling: AnalysisRefusalSpelling,
  run: () => Value,
): Value => spellings.run(spelling, run);

export const currentAnalysisRefusalSpelling = (): AnalysisRefusalSpelling =>
  spellings.getStore() ?? MCP_REFUSAL_SPELLING;

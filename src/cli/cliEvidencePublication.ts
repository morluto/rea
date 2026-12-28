import { AsyncLocalStorage } from "node:async_hooks";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { CliEvidenceRetention } from "./cliEvidenceRetention.js";

export interface PublishedEvidenceReceipt {
  readonly path?: string;
  readonly bytes: number;
}

interface PublicationContext {
  settled?: true;
  receipt?: PublishedEvidenceReceipt;
  readonly invocation?: CliPublicationInvocation;
}
const publication = new AsyncLocalStorage<PublicationContext>();

export interface CliPublicationInvocation {
  readonly agentBudgetSeed?: string | undefined;
  readonly hasFilterOutput?: boolean | undefined;
  readonly retention?: CliEvidenceRetention | undefined;
}

export const withCliEvidencePublication = <Value>(
  run: () => Value,
  invocation?: CliPublicationInvocation,
): Value =>
  publication.run(invocation === undefined ? {} : { invocation }, run);

export const cliPublicationInvocation = (): CliPublicationInvocation =>
  publication.getStore()?.invocation ?? {};

export const settleCliEvidenceDelivery = (): void => {
  const context = publication.getStore();
  if (context !== undefined) context.settled = true;
};

export const cliEvidenceDeliverySettled = (): boolean =>
  publication.getStore()?.settled === true;

export const recordCliEvidencePublication = (
  receipt: PublishedEvidenceReceipt,
): void => {
  const context = publication.getStore();
  if (context !== undefined) context.receipt = receipt;
};

export const clearCliEvidencePublication = (
  expected: PublishedEvidenceReceipt,
): void => {
  const context = publication.getStore();
  if (context?.receipt === expected) delete context.receipt;
};

export const cliEvidencePublicationReceipt = ():
  | PublishedEvidenceReceipt
  | undefined => publication.getStore()?.receipt;

export const retainCliPublicationOnError = <ErrorType extends AnalysisError>(
  error: ErrorType,
  receipt = cliEvidencePublicationReceipt(),
): ErrorType => {
  return receipt === undefined
    ? error
    : error.retainDiagnostics({ evidence_bundle: { ...receipt } });
};

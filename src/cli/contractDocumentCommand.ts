import { z } from "zod";
import type { Logger } from "pino";

import type { OutputSchemaContract } from "../contracts/toolSchemaMetadata.js";
import {
  cliOutcomeFromResult,
  logCliOutcome,
  type CliOutcome,
} from "../cliLogging.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import { budgetUndeliveredFailure } from "./analysisEvidenceDelivery.js";
import { withCommandCancellation } from "./commandCancellation.js";
import {
  parseCliJsonInput,
  resolveCliJsonPaths,
  selectCliJsonPaths,
} from "./cliJsonInput.js";
import { isRecord } from "../kernel/isRecord.js";
import { jsonInputArgument } from "./jsonInputArgument.js";
import {
  describeContractDocumentCommand,
  type CliDocumentProjection,
} from "./contractCliDocumentDescription.js";
import type {
  DocumentContract,
  CliEvidenceDeliveryChoice,
  CliOptionShape,
  CliOptionValues,
  ContractField,
} from "./contractCliDescriptionTypes.js";
import {
  contractDescriptionOperations,
  registerCliCommand,
} from "./commandRegistry.js";
import type { CliInstance } from "./types.js";

type DocumentCommandRegistration<
  Contract extends DocumentContract,
  CliOptions extends CliOptionShape,
> = CliDocumentProjection<ContractField<Contract>, CliOptions> & {
  readonly result: [Contract] extends [OutputSchemaContract]
    ? "contract" | "local"
    : "local";
};

export interface ContractDocumentContext<
  CliOptions extends Readonly<Record<string, unknown>> = Readonly<
    Record<string, unknown>
  >,
  Parsed = unknown,
> {
  readonly signal: AbortSignal;
  readonly operation: string;
  readonly spelled: unknown;
  readonly parsed: undefined;
  readonly parseWholeInput: () => Result<Parsed, AnalysisInputError>;
  readonly frame: z.ZodType;
  readonly delivery: CliEvidenceDeliveryChoice | undefined;
  readonly cliOptions: CliOptions;
  readonly sessionTarget: string | undefined;
  readonly opening: Readonly<Record<string, unknown>>;
}

const refusedDocumentFieldError = (
  operation: string,
  refusals: Readonly<Record<string, string>>,
  document: object,
): AnalysisError | undefined => {
  const issues = Object.entries(refusals)
    .filter(([field]) => Object.hasOwn(document, field))
    .map(([field, message]) => ({
      code: "custom" as const,
      path: [field],
      message,
      input: (document as Readonly<Record<string, unknown>>)[field],
    }));
  return issues.length === 0
    ? undefined
    : analysisInputErrorFromIssues(operation, issues, document);
};

export const registerContractDocumentCommand = <
  Contract extends DocumentContract,
  CliOptions extends CliOptionShape = Record<never, z.ZodType>,
>(
  cli: CliInstance,
  logger: Logger,
  contract: Contract,
  projection: DocumentCommandRegistration<Contract, CliOptions>,
  run: (
    document: unknown,
    context: ContractDocumentContext<
      CliOptionValues<CliOptions>,
      z.output<Contract["inputSchema"]>
    >,
  ) => Promise<CliOutcome>,
): void => {
  const description = describeContractDocumentCommand(contract, projection);
  const options = Object.fromEntries(
    [
      ...(description.sessionTarget?.options ?? []),
      ...description.deliveryOptions,
      ...description.cliOnlyOptions,
    ].map(({ key, schema }) => [key, schema]),
  );
  registerCliCommand(
    cli,
    description.command,
    {
      description: description.description,
      args: z.object({
        ...(description.sessionTarget === undefined
          ? {}
          : {
              [description.sessionTarget.key]: description.sessionTarget.schema,
            }),
        [description.key]: jsonInputArgument(
          description.documentDescription,
          description.content,
        ),
      }),
      ...(Object.keys(options).length === 0
        ? {}
        : { options: z.object(options) }),
      run: ({
        args,
        options: values,
      }: {
        readonly args: Readonly<Record<string, string>>;
        readonly options: Readonly<Record<string, unknown>>;
      }) =>
        withCommandCancellation((signal) =>
          logCliOutcome(logger, description.command, async () => {
            const budgetFailure = (outcome: CliOutcome, document?: unknown) =>
              budgetUndeliveredFailure(outcome, {
                operation: contract.name,
                signal,
                values: {
                  ...values,
                  ...args,
                  detail:
                    values.detail ??
                    (isRecord(document) ? document.detail : undefined),
                },
                inputPaths: () => [
                  ...(description.sessionTarget === undefined
                    ? []
                    : [args[description.sessionTarget.key]!]),
                  ...selectCliJsonPaths(document, description.callerPaths),
                ],
              });
            const delivery = description.admitDelivery(values);
            if (!delivery.ok)
              return budgetFailure(cliOutcomeFromResult(delivery));
            const opening =
              description.sessionTarget === undefined
                ? ok({} as Readonly<Record<string, unknown>>)
                : description.sessionTarget.admitOpening(
                    description.contract.name,
                    { ...values, ...args },
                  );
            if (!opening.ok)
              return budgetFailure(cliOutcomeFromResult(opening));
            const decoded = await parseCliJsonInput(
              args[description.key]!,
              contract.name,
              signal,
            );
            if (!decoded.ok)
              return budgetFailure(cliOutcomeFromResult(decoded));
            const refused =
              typeof decoded.value === "object" && decoded.value !== null
                ? refusedDocumentFieldError(
                    contract.name,
                    description.documentRefusals,
                    decoded.value,
                  )
                : undefined;
            if (refused !== undefined)
              return budgetFailure(
                cliOutcomeFromResult(err(refused)),
                decoded.value,
              );
            const document = resolveCliJsonPaths(
              decoded.value,
              description.callerPaths,
            );
            let admitted:
              | Result<z.output<Contract["inputSchema"]>, AnalysisInputError>
              | undefined;
            const parseWholeInput = () =>
              (admitted ??= (() => {
                const parsed = contract.inputSchema.safeParse(document);
                return parsed.success
                  ? ok(parsed.data as z.output<Contract["inputSchema"]>)
                  : err(
                      analysisInputErrorFromIssues(
                        contract.name,
                        parsed.error.issues,
                        decoded.value,
                        { schema: contract.inputSchema },
                      ),
                    );
              })());
            return budgetFailure(
              await run(document, {
                signal,
                operation: contract.name,
                spelled: decoded.value,
                parsed: undefined,
                parseWholeInput,
                frame: description.content,
                delivery: delivery.value,
                opening: opening.value,
                sessionTarget:
                  description.sessionTarget === undefined
                    ? undefined
                    : args[description.sessionTarget.key],
                cliOptions: description.cliOptionValues(
                  values,
                ) as CliOptionValues<CliOptions>,
              }),
              document,
            );
          }),
        ),
    } as never,
    {
      operations: contractDescriptionOperations(description),
      source: { kind: "document", description, result: projection.result },
    },
  );
};

import { z } from "zod";
import { invariantViolation } from "../domain/internalInvariant.js";
import type { Logger } from "pino";

import {
  type CliOutcome,
  cliAnalysisFailure,
  cliFailureOutcome,
  cliOutcomeFromResult,
  logCliOutcome,
} from "../cliLogging.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { CallerInputPaths } from "../domain/evidence.js";
import { err, ok, type Result } from "../domain/result.js";
import { budgetUndeliveredFailure } from "./analysisEvidenceDelivery.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import {
  describeContractCommand,
  describeOperationChoices,
} from "./contractCliDescription.js";
import type {
  CliContractProjection,
  CliEvidenceDeliveryChoice,
  CliOptionShape,
  CliOptionValues,
  ContractCliDescription,
  ContractCliEvidenceTargets,
  ContractCliSessionTarget,
  ContractField,
  ProjectedContract,
  CliCheckedJsonInputs,
  CliJsonInputCheck,
} from "./contractCliDescriptionTypes.js";
import {
  cliControlSource,
  recordCliResultControls,
} from "./cliResultControls.js";
import {
  cliResultControlsIn,
  projectCliInputFields,
} from "./projectCliAnalysisResult.js";
import {
  contractDescriptionOperations,
  distinctOperations,
  registerCliCommand,
} from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { optionFlagName } from "./optionFields.js";

export interface ContractCommandContext<
  CliOptions extends Readonly<Record<string, unknown>> = Readonly<
    Record<string, unknown>
  >,
  Parsed = unknown,
  Checked extends Readonly<Record<string, unknown>> = Readonly<
    Record<string, unknown>
  >,
> {
  readonly signal: AbortSignal;
  readonly operation: string;
  readonly callerInputs: CallerInputPaths;
  readonly sessionTarget: string | undefined;
  readonly evidenceTargets: CliEvidenceTargetSelection | undefined;
  readonly opening: Readonly<Record<string, unknown>>;
  readonly delivery: CliEvidenceDeliveryChoice | undefined;
  readonly parsed: Parsed | undefined;
  readonly parseWholeInput:
    | (() => Result<Parsed, AnalysisInputError>)
    | undefined;
  readonly checked: Checked;
  readonly cliOptions: CliOptions;
}

export const admittedContractInput = <Parsed>(context: {
  readonly operation: string;
  readonly parsed: Parsed | undefined;
  readonly parseWholeInput:
    | (() => Result<Parsed, AnalysisInputError>)
    | undefined;
}): Result<Parsed, AnalysisInputError> => {
  if (context.parsed !== undefined) return ok(context.parsed);
  if (context.parseWholeInput === undefined)
    throw invariantViolation(
      `${context.operation} does not admit its whole contract input on the CLI`,
    );
  return context.parseWholeInput();
};

export interface CliEvidenceTargetSelection {
  readonly source: string;
  readonly sourceFlags: Readonly<Record<string, string>>;
  readonly targets: readonly {
    readonly field: string;
    readonly key: string;
    readonly target: string;
  }[];
}

export const callerTargetPath = ({
  operation,
  callerInputs,
}: ContractCommandContext): string => {
  const { path } = callerInputs;
  if (typeof path !== "string")
    throw new Error(`${operation} has no caller path field named path`);
  return path;
};

export const projectCliResult = (
  outcome: CliOutcome,
  binding: Parameters<typeof projectCliInputFields>[1],
  outputSchema?: z.ZodType,
): CliOutcome => {
  if (outputSchema !== undefined && Object.keys(binding.flags).length > 0)
    recordCliResultControls(() =>
      cliResultControlsIn(
        cliControlSource(outcome, binding.operation),
        outputSchema,
        binding,
      ),
    );
  return outcome.projectFailure((value) =>
    projectCliInputFields(value, binding),
  );
};

export const contractInputPaths = (
  { evidenceTargets }: ContractCliDescription,
  values: Readonly<Record<string, unknown>>,
  callerInputs: CallerInputPaths,
): readonly string[] =>
  [
    values.path,
    ...(evidenceTargets?.targets ?? []).map(({ key }) => values[key]),
    ...Object.values(callerInputs).flat(),
  ].filter((path) => typeof path === "string");

export const contractFailureDelivery = (
  description: ContractCliDescription,
  values: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) => {
  const callerInputs = description.callerInputs(values);
  return {
    callerInputs,
    budgetFailure: (outcome: CliOutcome) =>
      budgetUndeliveredFailure(outcome, {
        operation: description.contract.name,
        signal,
        values,
        inputPaths: () => contractInputPaths(description, values, callerInputs),
      }),
  };
};

const admitOpening = (
  description: {
    readonly contract: { readonly name: string };
    readonly sessionTarget: ContractCliSessionTarget | undefined;
    readonly evidenceTargets?: ContractCliEvidenceTargets | undefined;
  },
  values: Readonly<Record<string, unknown>>,
): Result<Readonly<Record<string, unknown>>, AnalysisError> =>
  description.sessionTarget !== undefined
    ? description.sessionTarget.admitOpening(description.contract.name, values)
    : description.evidenceTargets !== undefined
      ? description.evidenceTargets.admitSource(
          description.contract.name,
          values,
        )
      : { ok: true, value: {} };

export const admitContractInputs = async (
  description: ContractCliDescription,
  values: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  route?: {
    readonly decoded: Readonly<Record<string, unknown>>;
    readonly remainingJson: ReadonlySet<string>;
  },
) => {
  const options = description.admitDeliveryOptions(route?.decoded ?? values);
  if (!options.ok) return err(cliOutcomeFromResult(options));
  const read = await readJsonInputs(
    description,
    options.value,
    signal,
    route?.remainingJson,
  );
  if (!read.ok) return read;
  const admitted = description.admit(read.value);
  if (!admitted.ok)
    return err(
      projectCliResult(
        cliOutcomeFromResult(admitted),
        description.inputBinding,
      ),
    );
  const opening = admitOpening(description, values);
  if (!opening.ok) return err(cliOutcomeFromResult(opening));
  return ok({
    ...admitted.value,
    opening: opening.value,
    checked: read.checked,
  });
};

export const commandPositionals = (
  description: ContractCliDescription,
): readonly { readonly key: string; readonly schema: z.ZodType }[] => [
  ...(description.sessionTarget === undefined
    ? []
    : [description.sessionTarget]),
  ...(description.evidenceTargets?.targets ?? []),
  ...description.parameters.filter(({ positional }) => positional),
  ...description.cliPositionals,
];

export const commandOptions = (
  description: ContractCliDescription,
): z.ZodType => {
  const object = z.object(
    Object.fromEntries([
      ...description.parameters
        .filter(({ positional }) => !positional)
        .map(({ key, schema }) => [key, schema] as const),
      ...[
        ...(description.sessionTarget?.options ?? []),
        ...(description.evidenceTargets?.options ?? []),
      ].map(({ key, schema }) => [key, schema] as const),
      ...description.cliOnlyOptions.map(
        ({ key, schema }) => [key, schema] as const,
      ),
      ...description.parameters.flatMap(({ selectorOption }) =>
        [selectorOption, selectorOption?.alternative].flatMap((option) =>
          option === undefined ? [] : [[option.key, option.schema] as const],
        ),
      ),
    ]),
  );
  const constrained =
    description.optionConstraints === undefined
      ? object
      : object.meta(description.optionConstraints);
  const { checkOptions } = description;
  return checkOptions === undefined
    ? constrained
    : constrained.superRefine((parsed, context) => {
        for (const { path, issue } of checkOptions(parsed))
          context.addIssue({ ...issue, path: [...path] } as never);
      });
};

export const registerContractCommand = <
  Contract extends ProjectedContract,
  CliOptions extends CliOptionShape = Record<never, z.ZodType>,
  Checks extends {
    readonly [Key in ContractField<Contract>]?: CliJsonInputCheck;
  } = Record<never, CliJsonInputCheck>,
>(
  cli: CliInstance,
  logger: Logger,
  contract: Contract,
  projection: CliContractProjection<ContractField<Contract>, CliOptions> & {
    readonly jsonInputChecks?: Checks;
  },
  run: (
    input: z.input<Contract["inputSchema"]>,
    context: ContractCommandContext<
      CliOptionValues<CliOptions>,
      z.output<Contract["inputSchema"]>,
      CliCheckedJsonInputs<Checks>
    >,
  ) => Promise<CliOutcome>,
): void => {
  const description = describeContractCommand(contract, projection);
  const chosen = describeOperationChoices(description, projection);
  const positionals = commandPositionals(description);
  const alias = Object.fromEntries(
    description.parameters.flatMap(({ key, alias: short, positional }) =>
      short === undefined || positional ? [] : [[key, short]],
    ),
  );
  registerCliCommand(
    cli,
    description.command,
    {
      description: description.description,
      ...(positionals.length === 0
        ? {}
        : {
            args: z.object(
              Object.fromEntries(
                positionals.map(({ key, schema }) => [key, schema]),
              ),
            ),
          }),
      options: commandOptions(description),
      ...(Object.keys(alias).length === 0 ? {} : { alias }),
      run: ({
        args,
        options,
      }: {
        readonly args?: Readonly<Record<string, unknown>>;
        readonly options: Readonly<Record<string, unknown>>;
      }) => {
        const values: Record<string, unknown> = { ...options, ...args };
        for (const { key, selectorOption } of description.parameters)
          if (selectorOption !== undefined) {
            values[key] = args?.[key];
            for (const option of [selectorOption, selectorOption.alternative])
              if (option !== undefined)
                values[option.valueKey] = options[option.key];
          }
        const selected =
          projection.operationBy === undefined
            ? description
            : (chosen.get(values[projection.operationBy.option]) ??
              description);
        return withCommandCancellation((signal) =>
          logCliOutcome(logger, description.command, async () => {
            const admitted = await admitContractInputs(
              selected,
              values,
              signal,
            );
            const { callerInputs, budgetFailure } = contractFailureDelivery(
              selected,
              values,
              signal,
            );
            if (!admitted.ok) return budgetFailure(admitted.error);
            const operations = contractDescriptionOperations(selected);
            const resultBinding =
              description.evidenceTargets === undefined
                ? { ...selected.inputBinding, operations }
                : {
                    ...selected.inputBinding,
                    operations,
                    flags: {
                      ...description.evidenceTargets.sourceFlags,
                      ...selected.inputBinding.flags,
                    },
                  };
            return projectCliResult(
              await budgetFailure(
                await run(
                  admitted.value.input as z.input<Contract["inputSchema"]>,
                  {
                    signal,
                    operation: selected.contract.name,
                    callerInputs,
                    sessionTarget:
                      description.sessionTarget === undefined
                        ? undefined
                        : (values[description.sessionTarget.key] as string),
                    evidenceTargets:
                      description.evidenceTargets === undefined
                        ? undefined
                        : {
                            source: description.evidenceTargets.source,
                            sourceFlags:
                              description.evidenceTargets.sourceFlags,
                            targets: description.evidenceTargets.targets.map(
                              ({ field, key }) => ({
                                field,
                                key,
                                target: values[key] as string,
                              }),
                            ),
                          },
                    opening: admitted.value.opening,
                    delivery: admitted.value.delivery,
                    parsed: admitted.value.parsed as
                      | z.output<Contract["inputSchema"]>
                      | undefined,
                    parseWholeInput: admitted.value.parseWholeInput as
                      | (() => Result<
                          z.output<Contract["inputSchema"]>,
                          AnalysisInputError
                        >)
                      | undefined,
                    checked: admitted.value
                      .checked as CliCheckedJsonInputs<Checks>,
                    cliOptions: selected.cliOptionValues(
                      values,
                    ) as CliOptionValues<CliOptions>,
                  },
                ),
              ),
              resultBinding,
              selected.contract.outputSchema,
            );
          }),
        );
      },
    } as never,
    {
      operations: distinctOperations([
        ...contractDescriptionOperations(description),
        ...[...chosen.entries()].flatMap(([value, choice]) =>
          contractDescriptionOperations(choice, {
            selector: `--${optionFlagName(projection.operationBy!.option)} ${String(value)}`,
          }),
        ),
      ]),
      source: {
        kind: "contract",
        description,
        ...(chosen.size === 0 ? {} : { choices: [...chosen.values()] }),
      },
    },
  );
};

export const jsonInputKeys = (
  description: ContractCliDescription,
): ReadonlySet<string> =>
  new Set(
    description.parameters
      .filter(({ jsonInput }) => jsonInput)
      .map(({ key }) => key),
  );

export const readJsonInputs = async (
  description: ContractCliDescription,
  values: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  keys: ReadonlySet<string> = jsonInputKeys(description),
): Promise<
  | {
      readonly ok: true;
      readonly value: Readonly<Record<string, unknown>>;
      readonly checked: Readonly<Record<string, unknown>>;
    }
  | { readonly ok: false; readonly error: CliOutcome }
> => {
  const decoded: Record<string, unknown> = { ...values };
  const checked: Record<string, unknown> = {};
  for (const {
    field,
    key,
    runtimeJson,
    checkJsonInput,
  } of description.parameters) {
    const text = values[key];
    if (!keys.has(key) || typeof text !== "string") continue;
    const parsed = await parseCliJsonInput(
      text,
      description.contract.name,
      signal,
    );
    if (!parsed.ok)
      return {
        ok: false,
        error:
          parsed.kind !== "invalid-inline"
            ? cliOutcomeFromResult(parsed)
            : cliFailureOutcome(
                new AnalysisInputError(description.contract.name, undefined, [
                  {
                    path: [key],
                    reason: "invalid_format",
                    expected: "JSON",
                    ...(runtimeJson === undefined
                      ? {}
                      : { message: runtimeJson }),
                  },
                ]),
              ),
      };
    decoded[key] = parsed.value;
    if (checkJsonInput === undefined) continue;
    const admitted = checkJsonInput(parsed.value);
    if (!admitted.ok)
      return {
        ok: false,
        error: cliAnalysisFailure(
          projectCliInputFields(
            projectAnalysisError(admitted.error),
            description.inputBinding,
          ),
        ),
      };
    checked[field] = admitted.value;
  }
  return { ok: true, value: decoded, checked };
};

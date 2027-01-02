import { z } from "zod";
import type { Logger } from "pino";

import {
  type CliOutcome,
  cliOutcomeFromResult,
  logCliOutcome,
} from "../cliLogging.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { err } from "../domain/result.js";
import { budgetUndeliveredFailure } from "./analysisEvidenceDelivery.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { describeContractCommand } from "./contractCliDescription.js";
import { withoutDefault } from "./contractCliSchemaProjection.js";
import type {
  CliContractProjection,
  CliOptionShape,
  CliOptionValues,
  ContractCliDescription,
  ContractField,
  ProjectedContract,
} from "./contractCliDescriptionTypes.js";
import {
  contractDescriptionOperations,
  distinctOperations,
  registerCliCommand,
} from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { optionFlagName } from "./optionFields.js";
import {
  admitContractInputs,
  commandOptions,
  commandPositionals,
  contractFailureDelivery,
  contractInputPaths,
  jsonInputKeys,
  projectCliResult,
  readJsonInputs,
  type ContractCommandContext,
} from "./contractCommand.js";

export interface CliCommandRoute {
  readonly description: ContractCliDescription;
  readonly takes: ((values: RouteValues) => Promise<boolean>) | undefined;
  readonly requirement: string;
  readonly run: (
    input: unknown,
    context: ContractCommandContext,
  ) => Promise<CliOutcome>;
}

export type RouteValues = Readonly<Record<string, unknown>>;

export const commandRoute = <
  Contract extends ProjectedContract,
  CliOptions extends CliOptionShape = Record<never, z.ZodType>,
>(
  contract: Contract,
  projection: CliContractProjection<ContractField<Contract>, CliOptions>,
  run: (
    input: z.input<Contract["inputSchema"]>,
    context: ContractCommandContext<
      CliOptionValues<CliOptions>,
      z.output<Contract["inputSchema"]>
    >,
  ) => Promise<CliOutcome>,
  route: {
    readonly takes?: (values: RouteValues) => Promise<boolean>;
    readonly requirement: string;
  },
): CliCommandRoute => {
  if (projection.operationBy !== undefined)
    throw new Error(`${contract.name} routes by target and by an option`);
  return {
    description: describeContractCommand(contract, projection),
    takes: route.takes,
    requirement: route.requirement,
    run: run as CliCommandRoute["run"],
  };
};

export const contractInputBranch = <
  Name extends string,
  Branches extends readonly z.ZodObject[],
  Field extends string,
  OutputSchema extends z.ZodType | undefined = undefined,
>(
  contract: {
    readonly name: Name;
    readonly cli?: true;
    readonly inputSchema: z.ZodUnion<Branches>;
    readonly outputSchema?: OutputSchema;
  },
  field: Field,
): {
  readonly name: Name;
  readonly cli?: true;
  readonly inputSchema: Extract<
    Branches[number],
    { readonly shape: { readonly [Key in Field]: z.ZodType } }
  >;
  readonly outputSchema?: OutputSchema;
} => {
  const branches = contract.inputSchema.options.filter((branch) =>
    Object.hasOwn(branch.shape, field),
  );
  if (branches.length !== 1)
    throw new Error(`${contract.name} has no single input shape with ${field}`);
  return {
    name: contract.name,
    ...(contract.cli === undefined ? {} : { cli: contract.cli }),
    inputSchema: branches[0] as Extract<
      Branches[number],
      { readonly shape: { readonly [Key in Field]: z.ZodType } }
    >,
    ...(contract.outputSchema === undefined
      ? {}
      : { outputSchema: contract.outputSchema }),
  };
};

const commandShape = (description: ContractCliDescription) => ({
  args: commandPositionals(description).map(
    ({ key, schema }) => [key, schema] as const,
  ),
  options: Object.fromEntries(
    Object.entries(
      (commandOptions(description) as z.ZodObject).shape as Readonly<
        Record<string, z.ZodType>
      >,
    ).map(([key, schema]) => [key, withoutDefault(schema)]),
  ),
});

const schemaSignatures = new WeakMap<z.ZodType, string>();

const schemaSignature = (schema: z.ZodType): string => {
  const cached = schemaSignatures.get(schema);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(
    z.toJSONSchema(schema, { unrepresentable: "any" }),
  );
  schemaSignatures.set(schema, serialized);
  return serialized;
};

const simpleSchemasIdentical = (left: z.ZodType, right: z.ZodType): boolean => {
  if (left === right) return true;
  if (
    z.globalRegistry.get(left) !== undefined ||
    z.globalRegistry.get(right) !== undefined
  )
    return false;
  const leftDef = left._zod.def as unknown as Readonly<Record<string, unknown>>;
  const rightDef = right._zod.def as unknown as Readonly<
    Record<string, unknown>
  >;
  if (leftDef.type !== rightDef.type) return false;
  switch (leftDef.type) {
    case "boolean":
    case "string":
      return (
        (leftDef.checks as readonly unknown[] | undefined)?.length ===
          undefined &&
        (rightDef.checks as readonly unknown[] | undefined)?.length ===
          undefined
      );
    case "number":
      return (
        leftDef.format === undefined &&
        rightDef.format === undefined &&
        (leftDef.checks as readonly unknown[] | undefined)?.length ===
          undefined &&
        (rightDef.checks as readonly unknown[] | undefined)?.length ===
          undefined
      );
    case "literal": {
      const leftValues = leftDef.values as readonly unknown[];
      const rightValues = rightDef.values as readonly unknown[];
      return (
        leftValues.length === rightValues.length &&
        leftValues.every((value, index) => Object.is(value, rightValues[index]))
      );
    }
    case "enum": {
      const leftEntries = Object.entries(
        leftDef.entries as Record<string, string | number>,
      );
      const rightEntries = rightDef.entries as Record<string, string | number>;
      return (
        leftEntries.length === Object.keys(rightEntries).length &&
        leftEntries.every(
          ([key, value]) =>
            Object.hasOwn(rightEntries, key) &&
            Object.is(rightEntries[key], value),
        )
      );
    }
    case "optional":
    case "nullable":
    case "readonly":
      return simpleSchemasIdentical(
        leftDef.innerType as z.ZodType,
        rightDef.innerType as z.ZodType,
      );
    default:
      return false;
  }
};

const schemasAgree = (left: z.ZodType, right: z.ZodType): boolean =>
  simpleSchemasIdentical(left, right) ||
  schemaSignature(left) === schemaSignature(right);

const withCliOnlyDefaults = (
  description: ContractCliDescription,
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({
  ...values,
  ...Object.fromEntries(
    description.cliOnlyOptions.flatMap(({ key, schema }) =>
      values[key] === undefined ? [[key, schema.parse(undefined)]] : [],
    ),
  ),
});

const sharedJsonInputs = (
  command: string,
  routes: readonly CliCommandRoute[],
): ReadonlySet<string> => {
  const keys = routes.map(({ description }) => jsonInputKeys(description));
  const shared = new Set(
    [...keys[0]!].filter((key) => keys.every((own) => own.has(key))),
  );
  for (const key of shared) {
    const parameters = routes.map(({ description }) =>
      description.parameters.find((parameter) => parameter.key === key)!,
    );
    if (new Set(parameters.map(({ runtimeJson }) => runtimeJson)).size !== 1)
      throw new Error(`${command} routes refuse --${key} differently`);
    if (
      new Set(parameters.map(({ checkJsonInput }) => checkJsonInput)).size !== 1
    )
      throw new Error(`${command} routes check --${key} differently`);
  }
  return shared;
};

const ownJsonInputs = (
  description: ContractCliDescription,
  decoded: ReadonlySet<string>,
): ReadonlySet<string> =>
  new Set([...jsonInputKeys(description)].filter((key) => !decoded.has(key)));

export const registerRoutedCommand = (
  cli: CliInstance,
  logger: Logger,
  command: { readonly description: string },
  routes: readonly [...CliCommandRoute[], CliCommandRoute],
): void => {
  const fallback = routes.at(-1)!;
  const name = fallback.description.command;
  const shapes = routes.map(({ description }) => {
    if (
      description.command !== name ||
      description.optionConstraints !== undefined ||
      description.checkOptions !== undefined ||
      description.evidenceTargets !== undefined ||
      description.parameters.some(
        ({ selectorOption }) => selectorOption !== undefined,
      )
    )
      throw new Error(
        `${description.contract.name} cannot be routed by ${name}`,
      );
    return commandShape(description);
  });
  const args = shapes[0]!.args;
  const options = new Map<string, z.ZodType>();
  const owners = new Map<string, CliCommandRoute>();
  for (const [index, shape] of shapes.entries()) {
    if (
      index > 0 &&
      (shape.args.length !== args.length ||
        shape.args.some(
          ([key, schema], position) =>
            key !== args[position]![0] ||
            !schemasAgree(schema, args[position]![1]),
        ))
    )
      throw new Error(`${name} routes take different arguments`);
    for (const [key, schema] of Object.entries(shape.options)) {
      const shared = options.get(key);
      if (shared !== undefined && !schemasAgree(shared, schema))
        throw new Error(`${name} routes disagree on --${key}`);
      options.set(key, schema);
      owners.set(key, routes[index]!);
    }
  }
  const owns = (route: CliCommandRoute, key: string): boolean =>
    args.some(([argument]) => argument === key) ||
    Object.hasOwn(shapes[routes.indexOf(route)]!.options, key);
  const sharedJson = sharedJsonInputs(name, routes);
  registerCliCommand(
    cli,
    name,
    {
      description: command.description,
      args: z.object(Object.fromEntries(args)),
      options: z.object(Object.fromEntries(options)),
      run: ({
        args: given,
        options: chosen,
      }: {
        readonly args: Readonly<Record<string, unknown>>;
        readonly options: Readonly<Record<string, unknown>>;
      }) => {
        const values: Record<string, unknown> = { ...chosen, ...given };
        const supplied = Object.keys(values).filter(
          (key) => values[key] !== undefined,
        );
        return withCommandCancellation((signal) =>
          logCliOutcome(logger, name, async () => {
            const shared = await readJsonInputs(
              fallback.description,
              values,
              signal,
              sharedJson,
            );
            if (!shared.ok)
              return budgetUndeliveredFailure(shared.error, {
                operation: fallback.description.contract.name,
                signal,
                values,
                inputPaths: () =>
                  routes.flatMap(({ description }) =>
                    contractInputPaths(
                      description,
                      values,
                      description.callerInputs(values),
                    ),
                  ),
              });
            let route = fallback;
            for (const candidate of routes)
              if (
                candidate.takes !== undefined &&
                supplied.every((key) => owns(candidate, key)) &&
                (await candidate.takes(shared.value))
              ) {
                route = candidate;
                break;
              }
            const { description } = route;
            const { callerInputs, budgetFailure } = contractFailureDelivery(
              description,
              values,
              signal,
            );
            const refused = supplied.filter((key) => !owns(route, key));
            if (refused.length > 0)
              return budgetFailure(
                cliOutcomeFromResult(
                  err(
                    new AnalysisInputError(
                      description.contract.name,
                      undefined,
                      refused.map((key) => ({
                        path: [key],
                        reason: "invalid_value" as const,
                        message: `--${optionFlagName(key)} requires ${owners.get(key)!.requirement}; the given input selects ${route.requirement}, which does not take it.`,
                      })),
                    ),
                  ),
                ),
              );
            const admitted = await admitContractInputs(
              description,
              values,
              signal,
              {
                decoded: shared.value,
                remainingJson: ownJsonInputs(description, sharedJson),
              },
            );
            if (!admitted.ok) return budgetFailure(admitted.error);
            return projectCliResult(
              await budgetFailure(
                await route.run(admitted.value.input, {
                  signal,
                  operation: description.contract.name,
                  callerInputs,
                  sessionTarget:
                    description.sessionTarget === undefined
                      ? undefined
                      : (values[description.sessionTarget.key] as string),
                  evidenceTargets: undefined,
                  opening: admitted.value.opening,
                  delivery: admitted.value.delivery,
                  parsed: admitted.value.parsed,
                  parseWholeInput: admitted.value.parseWholeInput,
                  checked: { ...shared.checked, ...admitted.value.checked },
                  cliOptions: description.cliOptionValues(
                    withCliOnlyDefaults(description, values),
                  ),
                }),
              ),
              {
                ...description.inputBinding,
                operations: contractDescriptionOperations(description),
              },
              description.contract.outputSchema,
            );
          }),
        );
      },
    } as never,
    {
      operations: distinctOperations(
        routes.flatMap(({ description }) =>
          contractDescriptionOperations(description),
        ),
      ),
      source: {
        kind: "routed",
        descriptions: routes.map(({ description }) => description),
      },
    },
  );
};

import type { CliRecordOutput } from "./cliResultOutput.js";
import type { OutputSchemaContract } from "../contracts/toolSchemaMetadata.js";
import type { CliOutcome } from "../cliLogging.js";
import type { z } from "zod";

import { cliCommandFor } from "../contracts/cliCommandNames.js";
import type { ContractCliDocumentDescription } from "./contractCliDocumentDescription.js";
import type { ContractCliDescription } from "./contractCliDescriptionTypes.js";
import type { CliOutputFormat } from "./cliOutput.js";
import type { CliInstance } from "./types.js";
import { optionFlagName } from "./optionFields.js";

export interface CliCommandOperation {
  readonly name: string;
  readonly flags: Readonly<Record<string, string>>;
  readonly selector?: string | undefined;
}

type Inputs<Schema extends z.ZodObject | undefined> = Schema extends z.ZodObject
  ? z.output<Schema>
  : Record<never, never>;

export interface CliCommandRunContext<
  Args extends z.ZodObject | undefined,
  Options extends z.ZodObject | undefined,
> {
  readonly args: Inputs<Args>;
  readonly options: Inputs<Options>;
  readonly structuredOutput: boolean;
  readonly stdoutIsTerminal: boolean;
  readonly presentInTerminal?: (text: string) => void;
  readonly preview?: (value: unknown) => Promise<boolean>;
  readonly records?: CliRecordOutput;
}

export interface CliCommandDefinition<
  Args extends z.ZodObject | undefined = undefined,
  Options extends z.ZodObject | undefined = undefined,
> {
  readonly description?: string | undefined;
  readonly args?: Args;
  readonly options?: Options;
  readonly alias?: Readonly<Record<string, string>> | undefined;
  readonly outputPolicy?: "all" | "agent-only" | "jsonl-stream" | undefined;
  readonly reportFormats?:
    | readonly CliOutputFormat[]
    | ((options: Inputs<Options>) => readonly CliOutputFormat[] | undefined);
  readonly run: (
    context: CliCommandRunContext<Args, Options>,
  ) => CliOutcome | Promise<CliOutcome>;
}

export type CliCommandSource =
  | {
      readonly kind: "contract";
      readonly description: ContractCliDescription;
      readonly choices?: readonly ContractCliDescription[] | undefined;
    }
  | {
      readonly kind: "routed";
      readonly descriptions: readonly ContractCliDescription[];
    }
  | {
      readonly kind: "document";
      readonly result: "contract" | "local";
      readonly description: ContractCliDocumentDescription;
    }
  | {
      readonly kind: "host";
      readonly outputContracts?: readonly OutputSchemaContract[] | undefined;
    };

export interface CliCommandEntry {
  readonly name: string;
  readonly definition: CliCommandDefinition<
    z.ZodObject | undefined,
    z.ZodObject | undefined
  >;
  readonly operations: readonly CliCommandOperation[];
  readonly source: CliCommandSource;
}

export const reportFormatsFor = (
  { reportFormats }: CliCommandEntry["definition"],
  options?: Record<string, unknown>,
) => {
  if (typeof reportFormats !== "function") return reportFormats;
  return options === undefined ? undefined : reportFormats(options);
};

interface CliRegistry {
  readonly entries: CliCommandEntry[];
  readonly byName: Map<string, CliCommandEntry>;
}

const registries = new WeakMap<CliInstance, CliRegistry>();

export const registerCliCommand = <
  const Args extends z.ZodObject | undefined = undefined,
  const Options extends z.ZodObject | undefined = undefined,
>(
  cli: CliInstance,
  name: string,
  definition: CliCommandDefinition<Args, Options>,
  registration: {
    readonly operations?: readonly CliCommandOperation[];
    readonly source?: CliCommandSource;
  } = {},
): void => {
  let registry = registries.get(cli);
  if (registry === undefined) {
    registry = { entries: [], byName: new Map() };
    registries.set(cli, registry);
  }
  if (registry.byName.has(name))
    throw new Error(`CLI command ${name} is registered twice`);
  const entry: CliCommandEntry = {
    name,
    definition: definition as CliCommandEntry["definition"],
    operations: registration.operations ?? [],
    source: registration.source ?? { kind: "host" },
  };
  registry.entries.push(entry);
  operationCommandIndexes.delete(registry.entries);
  registry.byName.set(name, entry);
};

export const cliCommands = (cli: CliInstance): readonly CliCommandEntry[] =>
  registries.get(cli)?.entries ?? [];

export const cliCommand = (
  cli: CliInstance,
  name: string,
): CliCommandEntry | undefined => registries.get(cli)?.byName.get(name);

export const contractDescriptionOperations = (
  description: Pick<ContractCliDescription, "sessionTarget"> & {
    readonly inputBinding?: ContractCliDescription["inputBinding"];
    readonly contract: { readonly name: string };
    readonly evidenceTargets?: ContractCliDescription["evidenceTargets"];
  },
  options: { readonly selector?: string | undefined } = {},
): readonly CliCommandOperation[] => {
  const { sessionTarget, evidenceTargets } = description;
  return [
    {
      name: description.contract.name,
      flags: description.inputBinding?.flags ?? {},
      ...(options.selector === undefined ? {} : { selector: options.selector }),
    },
    ...(sessionTarget?.opening === undefined
      ? []
      : [
          {
            name: sessionTarget.opening,
            flags: Object.fromEntries(
              sessionTarget.options.map(({ field, key }) => [
                field,
                `--${optionFlagName(key)}`,
              ]),
            ),
          },
        ]),
    ...(evidenceTargets === undefined
      ? []
      : [{ name: evidenceTargets.source, flags: evidenceTargets.sourceFlags }]),
  ];
};

export const distinctOperations = (
  operations: readonly CliCommandOperation[],
): readonly CliCommandOperation[] => {
  const seen = new Set<string>();
  return operations.filter(({ name }) => !seen.has(name) && seen.add(name));
};

export const commandOwnOperations = (
  entry: CliCommandEntry,
): readonly CliCommandOperation[] => {
  const { source, operations } = entry;
  if (source.kind === "host") return operations;
  if (source.kind === "routed") {
    const own = new Set<string>(
      source.descriptions.map((description) => description.contract.name),
    );
    return operations.filter(({ name }) => own.has(name));
  }
  const opening = source.description.sessionTarget?.opening;
  const targetSource =
    source.kind === "contract"
      ? source.description.evidenceTargets?.source
      : undefined;
  return operations.filter(
    ({ name }) => name !== opening && name !== targetSource,
  );
};

interface RegisteredCommand {
  readonly entry: CliCommandEntry;
  readonly operation: CliCommandOperation;
}

interface OperationCommandIndex {
  readonly canonical: ReadonlyMap<string, RegisteredCommand>;
  readonly contractPrimary: ReadonlyMap<string, RegisteredCommand>;
  readonly contractSecondary: ReadonlyMap<string, RegisteredCommand>;
  readonly otherMatch: ReadonlyMap<string, RegisteredCommand>;
}

const operationCommandIndexes = new WeakMap<
  readonly CliCommandEntry[],
  OperationCommandIndex
>();

const getOperationCommandIndex = (
  entries: readonly CliCommandEntry[],
): OperationCommandIndex => {
  let cached = operationCommandIndexes.get(entries);
  if (cached !== undefined) return cached;
  const canonical = new Map<string, RegisteredCommand>();
  const contractPrimary = new Map<string, RegisteredCommand>();
  const contractSecondary = new Map<string, RegisteredCommand>();
  const otherMatch = new Map<string, RegisteredCommand>();
  for (const entry of entries) {
    const own = commandOwnOperations(entry);
    const primaryName = own[0]?.name;
    for (const operation of own) {
      const { name: opName } = operation;
      const command = { entry, operation };
      if (entry.name === cliCommandFor(opName) && !canonical.has(opName))
        canonical.set(opName, command);
      const tier =
        entry.source.kind !== "contract"
          ? otherMatch
          : primaryName === opName
            ? contractPrimary
            : contractSecondary;
      if (!tier.has(opName)) tier.set(opName, command);
    }
  }
  cached = { canonical, contractPrimary, contractSecondary, otherMatch };
  operationCommandIndexes.set(entries, cached);
  return cached;
};

export const cliRegistrationForOperation = (
  operation: string,
  entries: readonly CliCommandEntry[],
  recordedCommands?: Readonly<Record<string, string>>,
): RegisteredCommand | string | undefined => {
  const index = getOperationCommandIndex(entries);
  const direct = index.canonical.get(operation);
  if (direct !== undefined) return direct;
  const canonical = cliCommandFor(operation);
  if (
    recordedCommands !== undefined &&
    Object.hasOwn(recordedCommands, canonical)
  )
    return canonical;
  return (
    index.contractPrimary.get(operation) ??
    index.contractSecondary.get(operation) ??
    index.otherMatch.get(operation)
  );
};

export const cliCommandForOperation = (
  operation: string,
  entries: readonly CliCommandEntry[],
  cliName: string,
  recordedCommands?: Readonly<Record<string, string>>,
): string | undefined => {
  const registration = cliRegistrationForOperation(
    operation,
    entries,
    recordedCommands,
  );
  if (registration === undefined) return undefined;
  if (typeof registration === "string") return `${cliName} ${registration}`;
  const {
    entry,
    operation: { selector },
  } = registration;
  return `${cliName} ${entry.name}${selector === undefined ? "" : ` ${selector}`}`;
};

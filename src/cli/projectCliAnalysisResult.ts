import type { DirectAnalysisResult } from "../application/DirectAnalysisCleanup.js";
import { directAnalysisOutcome } from "./directAnalysisFailure.js";
import type { z } from "zod";

import { recordedControlSchemas } from "../domain/analysisSettingDefinitions.js";
import type { AnalysisErrorProjection } from "../domain/analysisErrorProjection.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  MCP_TARGET_FAILURE_SPELLING,
  renderTargetFailureRecovery,
  TARGET_FAILURE_KINDS,
  type TargetFailureKind,
  type TargetFailureRecoveryFacts,
  type TargetFailureSpelling,
} from "../domain/targetFailure.js";
import {
  MCP_INPUT_SCHEMA_SPELLING,
  renderInputSchemaRemediation,
  type InputSchemaRemediationSpelling,
} from "../domain/analysisErrorPresentation.js";
import { analysisEvidenceDeliveryOptions } from "./analysisEvidenceDeliveryOptions.js";
import { optionFlagName } from "./optionFields.js";
import type { AnalysisRefusalSpelling } from "../domain/analysisRefusalSpelling.js";
import { isRecord } from "../kernel/isRecord.js";
import {
  cliCommandForOperation,
  cliRegistrationForOperation,
  type CliCommandEntry,
  type CliCommandOperation,
} from "./commandRegistry.js";

interface CliInputFieldBinding {
  readonly operation: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly flags: Readonly<Record<string, string>>;
  readonly operations?: readonly CliCommandOperation[] | undefined;
}

export interface CliCommandOutputProjectionContext {
  readonly operations: readonly CliCommandOperation[];
  readonly commands: readonly CliCommandEntry[];
  readonly cliName?: string | undefined;
  readonly recordedCommands?: Readonly<Record<string, string>> | undefined;
}

const projectedCommand = (
  context: CliCommandOutputProjectionContext,
  operation: string,
): string | undefined =>
  cliCommandForOperation(
    operation,
    context.commands,
    context.cliName ?? "rea",
    context.recordedCommands,
  );

export const projectCliAnalysisResult = <Value>(
  result: DirectAnalysisResult<Value>,
): Value | JsonValue => directAnalysisOutcome(result).value;

const orderedOperations = (
  operations: readonly CliCommandOperation[],
  errorOperation: JsonValue | undefined,
): readonly CliCommandOperation[] => {
  if (typeof errorOperation !== "string" || operations.length <= 1)
    return operations;
  const matching = operations.filter(({ name }) => name === errorOperation);
  if (matching.length === 0) return operations;
  return [
    ...matching,
    ...operations.filter(({ name }) => name !== errorOperation),
  ];
};

type CliErrorPatch = Partial<
  Pick<AnalysisErrorProjection, "details" | "remediation">
>;

const projectedErrorDetails = (
  details: Readonly<Record<string, JsonValue>>,
  fields: Record<string, JsonValue | undefined>,
  remediation: AnalysisErrorProjection["remediation"] | undefined,
): CliErrorPatch | undefined => {
  let patch: Record<string, JsonValue> | undefined;
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) (patch ??= {})[name] = value;
  if (patch === undefined && remediation === undefined) return undefined;
  return {
    ...(remediation === undefined ? {} : { remediation }),
    details: { ...details, ...patch },
  };
};

export const projectCliInputFields = (
  error: AnalysisErrorProjection,
  binding: CliInputFieldBinding,
): AnalysisErrorProjection => {
  if (error.details === undefined) return error;
  const operations =
    binding.operations === undefined
      ? [{ name: binding.operation, flags: binding.flags }]
      : orderedOperations(binding.operations, error.details.operation);
  const issues = renamedIssues(error, error.details, binding);
  const remediation = cliConflictRemediation(error, error.details, binding);
  const inputs = renamedTargetInputs(error.details, binding);
  const limit = flaggedLimit(error.details.limit, operations);
  const relatedFlags =
    binding.operations === undefined &&
    error.details.operation !== binding.operation
      ? undefined
      : relatedCliFlagsFromOperations(error.details, operations);
  const patch = projectedErrorDetails(
    error.details,
    { issues, inputs, limit, related_cli_flags: relatedFlags },
    remediation,
  );
  return patch === undefined ? error : { ...error, ...patch };
};

export const projectCliCommandOutput = (
  error: AnalysisErrorProjection,
  context: CliCommandOutputProjectionContext,
): AnalysisErrorProjection => {
  if (error.details === undefined) return error;
  const patch = commandErrorPatch(error, error.details, context);
  return patch === undefined ? error : { ...error, ...patch };
};

const commandErrorPatch = (
  error: Readonly<Record<string, JsonValue>>,
  details: Readonly<Record<string, JsonValue>>,
  context: CliCommandOutputProjectionContext,
): CliErrorPatch | undefined => {
  const operations = orderedOperations(context.operations, details.operation);
  const limit =
    isRecord(details.limit) && Object.hasOwn(details.limit, "cli_flag")
      ? undefined
      : flaggedLimit(details.limit, operations);
  const relatedFlags = Object.hasOwn(details, "related_cli_flags")
    ? undefined
    : relatedCliFlagsFromOperations(details, operations);
  const relatedCommands = Object.hasOwn(details, "related_cli_commands")
    ? undefined
    : relatedCliCommands(details, context);
  const secondaryFailures = projectedSecondaryFailures(
    details.secondary_failures,
    context,
  );
  const remediation =
    cliTargetFailureRemediation(error, details, context) ??
    cliInputSchemaRemediation(error, details, context);
  return projectedErrorDetails(
    details,
    {
      limit,
      related_cli_flags: relatedFlags,
      related_cli_commands: relatedCommands,
      secondary_failures: secondaryFailures,
    },
    remediation,
  );
};

const stringList = (value: JsonValue | undefined): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const isTargetFailureKind = (
  value: JsonValue | undefined,
): value is TargetFailureKind =>
  typeof value === "string" &&
  (TARGET_FAILURE_KINDS as readonly string[]).includes(value);

const targetInputFields = (details: Record<string, JsonValue>): string[] =>
  Array.isArray(details.inputs)
    ? details.inputs.flatMap((input) =>
        isRecord(input) && typeof input.field === "string" ? [input.field] : [],
      )
    : [];

const cliConflictRemediation = (
  error: AnalysisErrorProjection,
  details: Record<string, JsonValue>,
  binding: CliInputFieldBinding,
): AnalysisErrorProjection["remediation"] | undefined => {
  const { remediation } = error;
  if (
    details.operation !== binding.operation ||
    details.failure_kind !== "conflict" ||
    typeof details.format !== "string"
  )
    return undefined;
  const inputFields = targetInputFields(details);
  if (inputFields.length === 0) return undefined;
  const mcpFacts: TargetFailureRecoveryFacts = {
    operation: binding.operation,
    kind: "conflict",
    format: details.format,
    inputFields,
  };
  const mcp = renderTargetFailureRecovery(
    mcpFacts,
    MCP_TARGET_FAILURE_SPELLING,
  );
  if (!remediation.action.startsWith(mcp)) return undefined;
  const cliInputFields = inputFields.map((field) => {
    const flag = cliFlagFor(field, binding);
    if (flag !== undefined) return flag;
    return Object.hasOwn(binding.fields, field)
      ? (binding.fields[field] ?? field)
      : field;
  });
  const cli = renderTargetFailureRecovery(
    { ...mcpFacts, inputFields: cliInputFields },
    MCP_TARGET_FAILURE_SPELLING,
  );
  return cli === mcp
    ? undefined
    : {
        ...remediation,
        action: `${cli}${remediation.action.slice(mcp.length)}`,
      };
};

const cliTargetFailureRemediation = (
  error: Record<string, JsonValue>,
  details: Record<string, JsonValue>,
  context: CliCommandOutputProjectionContext,
): AnalysisErrorProjection["remediation"] | undefined => {
  const { remediation, retry_class: retryClass } = error;
  if (
    !isRecord(remediation) ||
    typeof remediation.action !== "string" ||
    !isTargetFailureKind(details.failure_kind) ||
    typeof details.format !== "string" ||
    typeof details.operation !== "string" ||
    (details.failure_kind === "io" &&
      (error.code === "cleanup_incomplete" || typeof retryClass !== "string"))
  )
    return undefined;
  const inputFields = targetInputFields(details);
  const facts: TargetFailureRecoveryFacts = {
    operation: details.operation,
    kind: details.failure_kind,
    format: details.format,
    inputFields,
    transient: retryClass === "same_call",
    alternatives: {
      operations: stringList(details.related_operations),
      providers: stringList(details.related_providers),
    },
  };
  const mcp = renderTargetFailureRecovery(facts, MCP_TARGET_FAILURE_SPELLING);
  if (!remediation.action.startsWith(mcp)) return undefined;
  const spelling: TargetFailureSpelling = {
    operation: (operation) => projectedCommand(context, operation) ?? operation,
    provider: (providerId) => `--provider ${providerId}`,
  };
  const operations = orderedOperations(context.operations, details.operation);
  const cliInputFields = inputFields.map(
    (field) => cliFlagForOperations(field, operations) ?? field,
  );
  const cliOperations = facts.alternatives?.operations?.filter(
    (operation) => projectedCommand(context, operation) !== undefined,
  );
  const cliProviders = facts.alternatives?.providers;
  const cliFacts: TargetFailureRecoveryFacts = {
    ...facts,
    inputFields: cliInputFields,
    alternatives: {
      ...(cliOperations === undefined ? {} : { operations: cliOperations }),
      ...(cliProviders === undefined ? {} : { providers: cliProviders }),
    },
  };
  const cli = renderTargetFailureRecovery(cliFacts, spelling);
  return cli === mcp
    ? undefined
    : {
        ...remediation,
        action: `${cli}${remediation.action.slice(mcp.length)}`,
      };
};

const cliInputSchemaRemediation = (
  error: Record<string, JsonValue>,
  details: Record<string, JsonValue>,
  context: CliCommandOutputProjectionContext,
): AnalysisErrorProjection["remediation"] | undefined => {
  const { remediation } = error;
  if (
    typeof details.operation !== "string" ||
    !isRecord(remediation) ||
    typeof remediation.action !== "string"
  )
    return undefined;
  const operation = details.operation;
  const mcp = renderInputSchemaRemediation(
    operation,
    MCP_INPUT_SCHEMA_SPELLING,
  );
  const index = remediation.action.indexOf(mcp);
  if (index < 0) return undefined;
  const command = projectedCommand(context, operation);
  if (command === undefined) return undefined;
  const spelling: InputSchemaRemediationSpelling = {
    subject: () => command,
    includeCatalogRefresh: false,
  };
  const cli = renderInputSchemaRemediation(operation, spelling);
  return cli === mcp
    ? undefined
    : {
        ...remediation,
        action: `${remediation.action.slice(0, index)}${cli}${remediation.action.slice(index + mcp.length)}`,
      };
};

const projectedSecondaryFailures = (
  secondary: JsonValue | undefined,
  context: CliCommandOutputProjectionContext,
): JsonValue[] | undefined => {
  if (!Array.isArray(secondary) || secondary.length === 0) return undefined;
  let changed = false;
  const mapped = secondary.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.code !== "string" ||
      !isRecord(item.details)
    )
      return item;
    const patch = commandErrorPatch(item, item.details, context);
    if (patch === undefined) return item;
    changed = true;
    return { ...item, ...patch };
  });
  return changed ? mapped : undefined;
};

const relatedCliFlagsFromOperations = (
  details: Record<string, JsonValue>,
  operations: readonly CliCommandOperation[],
): Record<string, JsonValue> | undefined => {
  if (!Array.isArray(details.related_parameters) || operations.length === 0)
    return undefined;
  const flags: Record<string, JsonValue> = {};
  for (const parameter of details.related_parameters) {
    if (typeof parameter !== "string") continue;
    const flag = cliFlagForOperations(parameter, operations);
    if (flag !== undefined) flags[parameter] = flag;
  }
  return Object.keys(flags).length === 0 ? undefined : flags;
};

const relatedCliCommands = (
  details: Record<string, JsonValue>,
  context: CliCommandOutputProjectionContext,
): Record<string, JsonValue> | undefined => {
  if (!Array.isArray(details.related_operations)) return undefined;
  const commands: Record<string, JsonValue> = {};
  for (const operation of details.related_operations) {
    if (typeof operation !== "string") continue;
    const command = projectedCommand(context, operation);
    if (command !== undefined) commands[operation] = command;
  }
  return Object.keys(commands).length === 0 ? undefined : commands;
};

const renamedIssues = (
  error: Record<string, JsonValue>,
  details: Record<string, JsonValue>,
  binding: CliInputFieldBinding,
): JsonValue[] | undefined => {
  if (
    details.operation !== binding.operation ||
    !Array.isArray(details.issues) ||
    (error.code !== "invalid_request" &&
      !(
        error.code === "cleanup_incomplete" &&
        details.execution_failure === "invalid_request"
      ))
  )
    return undefined;
  let changed = false;
  const issues = details.issues.map((issue) => {
    if (!isRecord(issue) || !Array.isArray(issue.path)) return issue;
    const field = issue.path[0];
    if (typeof field !== "string" || !Object.hasOwn(binding.fields, field))
      return issue;
    const alias = binding.fields[field];
    if (alias === undefined || alias === field) return issue;
    changed = true;
    return { ...issue, path: [alias, ...issue.path.slice(1)] };
  });
  return changed ? issues : undefined;
};

const renamedTargetInputs = (
  details: Record<string, JsonValue>,
  binding: CliInputFieldBinding,
): JsonValue[] | undefined => {
  if (details.operation !== binding.operation || !Array.isArray(details.inputs))
    return undefined;
  let changed = false;
  const inputs = details.inputs.map((input) => {
    if (!isRecord(input) || typeof input.field !== "string") return input;
    const alias = Object.hasOwn(binding.fields, input.field)
      ? binding.fields[input.field]
      : undefined;
    if (alias === undefined || alias === input.field) return input;
    changed = true;
    return { ...input, field: alias };
  });
  return changed ? inputs : undefined;
};

const limitParameter = (limit: JsonValue | undefined): string | undefined =>
  isRecord(limit) &&
  typeof limit.parameter === "string" &&
  (limit.control_kind === "parameter" || typeof limit.setting === "string")
    ? limit.parameter
    : undefined;

const cliFlagFor = (
  parameter: string,
  { flags }: Pick<CliInputFieldBinding, "flags">,
): string | undefined => {
  const segments = parameter.split(".");
  for (let length = segments.length; length > 0; length -= 1) {
    const flag = flags[segments.slice(0, length).join(".")];
    if (flag !== undefined) return flag;
  }
  return undefined;
};

const cliFlagForOperations = (
  parameter: string,
  operations: readonly CliCommandOperation[],
): string | undefined => {
  for (const operation of operations) {
    const flag = cliFlagFor(parameter, operation);
    if (flag !== undefined) return flag;
  }
  return undefined;
};

const recoveryControl = (
  context: CliCommandOutputProjectionContext,
  parameter: string,
  operation: string,
): string => {
  const delivery = Object.hasOwn(analysisEvidenceDeliveryOptions, parameter);
  const selected = context.operations.some(({ name }) => name === operation);
  const registration =
    selected && !delivery
      ? undefined
      : cliRegistrationForOperation(
          operation,
          context.commands,
          context.recordedCommands,
        );
  const registered =
    typeof registration === "object" ? registration : undefined;
  const bindings =
    !selected && registered !== undefined
      ? [registered.operation]
      : orderedOperations(context.operations, operation);
  const flag = cliFlagForOperations(parameter, bindings);
  if (flag !== undefined)
    return bindings.some(({ flags }) => flags[parameter] === flag)
      ? flag
      : `${parameter} (in ${flag})`;
  if (
    delivery &&
    registered !== undefined &&
    Object.hasOwn(registered.entry.definition.options?.shape ?? {}, parameter)
  )
    return `--${optionFlagName(parameter)}`;
  return parameter;
};

export const cliRefusalSpelling = (
  context: CliCommandOutputProjectionContext,
  selectedCommand?: string,
): AnalysisRefusalSpelling => {
  const controls = orderedOperations(context.operations, undefined);
  return {
    operationLabel: (operation) => projectedCommand(context, operation),
    callerLifetime: "invocation",
    control: (parameter, operation) =>
      recoveryControl(context, parameter, operation),
    call: (operation) => {
      const selected = controls.find(({ name }) => name === operation);
      const command =
        selectedCommand !== undefined && selected !== undefined
          ? `${context.cliName ?? "rea"} ${selectedCommand}${selected.selector === undefined ? "" : ` ${selected.selector}`}`
          : projectedCommand(context, operation);
      return command === undefined
        ? `the next ${operation} call`
        : `the next ${command} run`;
    },
    providerSelection: (providerId) => {
      const provider = cliFlagForOperations("provider_id", controls);
      if (provider === undefined) return undefined;
      return `${provider} ${providerId}`;
    },
  };
};

const flaggedLimit = (
  limit: JsonValue | undefined,
  operations: readonly CliCommandOperation[],
): Record<string, JsonValue> | undefined => {
  const parameter = limitParameter(limit);
  const flag =
    parameter === undefined
      ? undefined
      : cliFlagForOperations(parameter, operations);
  return flag === undefined || !isRecord(limit)
    ? undefined
    : { ...limit, cli_flag: flag };
};

const WRAPPER_TYPES = new Set([
  "optional",
  "nonoptional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "catch",
]);

type SchemaDef = Record<string, unknown> & { readonly type: string };

const schemaDef = (node: z.ZodType): SchemaDef =>
  node._zod.def as unknown as SchemaDef;

const enteredChildren = (def: SchemaDef): readonly z.ZodType[] => {
  if (WRAPPER_TYPES.has(def.type)) return [def.innerType as z.ZodType];
  if (def.type === "pipe") return [def.out as z.ZodType];
  if (def.type === "union") return def.options as z.ZodType[];
  if (def.type === "array") return [def.element as z.ZodType];
  if (def.type === "object")
    return Object.values(def.shape as Record<string, z.ZodType>);
  return [];
};

const controlReach = new WeakMap<z.ZodType, boolean>();

const visitControlReach = (
  node: z.ZodType,
  visiting: Map<z.ZodType, number>,
): { readonly reaches: boolean; readonly lowest: number } => {
  const known = controlReach.get(node);
  if (known !== undefined) return { reaches: known, lowest: Infinity };
  const active = visiting.get(node);
  if (active !== undefined) return { reaches: false, lowest: active };
  if (recordedControlSchemas.has(node)) {
    controlReach.set(node, true);
    return { reaches: true, lowest: Infinity };
  }
  const depth = visiting.size;
  visiting.set(node, depth);
  let lowest = Infinity;
  let reaches = false;
  for (const child of enteredChildren(schemaDef(node))) {
    const visited = visitControlReach(child, visiting);
    lowest = Math.min(lowest, visited.lowest);
    if (visited.reaches) {
      reaches = true;
      break;
    }
  }
  visiting.delete(node);
  if (reaches || lowest >= depth) controlReach.set(node, reaches);
  return { reaches, lowest: reaches ? Infinity : lowest };
};

const reachesRecordedControl = (node: z.ZodType): boolean =>
  visitControlReach(node, new Map()).reaches;

const cannotSatisfy = (value: unknown, option: z.ZodType): boolean => {
  const def = schemaDef(option);
  if (def.type === "union")
    return (def.options as z.ZodType[]).every((nested) =>
      cannotSatisfy(value, nested),
    );
  if (def.type !== "object") return false;
  if (!isRecord(value)) return true;
  const shape = def.shape as Record<string, z.ZodType>;
  const strict =
    (def.catchall as z.ZodType | undefined)?._zod.def.type === "never";
  const literals = Object.entries(option._zod.propValues ?? {});
  return (
    Object.entries(shape).some(
      ([key, field]) =>
        field._zod.optin === undefined && !Object.hasOwn(value, key),
    ) ||
    (strict && Object.keys(value).some((key) => !Object.hasOwn(shape, key))) ||
    literals.some(([key, values]) => !values.has(value[key] as never))
  );
};

const producedUnionOption = (
  value: unknown,
  options: readonly z.ZodType[],
): z.ZodType | undefined => {
  const possible = options.filter((option) => !cannotSatisfy(value, option));
  if (possible.length === 1)
    return reachesRecordedControl(possible[0]!) ? possible[0] : undefined;
  const last = possible.findLastIndex(reachesRecordedControl);
  for (const option of possible.slice(0, last + 1))
    if (option.safeParse(value).success)
      return reachesRecordedControl(option) ? option : undefined;
  return undefined;
};

const recordedControlValues = (
  output: unknown,
  schema: z.ZodType,
): unknown[] => {
  const found: unknown[] = [];
  const pending: [unknown, z.ZodType][] = [[output, schema]];
  while (pending.length > 0) {
    const [value, node] = pending.pop()!;
    if (value === undefined || !reachesRecordedControl(node)) continue;
    if (recordedControlSchemas.has(node)) {
      if (node.safeParse(value).success) found.push(value);
      continue;
    }
    const def = schemaDef(node);
    if (WRAPPER_TYPES.has(def.type)) {
      pending.push([value, def.innerType as z.ZodType]);
    } else if (def.type === "pipe") {
      pending.push([value, def.out as z.ZodType]);
    } else if (def.type === "union") {
      const option = producedUnionOption(value, def.options as z.ZodType[]);
      if (option !== undefined) pending.push([value, option]);
    } else if (def.type === "array" && Array.isArray(value)) {
      for (const item of value) pending.push([item, def.element as z.ZodType]);
    } else if (def.type === "object" && isRecord(value)) {
      const shape = def.shape as Record<string, z.ZodType>;
      for (const [key, field] of Object.entries(shape))
        if (Object.hasOwn(value, key)) pending.push([value[key], field]);
    }
  }
  return found;
};

export const cliResultControlsIn = (
  output: unknown,
  schema: z.ZodType,
  binding: CliInputFieldBinding,
): Record<string, string> => {
  const controls: Record<string, string> = {};
  for (const value of recordedControlValues(output, schema)) {
    const parameter = limitParameter(value as JsonValue);
    const flag =
      parameter === undefined ? undefined : cliFlagFor(parameter, binding);
    if (parameter !== undefined && flag !== undefined)
      controls[parameter] = flag;
  }
  return controls;
};

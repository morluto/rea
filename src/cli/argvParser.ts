import { z } from "zod";

import { parseCliGlobalArguments } from "../cliBuiltinArguments.js";
import { cliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  declaredOptionType,
  hasOptionPath,
  isCountOption,
  optionFlagName,
  optionKeysByFlag,
} from "./optionFields.js";
import { isNumericCore } from "./options.js";

export interface CliFieldError {
  readonly code: string;
  readonly missing: boolean;
  readonly path: string;
  readonly expected: string;
  readonly received: string;
  readonly message: string;
}

export type CliArgvFailure =
  | { readonly kind: "parse"; readonly message: string }
  | {
      readonly kind: "flag_spelling";
      readonly message: string;
      readonly flag: string;
      readonly documented: string;
    }
  | { readonly kind: "surplus"; readonly message: string }
  | { readonly kind: "dry_run"; readonly message: string }
  | {
      readonly kind: "validation";
      readonly message: string;
      readonly fieldErrors: readonly CliFieldError[];
      readonly issues: readonly z.core.$ZodIssue[];
    };

const parseFailure = (message: string): Result<never, CliArgvFailure> =>
  err({ kind: "parse", message });

export interface CliArgvSchemas {
  readonly args?: z.ZodObject | undefined;
  readonly options?: z.ZodObject | undefined;
  readonly alias?: Readonly<Record<string, string>> | undefined;
}

export interface CliParsedArgv {
  readonly args: Record<string, unknown>;
  readonly options: Record<string, unknown>;
}

const fieldOf = (
  schema: z.ZodObject | undefined,
  name: string,
): z.ZodType | undefined =>
  schema === undefined
    ? undefined
    : (schema.shape as Readonly<Record<string, z.ZodType>>)[name];

const isBoolean = (schema: z.ZodObject | undefined, name: string): boolean => {
  const field = fieldOf(schema, name);
  return (
    field !== undefined && declaredOptionType(field) instanceof z.ZodBoolean
  );
};

const isCount = (schema: z.ZodObject | undefined, name: string): boolean => {
  const field = fieldOf(schema, name);
  return field !== undefined && isCountOption(field);
};

const isArray = (schema: z.ZodObject | undefined, name: string): boolean => {
  const field = fieldOf(schema, name);
  return field !== undefined && declaredOptionType(field) instanceof z.ZodArray;
};

const coerce = (value: unknown, schema: z.ZodObject, name: string): unknown => {
  const field = fieldOf(schema, name);
  if (field === undefined || typeof value !== "string") return value;
  const type = declaredOptionType(field);
  if (type instanceof z.ZodNumber)
    return value.trim() === "" ? value : Number(value);
  if (type instanceof z.ZodBoolean)
    return value === "true" ? true : value === "false" ? false : value;
  return value;
};

const isNumericOptionType = (type: z.ZodType): boolean => {
  if (isNumericCore(type)) return true;
  if (!(type instanceof z.ZodUnion)) return false;
  return type.options.some(
    (option) => option instanceof z.ZodType && isNumericOptionType(option),
  );
};

const rejectedScalarLiteral = (
  schema: z.ZodObject,
  name: string,
  value: string,
): boolean => {
  const field = fieldOf(schema, name);
  if (field === undefined) return false;
  const type = declaredOptionType(field);
  if (
    !(type instanceof z.ZodBoolean) &&
    !(type instanceof z.ZodEnum) &&
    !isNumericOptionType(type)
  )
    return false;
  return !field.safeParse(coerce(value, schema, name)).success;
};

export const validateCliInputs = (
  schema: z.ZodObject,
  data: Readonly<Record<string, unknown>>,
): Result<Record<string, unknown>, CliArgvFailure> => {
  const parsed = schema.safeParse(data);
  if (parsed.success) return ok(parsed.data);
  const { issues } = parsed.error;
  return err({
    kind: "validation",
    issues,
    message:
      issues.map(({ message }) => message).join("; ") || "Validation failed",
    fieldErrors: issues.map((issue) => ({
      code: issue.code,
      missing:
        "cliOptionPresent" in issue &&
        typeof issue.cliOptionPresent === "boolean"
          ? !issue.cliOptionPresent
          : !hasOptionPath(data, issue.path),
      path: issue.path.join("."),
      expected: stringField(issue, "expected"),
      received: stringField(issue, "received"),
      message: issue.message,
    })),
  });
};

const stringField = (issue: object, key: string): string =>
  (Reflect.get(issue, key) as string | undefined) ?? "";

const unknownFlagFailure = (
  flags: ReadonlyMap<string, string>,
  prefix: "--" | "--no-",
  raw: string,
): Result<never, CliArgvFailure> => {
  const flag = `${prefix}${raw}`;
  const normalized = optionFlagName(raw);
  const key =
    flags.get(normalized) ?? flags.get(normalized.replaceAll("-", "_"));
  if (key === undefined) return parseFailure(`Unknown flag: ${flag}`);
  const documented = `${prefix}${optionFlagName(key)}`;
  return err({
    kind: "flag_spelling",
    message: `Unknown flag: ${flag}. Did you mean ${documented}?`,
    flag,
    documented,
  });
};

export const cliOptionValueFlags = (
  schemas: CliArgvSchemas,
): readonly string[] => {
  const { options: optionsSchema, alias } = schemas;
  const takesValue = (name: string): boolean =>
    fieldOf(optionsSchema, name) !== undefined &&
    !isBoolean(optionsSchema, name) &&
    !isCount(optionsSchema, name);
  const keyOf = optionKeysByFlag(Object.keys(optionsSchema?.shape ?? {}));
  return [
    ...[...keyOf]
      .filter(([, name]) => takesValue(name))
      .map(([flag]) => `--${flag}`),
    ...Object.entries(alias ?? {})
      .filter(([name]) => takesValue(name))
      .map(([, short]) => `-${short}`),
  ].sort();
};

export const parseRegisteredCliArguments = (
  cli: CliInstance,
  arguments_: readonly string[],
) =>
  parseCliGlobalArguments(arguments_, (name) => {
    const entry = cliCommand(cli, name);
    return entry === undefined
      ? undefined
      : new Set(cliOptionValueFlags(entry.definition));
  });

export const parseCliArgv = (
  argv: readonly string[],
  schemas: CliArgvSchemas,
  finalArgument: "command" | "global" = "command",
): Result<CliParsedArgv, CliArgvFailure> => {
  const { args: argsSchema, options: optionsSchema, alias } = schemas;
  const keyOf = optionKeysByFlag(Object.keys(optionsSchema?.shape ?? {}));
  const optionName = (raw: string): string | undefined => keyOf.get(raw);
  const unknownFlag = (prefix: "--" | "--no-", raw: string) =>
    unknownFlagFailure(keyOf, prefix, raw);
  const aliasName = new Map(
    Object.entries(alias ?? {}).map(([name, short]) => [short, name] as const),
  );
  const positionals: string[] = [];
  let finalBarePositional: string | undefined;
  const options: Record<string, unknown> = {};
  let invalidDryRun = false;
  const retainedInvalidLiteral = new Set<string>();
  const assignScalar = (name: string, value: unknown): void => {
    if (retainedInvalidLiteral.has(name)) return;
    options[name] = value;
  };
  const set = (name: string, value: string): void => {
    if (name === "dryRun" && isBoolean(optionsSchema, name))
      invalidDryRun ||= value !== "true" && value !== "false";
    if (retainedInvalidLiteral.has(name)) return;
    if (isArray(optionsSchema, name)) {
      const existing = options[name];
      if (Array.isArray(existing)) existing.push(value);
      else options[name] = [value];
      return;
    }
    if (
      optionsSchema !== undefined &&
      rejectedScalarLiteral(optionsSchema, name, value)
    ) {
      retainedInvalidLiteral.add(name);
      options[name] = value;
      return;
    }
    options[name] = value;
  };
  const applyBareFlag = (name: string): boolean => {
    if (isCount(optionsSchema, name)) {
      if (!retainedInvalidLiteral.has(name))
        options[name] = Number(options[name] ?? 0) + 1;
      return true;
    }
    if (!isBoolean(optionsSchema, name)) return false;
    assignScalar(name, true);
    return true;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") {
      for (let rest = index + 1; rest < argv.length; rest += 1)
        positionals.push(argv[rest]!);
      break;
    }
    if (token.startsWith("--no-") && token.length > 5) {
      const raw = token.slice(5);
      const name = optionName(raw);
      if (name === undefined) return unknownFlag("--no-", raw);
      assignScalar(name, false);
      if (fieldOf(optionsSchema, name)?.safeParse(false).success === false)
        retainedInvalidLiteral.add(name);
    } else if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      if (equals !== -1) {
        const raw = token.slice(2, equals);
        const name = optionName(raw);
        if (name === undefined) return unknownFlag("--", raw);
        set(name, token.slice(equals + 1));
        continue;
      }
      const name = optionName(token.slice(2));
      if (name === undefined) return unknownFlag("--", token.slice(2));
      if (applyBareFlag(name)) continue;
      const value = argv[index + 1];
      if (value === undefined)
        return parseFailure(`Missing value for flag: ${token}`);
      set(name, value);
      index += 1;
    } else if (token.startsWith("-") && token.length >= 2) {
      const shorts = token.slice(1);
      for (const [position, short] of [...shorts].entries()) {
        const name = aliasName.get(short);
        if (name === undefined) return parseFailure(`Unknown flag: -${short}`);
        if (applyBareFlag(name)) continue;
        if (position !== shorts.length - 1)
          return parseFailure(
            `Non-boolean flag -${short} must be last in a stacked alias`,
          );
        const value = argv[index + 1];
        if (value === undefined)
          return parseFailure(`Missing value for flag: -${short}`);
        set(name, value);
        index += 1;
      }
    } else {
      positionals.push(token);
      if (finalArgument === "command" && index === argv.length - 1)
        finalBarePositional = token;
    }
  }
  if (invalidDryRun)
    return err({
      kind: "dry_run",
      message: "Invalid --dry-run value; use true or false.",
    });
  const keys = Object.keys(argsSchema?.shape ?? {});
  const last = keys.at(-1);
  const variadic = last !== undefined && isArray(argsSchema, last);
  if (!variadic && positionals.length > keys.length) {
    const hint =
      finalBarePositional === "\\"
        ? " If you split a command in PowerShell or Command Prompt, remove the trailing backslash. Rewrite your command in one line."
        : "";
    return err({
      kind: "surplus",
      message: `Unexpected positional arguments: ${positionals
        .slice(keys.length)
        .map((value) => JSON.stringify(value))
        .join(" ")}.${hint}`,
    });
  }
  const rawArgs: Record<string, unknown> = {};
  if (argsSchema !== undefined) {
    for (const [position, key] of keys.entries()) {
      if (isArray(argsSchema, key)) {
        if (position !== keys.length - 1)
          throw new Error(
            `Variadic arg "${key}" must be the last key in the args schema`,
          );
        const rest = positionals.slice(position);
        if (rest.length > 0) rawArgs[key] = rest;
      } else if (positionals[position] !== undefined)
        rawArgs[key] = positionals[position];
    }
  }
  const parsedArgs =
    argsSchema === undefined ? ok({}) : validateCliInputs(argsSchema, rawArgs);
  if (!parsedArgs.ok) return parsedArgs;
  if (optionsSchema === undefined)
    return ok({ args: parsedArgs.value, options: {} });
  for (const [name, value] of Object.entries(options))
    options[name] = coerce(value, optionsSchema, name);
  const parsedOptions = validateCliInputs(optionsSchema, options);
  return parsedOptions.ok
    ? ok({ args: parsedArgs.value, options: parsedOptions.value })
    : parsedOptions;
};

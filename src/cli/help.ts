import { z } from "zod";

import type { CliArgvSchemas } from "./argvParser.js";
import { CLI_OUTPUT_FORMATS } from "./cliOutput.js";
import type { CliCommandEntry } from "./commandRegistry.js";
import { declaredOptionType, optionFlagName } from "./optionFields.js";

/**
 * REA's help text. The layout is the one the CLI has always printed: a
 * `name — description` title, a usage line, aligned argument and option rows
 * with type placeholders and shown defaults, an optional hint, then the global
 * options the entry accepts.
 */

/** Global options REA defines beyond the standard output controls. */
export const CLI_CUSTOM_GLOBAL_OPTIONS = z.object({
  timings: z
    .boolean()
    .default(false)
    .describe("Write measured command timing to stderr."),
});

/** The global options block of a page for a command that renders results. */
export const commandGlobalOptions = {
  formats: CLI_OUTPUT_FORMATS,
  custom: CLI_CUSTOM_GLOBAL_OPTIONS,
};

/** A named entry in a command list. */
export interface HelpCommandRow {
  readonly name: string;
  readonly description?: string | undefined;
}

/** The global options block of an entry that accepts them. */
export interface GlobalOptionsHelp {
  /** The `--format` values this entry accepts, in display order. */
  readonly formats: readonly string[];
  /** Global options REA defines beyond the standard ones, such as `--timings`. */
  readonly custom?: z.ZodObject | undefined;
  /**
   * The root page also lists the integration commands and the flags that
   * apply only before a command (`--mcp`, `--update`, `--version`).
   */
  readonly root?:
    | { readonly integrations: readonly HelpCommandRow[] }
    | undefined;
}

export interface CommandHelp extends CliArgvSchemas {
  readonly description?: string | undefined;
  /** Printed as `name@version` in the title. */
  readonly version?: string | undefined;
  /** A paragraph printed after the options. */
  readonly hint?: string | undefined;
  /** Omitted for an entry that accepts only its own options. */
  readonly globalOptions?: GlobalOptionsHelp | undefined;
}

/** Two-column rows with the descriptions aligned after the longest name. */
const alignedRows = (
  rows: readonly HelpCommandRow[],
  padEmptyDescriptions = true,
): string[] => {
  const width = Math.max(...rows.map(({ name }) => name.length));
  return rows.map(({ name, description }) =>
    !padEmptyDescriptions && !description
      ? `  ${name}`
      : `  ${name}${" ".repeat(width - name.length)}  ${description ?? ""}`,
  );
};

/** The placeholder shown after a value-taking flag. */
const typeName = (field: z.ZodType): string => {
  const type = declaredOptionType(field);
  if (type instanceof z.ZodString) return "string";
  if (type instanceof z.ZodNumber) return "number";
  if (type instanceof z.ZodBoolean) return "boolean";
  if (type instanceof z.ZodArray) return "array";
  if (type instanceof z.ZodEnum)
    return type.options.map((value) => String(value)).join("|");
  if (
    type instanceof z.ZodUnion &&
    type.options.every((option) => option instanceof z.ZodLiteral)
  )
    return type.options.map((option) => String(option.value)).join("|");
  return "value";
};

/** A shown default; empty arrays and a `false` boolean default are not shown. */
const shownDefault = (field: z.ZodType, type: string): unknown => {
  const metadata = field.meta();
  const value =
    metadata !== undefined && Object.hasOwn(metadata, "default")
      ? metadata.default
      : field instanceof z.ZodDefault
        ? (field.def.defaultValue as unknown)
        : field instanceof z.ZodOptional
          ? shownDefault(field.unwrap() as z.ZodType, type)
          : undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  if (type === "boolean" && value === false) return undefined;
  return value;
};

const fieldDescription = (field: z.ZodType, type: string): string => {
  const defaultValue = shownDefault(field, type);
  const description = field.description ?? "";
  return defaultValue === undefined
    ? description
    : `${description} (default: ${String(defaultValue)})`;
};

const fields = (schema: z.ZodObject | undefined) =>
  Object.entries(
    (schema?.shape ?? {}) as Readonly<Record<string, z.ZodType>>,
  ).map(([key, field]) => ({ key, field, type: typeName(field) }));

const optionRow = (flag: string, description: string): HelpCommandRow => ({
  name: `--${flag}`,
  description,
});

const optionRows = (
  options: z.ZodObject | undefined,
  alias: Readonly<Record<string, string>> | undefined,
): HelpCommandRow[] =>
  fields(options).map(({ key, field, type }) => {
    const short = alias?.[key];
    const value = type === "boolean" ? "" : ` <${type}>`;
    const label = `${optionFlagName(key)}${short === undefined ? "" : `, -${short}`}${value}`;
    const description = fieldDescription(field, type);
    return optionRow(
      label,
      type === "array" && !/repeat/i.test(field.description ?? "")
        ? `${description}${description === "" ? "" : " "}(repeat the flag for each value)`
        : description,
    );
  });

/** `<required>`, `[optional]` and `<variadic...>` placeholders, in argv order. */
const synopsis = (name: string, args: ReturnType<typeof fields>): string =>
  [
    name,
    ...args.map(({ key, field, type }) => {
      const label =
        (type.includes("|") ? type : key) + (type === "array" ? "..." : "");
      return field._zod.optout === "optional" ? `[${label}]` : `<${label}>`;
    }),
  ].join(" ");

/** The global options an entry accepts, sorted by flag. */
const globalOptionRows = ({
  formats,
  root,
}: GlobalOptionsHelp): HelpCommandRow[] =>
  [
    optionRow(
      "filter-output <keys>",
      "Filter output by key paths (e.g. foo,bar.baz,a[0,3])",
    ),
    optionRow(`format <${formats.join("|")}>`, "Output format"),
    ...(formats.some((format) => format === "csv" || format === "tsv")
      ? [
          optionRow(
            "columns <fields>",
            "Comma-separated row fields for --format csv or tsv, in output order",
          ),
        ]
      : []),
    optionRow("help", "Show help"),
    optionRow("json", "Shorthand for --format json"),
    optionRow("llms, --llms-full", "Print LLM-readable manifest"),
    optionRow("schema", "Show JSON Schema for command"),
    optionRow("token-count", "Print token count of output (instead of output)"),
    optionRow("token-limit <n>", "Limit output to n tokens"),
    optionRow("token-offset <n>", "Skip first n tokens of output"),
    optionRow("full-output", "Show full output envelope"),
    optionRow(
      "no-retain",
      "Write no over-budget result to the retained-Evidence cache",
    ),
    ...(root === undefined
      ? []
      : [
          optionRow("mcp", "Start as MCP stdio server"),
          optionRow("update", "Update to latest version"),
          optionRow("version", "Show version"),
        ]),
  ].sort((left, right) => left.name.localeCompare(right.name));

/** Integrations, custom global options and global options, in that order. */
const globalOptionsLines = (help: GlobalOptionsHelp | undefined): string[] => {
  if (help === undefined) return [];
  const lines: string[] = [];
  if (help.root !== undefined)
    lines.push(
      "",
      "Integrations:",
      ...alignedRows(help.root.integrations, false),
    );
  const custom = optionRows(help.custom, undefined);
  if (custom.length > 0)
    lines.push("", "Custom Global Options:", ...alignedRows(custom));
  lines.push("", "Global Options:", ...alignedRows(globalOptionRows(help)));
  return lines;
};

const title = (name: string, help: CommandHelp): string => {
  const heading = help.version === undefined ? name : `${name}@${help.version}`;
  return help.description === undefined
    ? heading
    : `${heading} — ${help.description}`;
};

/** Render one command's help, without a trailing newline. */
export const formatCommandHelp = (name: string, help: CommandHelp): string => {
  const args = fields(help.args);
  const lines = [
    title(name, help),
    "",
    `Usage: ${synopsis(name, args)}${help.options === undefined ? "" : " [options]"}`,
  ];
  const argumentRows = args.map(({ key, field, type }) => ({
    name: key,
    description: fieldDescription(field, type),
  }));
  if (argumentRows.length > 0)
    lines.push("", "Arguments:", ...alignedRows(argumentRows));
  const options = optionRows(help.options, help.alias);
  if (options.length > 0) lines.push("", "Options:", ...alignedRows(options));
  if (help.hint !== undefined) lines.push("", help.hint);
  lines.push(...globalOptionsLines(help.globalOptions));
  return lines.join("\n");
};

/** Render the same command page for explicit help and terminal usage errors. */
export const formatRegisteredCommandHelp = (
  cli: string,
  { name, definition }: CliCommandEntry,
): string =>
  formatCommandHelp(`${cli} ${name}`, {
    description: definition.description,
    args: definition.args,
    options: definition.options,
    alias: definition.alias,
    globalOptions: commandGlobalOptions,
  });

/** Render a page that lists commands (the root or a group), without a trailing newline. */
export const formatCommandListHelp = (
  name: string,
  help: Pick<CommandHelp, "description" | "version" | "globalOptions"> & {
    readonly commands: readonly HelpCommandRow[];
  },
): string => {
  const lines = [title(name, help), "", `Usage: ${name} <command>`];
  if (help.commands.length > 0)
    lines.push("", "Commands:", ...alignedRows(help.commands, false));
  lines.push(...globalOptionsLines(help.globalOptions));
  return lines.join("\n");
};

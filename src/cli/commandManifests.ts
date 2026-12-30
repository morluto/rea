/*
 * The --llms index, the --llms-full manifest and the --schema document are
 * adapted from Incur's manifest and skill generators.
 * Copyright (c) 2025-present weth, LLC
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */
import { z } from "zod";

import {
  advertisedOutputJsonSchema,
  type OutputSchemaContract,
} from "../contracts/toolSchemaMetadata.js";
import type { RecordedCliRootCommand } from "../recordedCliCommandRegistrations.js";
import type { CliOutputFormat, ParsedCliOutputArguments } from "./cliOutput.js";
import { encodeMarkdownTableCell } from "./cliOutputFormatter.js";
import type { CliCommandEntry } from "./commandRegistry.js";
import { optionFlagName } from "./optionFields.js";

const MANIFEST_VERSION = "incur.v1";

type JsonSchema = Record<string, unknown> & {
  readonly type?: unknown;
  readonly anyOf?: readonly JsonSchema[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly default?: unknown;
  readonly deprecated?: unknown;
};

export const commandInputJsonSchema = (schema: z.ZodType): JsonSchema => {
  const result = z.toJSONSchema(schema, {
    unrepresentable: "any",
    override: (context) => {
      const type = context.zodSchema._zod.def.type;
      if (type === "bigint" || type === "date")
        context.jsonSchema.type = "string";
    },
  }) as JsonSchema;
  delete result.$schema;
  return result;
};

const tableType = (property: JsonSchema | undefined): string => {
  const types = new Set<string>();
  const collect = ({ type, anyOf }: JsonSchema): boolean => {
    if (type === undefined)
      return anyOf !== undefined && anyOf.length > 0 && anyOf.every(collect);
    const names: readonly unknown[] = Array.isArray(type) ? type : [type];
    for (const name of names) {
      if (typeof name !== "string") return false;
      types.add(name === "integer" ? "number" : name);
    }
    return names.length > 0;
  };
  return property !== undefined && collect(property)
    ? [...types].join(" or ")
    : "unknown";
};

const shape = (schema: z.ZodObject): Readonly<Record<string, z.ZodType>> =>
  schema.shape as Readonly<Record<string, z.ZodType>>;

const tableDefault = (value: unknown): string =>
  typeof value === "string" && value !== ""
    ? value
    : (JSON.stringify(value)
        ?.replaceAll("|", "\\u007c")
        .replaceAll("`", "\\u0060") ?? "");

export const llmsIndexCommand = ({
  name,
  definition,
}: CliCommandEntry): RecordedCliRootCommand => {
  const command = { name, description: definition.description };
  if (definition.args === undefined) return command;
  const json = commandInputJsonSchema(definition.args);
  const required = new Set(json.required ?? []);
  const names = Object.keys(shape(definition.args)).map((key) => {
    const label = json.properties?.[key]?.type === "array" ? `${key}...` : key;
    return required.has(key) ? `<${label}>` : `[${label}]`;
  });
  return { ...command, positionalArguments: names.join(" ") };
};

const formatLlmsIndex = (
  cli: string,
  commands: readonly RecordedCliRootCommand[],
  description: string,
): string =>
  [
    `# ${cli}`,
    "",
    description,
    "",
    "| Command | Description |",
    "|---------|-------------|",
    ...commands.map(
      ({ name, positionalArguments, description }) =>
        `| \`${cli} ${name}${positionalArguments === undefined ? "" : ` ${positionalArguments}`}\` | ${description ?? ""} |`,
    ),
    "",
    `Run \`${cli} --llms-full\` for full manifest. Run \`${cli} <command> --schema\` for argument details.`,
  ].join("\n");

const commandBody = (cli: string, { name, definition }: CliCommandEntry) => {
  let heading = `# ${cli} ${name}`;
  if (definition.description !== undefined && definition.description !== "")
    heading += `\n\n${definition.description}`;
  const sections = [heading];
  if (definition.args !== undefined) {
    const json = commandInputJsonSchema(definition.args);
    const required = new Set(json.required ?? []);
    const rows = Object.entries(shape(definition.args)).map(
      ([key, field]) =>
        `| \`${key}\` | \`${tableType(json.properties?.[key])}\` | ${required.has(key) ? "yes" : "no"} | ${encodeMarkdownTableCell(field.description ?? "")} |`,
    );
    sections.push(
      `## Arguments\n\n| Name | Type | Required | Description |\n|------|------|----------|-------------|\n${rows.join("\n")}`,
    );
  }
  if (definition.options !== undefined) {
    const json = commandInputJsonSchema(definition.options);
    const required = new Set(json.required ?? []);
    const rows = Object.entries(shape(definition.options)).map(
      ([key, field]) => {
        const property = json.properties?.[key];
        const fallback =
          property?.default === undefined ? "" : tableDefault(property.default);
        let description = encodeMarkdownTableCell(field.description ?? "");
        if (required.has(key))
          description = `**Required.** ${description}`.trimEnd();
        if (property?.deprecated === true)
          description = `**Deprecated.** ${description}`;
        return `| \`--${optionFlagName(key)}\` | \`${tableType(property)}\` | ${fallback === "" ? "" : `\`${fallback}\``} | ${description} |`;
      },
    );
    sections.push(
      `## Options\n\n| Flag | Type | Default | Description |\n|------|------|---------|-------------|\n${rows.join("\n")}`,
    );
  }
  return sections.join("\n\n");
};

export const formatLlmsFull = (
  cli: string,
  commands: readonly CliCommandEntry[],
): string => commands.map((command) => commandBody(cli, command)).join("\n\n");

type ManifestDefinition = Pick<
  CliCommandEntry["definition"],
  "description" | "args" | "options"
>;

const commandInputSchemas = ({ args, options }: ManifestDefinition) => ({
  ...(args === undefined ? {} : { args: commandInputJsonSchema(args) }),
  ...(options === undefined
    ? {}
    : { options: commandInputJsonSchema(options) }),
});

export const llmsManifest = (
  commands: readonly {
    readonly name: string;
    readonly definition: ManifestDefinition;
  }[],
  globals: z.ZodObject,
  full: boolean,
) => ({
  version: MANIFEST_VERSION,
  commands: commands.map(({ name, definition }) => ({
    name,
    ...(definition.description ? { description: definition.description } : {}),
    ...(full &&
    (definition.args !== undefined || definition.options !== undefined)
      ? { schema: commandInputSchemas(definition) }
      : {}),
  })),
  globals: commandInputJsonSchema(globals),
});

export type LlmsSource =
  | { readonly recorded: readonly RecordedCliRootCommand[] }
  | { readonly commands: readonly CliCommandEntry[]; readonly full: boolean };

export const llmsContent = (
  source: LlmsSource,
  {
    name,
    description,
    globals,
  }: { name: string; description: string; globals: z.ZodObject },
  { format, formatExplicit }: ParsedCliOutputArguments,
) => {
  if (!formatExplicit || format === "md") {
    if ("commands" in source && source.full)
      return formatLlmsFull(name, source.commands);
    const rows =
      "recorded" in source
        ? source.recorded
        : source.commands.map(llmsIndexCommand);
    return formatLlmsIndex(name, rows, description);
  }
  if ("commands" in source)
    return llmsManifest(source.commands, globals, source.full);
  const entries = source.recorded.map((definition) => ({
    name: definition.name,
    definition,
  }));
  return llmsManifest(entries, globals, false);
};

const hasOutputSchema = (contract: {
  readonly name: string;
  readonly outputSchema?: z.ZodType | undefined;
}): contract is OutputSchemaContract => contract.outputSchema !== undefined;

const commandOutputContracts = ({
  source,
}: CliCommandEntry): readonly OutputSchemaContract[] => {
  if (source.kind === "document" && source.result === "local") return [];
  const candidates =
    source.kind === "contract"
      ? [
          source.description.contract,
          ...(source.choices ?? []).map(({ contract }) => contract),
        ]
      : source.kind === "routed"
        ? source.descriptions.map(({ contract }) => contract)
        : source.kind === "document"
          ? [source.description.contract]
          : (source.outputContracts ?? []);
  const contracts = new Map<string, OutputSchemaContract>();
  for (const contract of candidates) {
    if (hasOutputSchema(contract) && !contracts.has(contract.name))
      contracts.set(contract.name, contract);
  }
  return [...contracts.values()];
};

const commandOutputSchemas = (
  entry: CliCommandEntry,
): Readonly<Record<string, Record<string, unknown>>> | undefined => {
  const contracts = commandOutputContracts(entry);
  if (contracts.length === 0) return undefined;
  return Object.fromEntries(
    contracts.map((contract) => [
      contracts.length === 1 ? entry.name : contract.name,
      advertisedOutputJsonSchema(contract),
    ]),
  );
};

export const commandSchemaDocument = (
  entry: CliCommandEntry,
  globals: z.ZodObject,
  format: CliOutputFormat,
) => {
  const outputSchemas =
    format === "json" ? commandOutputSchemas(entry) : undefined;
  return {
    ...commandInputSchemas(entry.definition),
    globals: commandInputJsonSchema(globals),
    ...(outputSchemas === undefined ? {} : { outputSchemas }),
  };
};

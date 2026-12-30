import { CliOutcome } from "../../../src/cliLogging.js";
import { expect, it } from "vitest";
import { z } from "zod";

import type { CliCommandEntry } from "../../../src/cli/commandRegistry.js";
import {
  commandSchemaDocument,
  formatLlmsFull,
  llmsManifest,
} from "../../../src/cli/commandManifests.js";
import {
  CLI_CUSTOM_GLOBAL_OPTIONS,
  formatCommandHelp,
} from "../../../src/cli/help.js";

it("uses the same canonical option flags as command help", () => {
  const command: CliCommandEntry = {
    name: "sample",
    definition: {
      options: z.object({
        blockSize: z.number().optional().describe("Bytes per block"),
        dryRun: z.boolean().default(false).describe("Dry run"),
      }),
      run: () => new CliOutcome(undefined),
    },
    operations: [],
    source: { kind: "host" },
  };
  const help = formatCommandHelp("rea sample", {
    options: command.definition.options,
  });
  const manifest = formatLlmsFull("rea", [command]);

  expect(help).toContain("--block-size <number>");
  expect(help).toContain("--dry-run");
  expect(manifest).toContain("| `--block-size` |");
  expect(manifest).toContain("| `--dry-run` |");
  expect(manifest).not.toContain("--blockSize");
  expect(manifest).not.toContain("--dryRun");
});

it("marks required option flags in the full Markdown manifest", () => {
  const command: CliCommandEntry = {
    name: "sample",
    definition: {
      options: z.object({
        sourceFile: z.string().describe("Source path"),
        member: z.array(z.string()).describe("Repeat for each entry"),
        label: z.string().optional().describe("Display name"),
        limit: z.number().default(16).optional().describe("Row limit"),
      }),
      run: () => new CliOutcome(undefined),
    },
    operations: [],
    source: { kind: "host" },
  };

  const manifest = formatLlmsFull("rea", [command]);
  expect(manifest).toContain(
    "| `--source-file` | `string` |  | **Required.** Source path |",
  );
  expect(manifest).toContain(
    "| `--member` | `array` |  | **Required.** Repeat for each entry |",
  );
  expect(manifest).toContain("| `--label` | `string` |  | Display name |");
  expect(manifest).toContain("| `--limit` | `number` | `16` | Row limit |");
});

it("renders distinct union types in full manifest argument and option tables", () => {
  const command: CliCommandEntry = {
    name: "sample",
    definition: {
      args: z.object({ input: z.string().nullable() }),
      options: z.object({
        limit: z.union([z.int(), z.string(), z.number()]).nullable(),
        provider: z.union([z.literal("auto"), z.string()]),
        opaque: z.union([z.string(), z.unknown()]),
      }),
      run: () => new CliOutcome(undefined),
    },
    operations: [],
    source: { kind: "host" },
  };

  const manifest = formatLlmsFull("rea", [command]);
  expect(manifest).toContain("| `input` | `string or null` | yes |");
  expect(manifest).toContain("| `--limit` | `number or string or null` |");
  expect(manifest).toContain("| `--provider` | `string` |");
  expect(manifest).toContain("| `--opaque` | `unknown` |");
});

it("advertises the defaulted timings global as omittable", () => {
  const command: CliCommandEntry = {
    name: "sample",
    definition: { run: () => new CliOutcome(undefined) },
    operations: [],
    source: { kind: "host" },
  };
  const advertised = [
    commandSchemaDocument(command, CLI_CUSTOM_GLOBAL_OPTIONS, "json").globals,
    llmsManifest([command], CLI_CUSTOM_GLOBAL_OPTIONS, false).globals,
    llmsManifest([command], CLI_CUSTOM_GLOBAL_OPTIONS, true).globals,
  ];

  for (const globals of advertised) {
    expect(globals.required ?? []).not.toContain("timings");
    expect(globals.properties?.timings).toMatchObject({
      type: "boolean",
      default: false,
    });
  }
  expect(CLI_CUSTOM_GLOBAL_OPTIONS.parse({})).toEqual({ timings: false });
});

it("renders option defaults as JSON when text would lose their shape", () => {
  const labels = { "a | b": ["`quoted`", String.raw`\u007c`] };
  const command: CliCommandEntry = {
    name: "sample",
    definition: {
      options: z.object({
        encodings: z
          .array(z.enum(["utf-8", "utf-16le"]))
          .default(["utf-8", "utf-16le"]),
        include: z.array(z.string()).default([]),
        labels: z.record(z.string(), z.array(z.string())).default(labels),
        prefix: z.string().default(""),
        limit: z.number().default(16),
        dryRun: z.boolean().default(false),
      }),
      run: () => new CliOutcome(undefined),
    },
    operations: [],
    source: { kind: "host" },
  };

  const manifest = formatLlmsFull("rea", [command]);
  expect(manifest).toContain(
    '| `--encodings` | `array` | `["utf-8","utf-16le"]` |',
  );
  expect(manifest).toContain("| `--include` | `array` | `[]` |");
  expect(manifest).toContain('| `--prefix` | `string` | `""` |');
  expect(manifest).toContain("| `--limit` | `number` | `16` |");
  expect(manifest).toContain("| `--dry-run` | `boolean` | `false` |");
  const labelsDefault = manifest
    .split("\n")
    .find((line) => line.startsWith("| `--labels` | "))
    ?.split(" | ")[2];
  expect(labelsDefault).toMatch(/^`[^`|]+`$/u);
  expect(JSON.parse(labelsDefault?.slice(1, -1) ?? "")).toEqual(labels);
});

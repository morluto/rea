import { expect, it } from "vitest";
import { z } from "zod";

import { completeWords } from "../../../src/cli/completionProtocol.js";
import {
  formatCommandHelp,
  formatCommandListHelp,
} from "../../../src/cli/help.js";

it("renders type placeholders, shown defaults and aliases", () => {
  const options = z.object({
    limit: z.number().default(10).describe("Rows"),
    mode: z.enum(["fast", "full"]).optional().describe("Mode"),
    level: z
      .union([z.literal("low"), z.literal("high")])
      .optional()
      .describe("Level"),
    names: z.array(z.string()).default([]).describe("Names"),
    dryRun: z.boolean().default(false).describe("Dry run"),
    yes: z.boolean().optional().describe("Assume yes"),
    raw: z.unknown().optional().describe("Raw"),
  });
  expect(
    formatCommandHelp("rea sample", {
      description: "Sample",
      options,
      alias: { yes: "y" },
      hint: "Hint.",
      globalOptions: { formats: ["toon", "json", "csv"] },
    }),
  ).toBe(
    [
      "rea sample — Sample",
      "",
      "Usage: rea sample [options]",
      "",
      "Options:",
      "  --limit <number>    Rows (default: 10)",
      "  --mode <fast|full>  Mode",
      "  --level <low|high>  Level",
      "  --names <array>     Names (repeat the flag for each value)",
      "  --dry-run           Dry run",
      "  --yes, -y           Assume yes",
      "  --raw <value>       Raw",
      "",
      "Hint.",
      "",
      "Global Options:",
      "  --columns <fields>        Comma-separated row fields for --format csv or tsv, in output order",
      "  --filter-output <keys>    Filter output by key paths (e.g. foo,bar.baz,a[0,3])",
      "  --format <toon|json|csv>  Output format",
      "  --full-output             Show full output envelope",
      "  --help                    Show help",
      "  --json                    Shorthand for --format json",
      "  --llms, --llms-full       Print LLM-readable manifest",
      "  --no-retain               Write no over-budget result to the retained-Evidence cache",
      "  --schema                  Show JSON Schema for command",
      "  --token-count             Print token count of output (instead of output)",
      "  --token-limit <n>         Limit output to n tokens",
      "  --token-offset <n>        Skip first n tokens of output",
    ].join("\n"),
  );
});

it("shows the array repeat hint when only the default mentions repeat", () => {
  const help = formatCommandHelp("rea sample", {
    options: z.object({
      names: z.array(z.string()).default(["repeat"]).describe("Names"),
      tags: z.array(z.string()).default([]).describe("Repeat for each tag"),
    }),
  });
  expect(help).toContain(
    "Names (default: repeat) (repeat the flag for each value)",
  );
  expect(help.match(/\(repeat the flag for each value\)/g)).toHaveLength(1);
});

it("names the accepted values of repeatable enum options", () => {
  const help = formatCommandHelp("rea sample", {
    options: z.object({
      engine: z
        .array(z.enum(["fast", "full"]))
        .default([])
        .describe("Engine"),
      rules: z
        .array(z.enum(["left", "right"]))
        .min(1)
        .optional()
        .describe("Rule; repeat to select several"),
      names: z.array(z.string()).default([]).describe("Names"),
    }),
  });
  expect(help.split("\n").slice(-3)).toEqual([
    "  --engine <fast|full>  Engine (repeat the flag for each value)",
    "  --rules <left|right>  Rule; repeat to select several",
    "  --names <array>       Names (repeat the flag for each value)",
  ]);
});

it("uses the same choices for help and completion without treating enum text as an option type", () => {
  for (const values of [["array"], ["boolean"], ["left", "right"]] as const) {
    const choice = z.enum(values);
    for (const [field, repeat] of [
      [choice.optional(), false],
      [z.array(choice).default([]), true],
    ] as const) {
      const options = z.object({ mode: field });
      const help = formatCommandHelp("rea sample", { options });
      const matches = completeWords(
        new Map([["sample", { options }]]),
        ["sample", "--mode", ""],
        2,
        { schema: z.object({}) },
      ).map(({ value }) => value);
      expect(matches).toEqual(values);
      expect(help).toContain(`--mode <${matches.join("|")}>`);
      expect(help.includes("repeat the flag")).toBe(repeat);
    }
  }
});

it("preserves blank description spacing by row type", () => {
  const list = formatCommandListHelp("rea", {
    commands: [
      { name: "one" },
      { name: "longer", description: "Longer" },
      { name: "two", description: "" },
    ],
  });
  expect(list.split("\n").slice(-3)).toEqual([
    "  one",
    "  longer  Longer",
    "  two",
  ]);
  const details = formatCommandHelp("rea sample", {
    args: z.object({ x: z.string(), long: z.string().describe("Long") }),
    options: z.object({ x: z.boolean(), long: z.boolean().describe("Long") }),
  });
  expect(details.split("\n").slice(-7)).toEqual([
    "Arguments:",
    "  x" + " ".repeat(5),
    "  long  Long",
    "",
    "Options:",
    "  --x" + " ".repeat(5),
    "  --long  Long",
  ]);
});

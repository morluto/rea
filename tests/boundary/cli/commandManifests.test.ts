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

it("advertises the defaulted timings global as omittable", () => {
  const command: CliCommandEntry = {
    name: "sample",
    definition: { run: () => new CliOutcome(undefined) },
    operations: [],
    source: { kind: "host" },
  };
  const advertised = [
    commandSchemaDocument(command, CLI_CUSTOM_GLOBAL_OPTIONS).globals,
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

import { describe, expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { artifactInventoryInputSchema } from "../../../src/contracts/artifactToolContracts.js";
import { serveInProcessCli as serve } from "../../support/cli/serveInProcessCli.js";

const singleDefaultOptions: readonly {
  readonly command: string;
  readonly options: readonly string[];
}[] = [
  { command: "inspect-byte-entropy", options: ["--block-size", "--offset"] },
  {
    command: "inspect-devicetree",
    options: [
      "--max-file-bytes",
      "--max-nodes",
      "--max-properties",
      "--max-depth",
    ],
  },
  {
    command: "decode-signal-recording",
    options: ["--line-offset", "--line-limit"],
  },
  {
    command: "inspect-packet-capture",
    options: ["--match-offset", "--match-limit"],
  },
  {
    command: "inspect-packet-fields",
    options: ["--kind", "--offset"],
  },
  { command: "inspect-signal-decoders", options: ["--offset"] },
];

const optionLine = (help: string, option: string): string | undefined => {
  const line = help
    .split(/\r?\n/u)
    .find((candidate) => candidate.trimStart().startsWith(`${option} `));
  return line?.trim();
};

it.each(["inspect-artifact", "extract-artifact"])(
  "keeps %s help aligned with the artifact limit contract",
  async (command) => {
    const { stdout, exitCode } = await serve(createCli({}), [
      command,
      "--help",
    ]);
    expect(exitCode).toBe(0);
    expect(optionLine(stdout, "--artifact-limits")).toContain(
      artifactInventoryInputSchema.shape.artifact_limits.description,
    );
  },
);

it("shows capture help even when the decoder heap setting is invalid", async () => {
  const cli = createCli({
    REA_LOG_LEVEL: "silent",
    REA_CAPTURE_DECODER_OLD_GENERATION_MIB: "7",
  });
  const { stdout, exitCode } = await serve(cli, [
    "inspect-web-network-capture",
    "--help",
  ]);
  expect(exitCode).toBe(0);
  expect(stdout).toContain("inspect-web-network-capture");
});

it("explains standalone Evidence import in command help", async () => {
  const { stdout, exitCode } = await serve(createCli({}), [
    "evidence-import",
    "--help",
  ]);
  expect(exitCode).toBe(0);
  const help = stdout.replace(/\s+/gu, " ");
  expect(help).toMatch(/validat.*bundle/iu);
  expect(help).toMatch(/unknown revisions/iu);
  expect(help).toMatch(/does not retain.*mcp session/iu);
});

describe("CLI help default annotations", () => {
  it("states each schema-owned option default exactly once", async () => {
    const cli = createCli({});
    const repeated: string[] = [];
    for (const { command, options } of singleDefaultOptions) {
      const { stdout, exitCode } = await serve(cli, [command, "--help"]);
      expect(exitCode, command).toBe(0);
      for (const option of options) {
        const line = optionLine(stdout, option);
        if (line === undefined) {
          repeated.push(`${command} ${option}: option line missing`);
          continue;
        }
        const statements = line.match(/default/giu)?.length ?? 0;
        if (statements !== 1)
          repeated.push(
            `${command} ${option}: ${statements} default statements`,
          );
      }
    }
    expect(repeated).toEqual([]);
  });
});

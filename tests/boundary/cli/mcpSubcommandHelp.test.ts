import { expect, it } from "vitest";

import { createCommandCli } from "../../support/cli/commandCli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const run = (...arguments_: string[]) =>
  serveInProcessCli(createCommandCli(), arguments_);

it.each(["--help", "-h"])(
  "shows mcp group help for an unknown subcommand with %s",
  async (help) => {
    for (const subcommand of ["bogus", "ad"]) {
      const result = await run("mcp", subcommand, help);
      expect(result.exitCode, subcommand).toBe(0);
      expect(result.stdout, subcommand).toContain("Usage: rea mcp <command>");
      expect(result.stdout, subcommand).toContain("add");
      expect(result.stdout, subcommand).toContain("doctor");
      expect(result.stdout, subcommand).not.toContain("COMMAND_NOT_FOUND");
    }
  },
);

it("lets help win over an invalid output selection", async () => {
  for (const help of ["--help", "-h"]) {
    const result = await run(
      "mcp",
      "bogus",
      help,
      "--format",
      "invalid",
      "--json",
    );
    expect(result.exitCode, help).toBe(0);
    expect(result.stdout, help).toContain("Usage: rea mcp <command>");
  }
});

it("keeps mcp doctor help and rejects an unknown subcommand without help", async () => {
  const doctor = await run("mcp", "doctor", "--help");
  expect(doctor.exitCode).toBe(0);
  expect(doctor.stdout).toContain("Usage: rea mcp doctor");

  for (const extra of [[], ["--json"]]) {
    const unknown = await run("mcp", "bogus", ...extra);
    expect(unknown.exitCode, extra.join(" ")).toBe(1);
    expect(unknown.stdout, extra.join(" ")).toContain("COMMAND_NOT_FOUND");
  }
});

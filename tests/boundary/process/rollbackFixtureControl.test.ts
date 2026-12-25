import { expect, it, vi } from "vitest";

import { runRollbackFixtureControl } from "../../../scripts/lib/rollback-fixture-control.mjs";

const buildProbe = vi.hoisted(() => ({
  output: "" as string | null,
  timesOut: false,
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  version: () => buildProbe.output,
}));

vi.mock("../../../scripts/lib/verify-commands.mjs", async () => {
  const { createVerifierCommands } =
    await import("../../../scripts/lib/verifier-command-owner.mjs");
  return {
    createVerifierCommands: async (
      ...args: Parameters<typeof createVerifierCommands>
    ) => {
      const commands = await createVerifierCommands(...args);
      const exec = commands.exec.bind(commands);
      vi.spyOn(commands, "exec").mockImplementation(
        async (command, arguments_, options) => {
          if (command === "/usr/bin/sw_vers") {
            expect(arguments_).toEqual(["-buildVersion"]);
            if (buildProbe.timesOut) {
              const probe = exec(
                process.execPath,
                ["--eval", "process.stdin.resume()"],
                { ...options, stdin: "pipe", timeout: 800 },
              );
              await expect(probe).rejects.toMatchObject({
                reason: "timeout",
                cleanupFailure: null,
              });
              return probe;
            }
            if (buildProbe.output === null)
              return exec(
                process.execPath,
                ["--eval", "process.exitCode = 17"],
                options,
              );
            return { stdout: buildProbe.output, stderr: "" };
          }
          return exec(command, arguments_, options);
        },
      );
      return commands;
    },
  };
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([
  {
    probe: "valid build",
    output: "build-123",
    build: "build-123",
    passed: true,
  },
  { probe: "blank build", output: " \t\n", build: null, passed: false },
  ...(process.platform === "darwin"
    ? [
        { probe: "nonzero exit", output: null, build: null, passed: false },
        {
          probe: "timeout",
          output: null,
          build: null,
          passed: false,
          timesOut: true,
        },
      ]
    : []),
])(
  "records cleanup when the OS build probe reports $probe",
  async ({ output, build, passed, timesOut }) => {
    buildProbe.output = output;
    buildProbe.timesOut = timesOut ?? false;

    const report = await runRollbackFixtureControl();

    expect(report.checks).toEqual({
      before_cleanup: {
        file: { state: "present" },
        process: { state: "present" },
      },
      after_cleanup: {
        file: { state: "absent" },
        process: { state: "absent" },
      },
    });
    expect(report.os.build).toEqual({
      source: process.platform === "darwin" ? "sw_vers" : "kernel_version",
      value: build,
    });
    expect(report.unknowns.includes("os_build")).toBe(build === null);
    expect(report.passed).toBe(passed);
  },
);

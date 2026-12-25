import { expect, it, vi } from "vitest";

import { runRollbackFixtureControl } from "../../../scripts/lib/rollback-fixture-control.mjs";

const buildOutput = vi.hoisted(() => ({ value: "" }));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  version: () => buildOutput.value,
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
        (command, arguments_, options) => {
          if (command === "/usr/bin/sw_vers") {
            expect(arguments_).toEqual(["-buildVersion"]);
            return Promise.resolve({ stdout: buildOutput.value, stderr: "" });
          }
          return exec(command, arguments_, options);
        },
      );
      return commands;
    },
  };
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([
  { output: "build-123", build: "build-123", passed: true },
  { output: " \t\n", build: null, passed: false },
])(
  "requires observed OS build identity for a passing rollback manifest ($passed)",
  async ({ output, build, passed }) => {
    buildOutput.value = output;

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

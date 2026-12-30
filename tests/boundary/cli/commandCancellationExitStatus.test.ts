import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import {
  CommandCancellationScope,
  withCommandCancellation,
} from "../../../src/cli/commandCancellation.js";
import { cancelledBy } from "../../../src/domain/analysisErrorCore.js";
import { err } from "../../../src/domain/result.js";
import { CliOutcome, cliOutcomeFromResult } from "../../../src/cliLogging.js";

const exitStatuses = { SIGINT: 130, SIGTERM: 143, SIGBREAK: 149 } as const;

const observed = async (
  signal: keyof typeof exitStatuses | undefined,
  format = "throw",
) => {
  const cli = createCommandCli();
  const before = process.exitCode;
  const existing = signal === undefined ? [] : process.listeners(signal);
  let output = "";
  let reason: string | undefined;
  registerCliCommand(cli, "cancel-probe", {
    run: () =>
      withCommandCancellation(async (abort) => {
        if (signal === undefined) throw new Error("ordinary command failure");
        const installed = process
          .listeners(signal)
          .filter((fn) => !existing.includes(fn));
        expect(installed).toHaveLength(1);
        Reflect.apply(installed[0]!, process, [signal]);
        expect(abort.aborted).toBe(true);
        reason = (abort.reason as Error).message;
        if (format === "different")
          throw new Error("unrelated command failure after signal");
        if (format !== "throw")
          return cliOutcomeFromResult(
            err(cancelledBy("inspect_evidence_bundle", abort)),
          );
        abort.throwIfAborted();
        return new CliOutcome({ unexpected: true });
      }),
  });
  try {
    process.exitCode = undefined;
    await cli.serve(
      [
        "cancel-probe",
        ...(format === "csv"
          ? [
              "--format",
              "csv",
              "--full-output",
              "--filter-output",
              "rows",
              "--columns",
              "name",
            ]
          : ["--json"]),
      ],
      {
        env: {},
        stdout: (text) => {
          output += text;
        },
      },
    );
    if (signal !== undefined)
      expect(process.listeners(signal)).toEqual(existing);
    return { code: process.exitCode, output, reason };
  } finally {
    process.exitCode = before;
  }
};

it("uses exit 1 for an ordinary command failure", async () => {
  const result = await observed(undefined);
  expect(result.code).toBe(1);
  expect(result.output).toContain("ordinary command failure");
});

it.each(
  (["SIGINT", "SIGTERM", "SIGBREAK"] as const).flatMap((signal) =>
    ["throw", "json", "csv", "different"].map((format) => ({ signal, format })),
  ),
)(
  "retains the right status for $signal in $format",
  async ({ signal, format }) => {
    const result = await observed(signal, format);
    expect(result.reason).toContain(signal);
    const expected = format === "different" ? 1 : exitStatuses[signal];
    const document = JSON.parse(result.output);
    if (format === "csv" || format === "json")
      expect(document.error?.code ?? document.code).toBe("cancelled");
    else
      expect(result.output).toContain(
        format === "different" ? "unrelated command failure" : signal,
      );
    expect(result.code).toBe(expected);
  },
);

it("keeps the first signal and publishes its status after cleanup", () => {
  const host = Object.assign(new EventEmitter(), {
    exitCode: undefined as number | undefined,
  });
  const scope = new CommandCancellationScope(host);

  host.emit("SIGBREAK");
  host.emit("SIGINT");
  expect(scope.signal.reason.message).toContain("SIGBREAK");
  expect(scope.exitStatus).toBe(149);
  expect(host.exitCode).toBeUndefined();

  scope.finish();
  expect(host.exitCode).toBe(149);

  scope.close();
  expect(host.eventNames()).toEqual([]);
});

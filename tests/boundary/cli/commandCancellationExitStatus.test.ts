import { expect, it, vi } from "vitest";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import {
  type CommandCancellationHost,
  withCommandCancellation,
} from "../../../src/cli/commandCancellation.js";
import { cancelledBy } from "../../../src/domain/analysisErrorCore.js";
import { err } from "../../../src/domain/result.js";
import { CliOutcome, cliOutcomeFromResult } from "../../../src/cliLogging.js";

const observed = async (
  signal: "SIGINT" | "SIGTERM" | undefined,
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
  (["SIGINT", "SIGTERM"] as const).flatMap((signal) =>
    ["throw", "json", "csv", "different"].map((format) => ({ signal, format })),
  ),
)(
  "retains the right status for $signal in $format",
  async ({ signal, format }) => {
    const result = await observed(signal, format);
    expect(result.reason).toContain(signal);
    const expected =
      format === "different" ? 1 : signal === "SIGINT" ? 130 : 143;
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

it.each(["SIGINT", "SIGTERM", "SIGBREAK"] as const)(
  "unregisters the %s listener and sets the cancel status once",
  async (signal) => {
    const listeners = new Map<string, Set<() => void>>();
    const host: CommandCancellationHost = {
      on: vi.fn((event, listener) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
      }),
      off: vi.fn((event, listener) => {
        listeners.get(event)?.delete(listener);
      }),
    };

    const run = withCommandCancellation(async (abort) => {
      expect(listeners.get(signal)?.size).toBe(1);
      listeners.get(signal)?.values().next().value?.();
      listeners.get(signal)?.values().next().value?.();
      expect(abort.aborted).toBe(true);
      return { value: "cancelled" };
    }, host);

    const outcome = await run;
    expect(host.exitCode).toBe(
      signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 149,
    );
    expect(listeners.get(signal)?.size).toBe(0);
    expect(outcome).toEqual({ value: "cancelled" });
  },
);

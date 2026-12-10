import { expect, it, vi } from "vitest";

import type { FlossStrings } from "../../domain/floss/flossStrings.js";
import { ok } from "../../domain/result.js";
import type { FlossStringsPort } from "../../ports/floss/FlossStringsPort.js";
import { FlossStringsService } from "./FlossStringsService.js";

const SHA = "a".repeat(64);

const report = (path: string): FlossStrings => ({
  artifact: { path, sha256: SHA, bytes: 4 },
  string_types: ["stack", "tight", "decoded"],
  min_length: 4,
  format: null,
  floss: {
    version: "3.1.1",
    imagebase: 0x400000,
    min_length: 4,
    language: null,
    runtime_seconds: 1,
  },
  classes: [
    {
      type: "stack",
      examined: true,
      count: 1,
      listed: 1,
      runtime_seconds: null,
    },
    {
      type: "tight",
      examined: true,
      count: 0,
      listed: 0,
      runtime_seconds: null,
    },
    {
      type: "decoded",
      examined: true,
      count: 0,
      listed: 0,
      runtime_seconds: null,
    },
  ],
  strings: [
    {
      type: "stack",
      string: "kernel32.dll",
      encoding: "ASCII",
      offset: 0x20,
      function: 0x401000,
      program_counter: 0x401050,
      address: null,
      address_type: null,
      decoded_at: null,
      decoding_routine: null,
    },
  ],
  coverage: { status: "complete", strings: 1, listed_strings: 1 },
  limits: {
    max_strings: { value: 2000, source: "default" },
    max_output_bytes: { value: 64 * 1024 * 1024, source: "default" },
    command_timeout_ms: { value: 600_000, source: "default" },
    max_file_bytes: 512 * 1024 * 1024,
  },
  limitations: ["observed"],
});

const provider = (value: FlossStrings) => {
  const inspect = vi.fn<FlossStringsPort["inspect"]>(async () => ok(value));
  const port: FlossStringsPort = {
    identity: { id: "floss.command", name: "FLOSS command", version: null },
    close: async () => {},
    inspect,
  };
  return { port, inspect };
};

const INPUT = { path: "/work/sample.exe" };

it("records only the caller's selections as Evidence parameters", async () => {
  const observed = report(INPUT.path);
  const { port, inspect } = provider({
    ...observed,
    limits: {
      ...observed.limits,
      max_strings: { value: 2000, source: "runtime" },
    },
  });
  const service = new FlossStringsService(port, {}, () => ({
    revision: 1,
    overrides: { "floss.max_strings": 2000 },
  }));
  const result = await service.inspect(INPUT);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.parameters).toEqual(INPUT);
  expect(inspect.mock.calls[0]?.[0].settings.max_strings).toEqual({
    value: 2000,
    source: "runtime",
  });
});

it("refuses a report whose path, classes or coverage differ from the request", async () => {
  const moved = new FlossStringsService(
    provider(report("/work/other.exe")).port,
    {},
  );
  const result = await moved.inspect(INPUT);
  expect(!result.ok && result.error._tag).toBe("AnalysisOutputError");
  const narrowed = await new FlossStringsService(
    provider(report(INPUT.path)).port,
    {},
  ).inspect({ ...INPUT, string_types: ["stack"] });
  expect(!narrowed.ok && narrowed.error._tag).toBe("AnalysisOutputError");
  const observed = report(INPUT.path);
  const hidden = new FlossStringsService(
    provider({
      ...observed,
      classes: observed.classes.map((entry) =>
        entry.type === "decoded" ? { ...entry, examined: false } : entry,
      ),
    }).port,
    {},
  );
  // An unexamined requested class must make coverage partial.
  const wrong = await hidden.inspect(INPUT);
  expect(!wrong.ok && wrong.error._tag).toBe("AnalysisOutputError");
  // Every reported class must be a requested one.
  const extra = await new FlossStringsService(
    provider({
      ...observed,
      classes: [
        {
          type: "static",
          examined: true,
          count: 0,
          listed: 0,
          runtime_seconds: null,
        },
        ...observed.classes,
      ],
    }).port,
    {},
  ).inspect(INPUT);
  expect(!extra.ok && extra.error._tag).toBe("AnalysisOutputError");
});

it("refuses an invalid launch seed before calling the provider", async () => {
  const { port, inspect } = provider(report(INPUT.path));
  const service = new FlossStringsService(port, {
    REA_FLOSS_COMMAND_TIMEOUT_MS: "soon",
  });
  const result = await service.inspect(INPUT);
  expect(!result.ok && result.error._tag).toBe("ConfigurationError");
  expect(inspect).not.toHaveBeenCalled();
});

it("returns cancellation without calling the provider", async () => {
  const { port, inspect } = provider(report(INPUT.path));
  const controller = new AbortController();
  controller.abort();
  const result = await new FlossStringsService(port, {}).inspect(INPUT, {
    signal: controller.signal,
  });
  expect(!result.ok && result.error._tag).toBe("AnalysisCancelledError");
  expect(inspect).not.toHaveBeenCalled();
});

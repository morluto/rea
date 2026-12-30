import { CliOutcome, cliFailureOutcome } from "../../../src/cliLogging.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { cliCommand } from "../../../src/cli/commandRegistry.js";
import {
  createCommandCli,
  commandPayload,
} from "../../support/cli/commandCli.js";

import { expect, it } from "vitest";
import { z } from "zod";

import { decode as decodeToon } from "@toon-format/toon";
import { parse as parseYaml } from "yaml";
import { registerContractCommand } from "../../../src/cli/contractCommand.js";
import {
  cliResultControls,
  withCliResultControls,
} from "../../../src/cli/cliResultControls.js";
import { cliResultControlsIn } from "../../../src/cli/projectCliAnalysisResult.js";
import type { CliInstance } from "../../../src/cli/types.js";
import { AnalysisTimeoutError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { deadlineParameterLimit } from "../../../src/domain/analysisResourceLimits.js";
import {
  analysisParameterLimitSchema,
  analysisResultLimitSchema,
} from "../../../src/domain/analysisSettingDefinitions.js";
import { producerLimitControl } from "../../../src/domain/producerResourceLimits.js";
import { silentLogger } from "../../../src/logger.js";

const partialResult = () => ({
  status: "partial",
  unknowns: [
    {
      dimension: "javascript_analysis",
      limit: deadlineParameterLimit("worker_timeout_ms", 5, 1_000),
    },
  ],
  coverage: {
    limits: [
      producerLimitControl("output_bytes", 4, 8),
      {
        control_kind: "environment",
        environment: "REA_FIXTURE_BYTES",
        parameter: "ignored",
      },
    ],
  },
  unbound: { limit: deadlineParameterLimit("other_timeout_ms", 1, 2) },
  captured: {
    reported: deadlineParameterLimit("max_reply_bytes", 1, 2),
    nested: [{ limit: deadlineParameterLimit("max_reply_bytes", 1, 2) }],
  },
  trailing: undefined,
});

const partialResultSchema = z.strictObject({
  status: z.string(),
  unknowns: z.array(
    z.strictObject({
      dimension: z.string(),
      limit: analysisResultLimitSchema.exactOptional(),
    }),
  ),
  coverage: z.strictObject({
    limits: z.array(
      z.union([
        analysisParameterLimitSchema,
        z.strictObject({
          control_kind: z.literal("environment"),
          environment: z.string(),
          parameter: z.string(),
        }),
      ]),
    ),
  }),
  unbound: z.strictObject({ limit: analysisParameterLimitSchema }),
  captured: z.record(z.string(), z.unknown()),
  trailing: z.undefined().optional(),
});

const binding = {
  operation: "inspect_control_fixture",
  fields: {},
  flags: {
    worker_timeout_ms: "--worker-timeout-ms",
    producer_limits: "--producer-limits",
    max_reply_bytes: "--max-reply-bytes",
  },
};

it("collects each recorded control's flag without changing the result", () => {
  const result = partialResult();
  const before = structuredClone(result);
  expect(cliResultControlsIn(result, partialResultSchema, binding)).toEqual({
    worker_timeout_ms: "--worker-timeout-ms",
    "producer_limits.output_bytes": "--producer-limits",
  });
  expect(result).toEqual(before);
});

it("reads a union value under the option the producer used", () => {
  const limit = deadlineParameterLimit("worker_timeout_ms", 5, 1_000);
  const flagged = { worker_timeout_ms: "--worker-timeout-ms" };
  const overlapping = z.union([
    z.strictObject({ note: z.strictObject({ limit: z.unknown() }) }),
    z.strictObject({
      note: z.strictObject({ limit: analysisParameterLimitSchema }),
    }),
  ]);
  expect(
    cliResultControlsIn({ note: { limit } }, overlapping, binding),
  ).toEqual({});
  const views = z.union([
    z.strictObject({
      kind: z.literal("view"),
      limit: analysisParameterLimitSchema,
    }),
    z.strictObject({ limit: analysisParameterLimitSchema, total: z.number() }),
  ]);
  expect(cliResultControlsIn({ limit, total: 1 }, views, binding)).toEqual(
    flagged,
  );
  expect(cliResultControlsIn({ kind: "view", limit }, views, binding)).toEqual(
    flagged,
  );
  expect(
    cliResultControlsIn({ kind: "other", limit, total: 1 }, views, binding),
  ).toEqual({});
});

it("reads declared controls without inspecting unrelated captured values", () => {
  const limit = deadlineParameterLimit("worker_timeout_ms", 5, 1_000);
  const extra = {
    get count(): number {
      throw new Error("Control collection visited an unrelated captured value");
    },
  };
  const schema = z.strictObject({
    result: z.strictObject({ limit: analysisParameterLimitSchema }),
    extra: z.union([
      z.strictObject({ count: z.literal(1) }),
      z.strictObject({ timestamp: z.string() }),
    ]),
  });
  expect(
    cliResultControlsIn({ result: { limit }, extra }, schema, binding),
  ).toEqual({
    worker_timeout_ms: "--worker-timeout-ms",
  });
});

it("finds a control a recursive schema reaches only past a back-reference", () => {
  const outer: z.ZodType = z.strictObject({
    get inner() {
      return inner;
    },
    control: z.strictObject({ limit: analysisParameterLimitSchema }).optional(),
  });
  const inner: z.ZodType = z.strictObject({
    get outer() {
      return outer.optional();
    },
  });
  const limit = deadlineParameterLimit("worker_timeout_ms", 5, 1_000);
  expect(
    cliResultControlsIn(
      { inner: { outer: { inner: {}, control: { limit } } } },
      outer,
      binding,
    ),
  ).toEqual({ worker_timeout_ms: "--worker-timeout-ms" });
});

const runFixtureCommand = async (outcome: CliOutcome) => {
  const contract = {
    name: "inspect_control_fixture",
    inputSchema: z.strictObject({
      path: z.string(),
      worker_timeout_ms: z.number().int().optional(),
    }),
    outputSchema: partialResultSchema,
  };
  const cli = createCommandCli();
  registerContractCommand(
    cli as unknown as CliInstance,
    silentLogger,
    contract,
    {
      command: "inspect-control-fixture",
      description: "Control fixture",
      positionals: ["path"],
    },
    async () => outcome,
  );
  const command = cliCommand(cli, "inspect-control-fixture")?.definition;
  if (command === undefined) throw new Error("command is not registered");
  const parse = (key: "args" | "options", value: unknown) =>
    command[key]!.parse(value);
  return withCliResultControls(async () => {
    const exitCode = process.exitCode;
    try {
      process.exitCode = 0;
      const output = await commandPayload(command)({
        args: parse("args", { path: "fixture.bin" }),
        options: parse("options", {}),
      });
      return {
        output,
        controls: cliResultControls(),
        exitCode: process.exitCode,
      };
    } finally {
      process.exitCode = exitCode;
    }
  });
};

it.each([undefined, "command", "completedReport"] as const)(
  "keeps recorded partial observations out of control recovery for report data (failure kind %s)",
  async (kind) => {
    const report = {
      code: "recorded",
      details: {
        limit: deadlineParameterLimit("worker_timeout_ms", 5, 1_000),
        partial_observation: {
          ...partialResult(),
          operation: "inspect_control_fixture",
        },
      },
    };
    const result = await runFixtureCommand(
      new CliOutcome(report, kind === undefined ? undefined : { kind }),
    );
    expect(result.exitCode).toBe(kind === undefined ? 0 : 1);
    expect(result.output).toEqual(report);
    expect(result.controls).toBeUndefined();
  },
);

it("keeps controls declared on the report itself when the report failed", async () => {
  const report = partialResult();
  const result = await runFixtureCommand(
    new CliOutcome(report, { kind: "completedReport" }),
  );
  expect(result.exitCode).toBe(1);
  expect(result.controls).toEqual({ worker_timeout_ms: "--worker-timeout-ms" });
  expect(result.output).toEqual(report);
});

it("reads a failure's partial Evidence of the same operation at the declared positions only", async () => {
  const failure = (operation: string) => ({
    ...projectAnalysisError(
      new AnalysisTimeoutError("inspect_control_fixture", 5),
    ),
    details: {
      limit: deadlineParameterLimit("worker_timeout_ms", 5, 1_000),
      partial_observation: { unknowns: partialResult().unknowns, operation },
    },
  });
  const timeout = failure("inspect_control_fixture");
  const same = await runFixtureCommand(cliFailureOutcome(timeout));
  expect(same.exitCode).toBe(1);
  expect(same.output).toEqual({
    ...timeout,
    details: {
      ...timeout.details,
      limit: { ...timeout.details.limit, cli_flag: "--worker-timeout-ms" },
    },
  });
  expect(same.controls).toEqual({ worker_timeout_ms: "--worker-timeout-ms" });
  const other = await runFixtureCommand(
    cliFailureOutcome(failure("inspect_source_step")),
  );
  expect(other.controls).toBeUndefined();
});

const written = async (
  argv: readonly string[],
  cliControls?: Readonly<Record<string, string>>,
): Promise<{ readonly text: string; readonly collected: number }> => {
  const { output, text: readText } = captureResultOutput(["fixture", ...argv]);
  if (output === undefined) throw new Error("Missing output surface");
  let collected = 0;
  const handled = await output.write(partialResult(), {
    command: "fixture",
    duration: "0ms",
    collectCliControls: () => {
      collected += 1;
      return cliControls;
    },
  });
  return {
    text: handled ? readText() : "",
    collected,
  };
};

const cliControls = { worker_timeout_ms: "--worker-timeout-ms" };

it("renders the flags in the full-output envelope, outside the result", async () => {
  const full = await written(
    ["--format", "json", "--full-output"],
    cliControls,
  );
  expect(JSON.parse(full.text)).toEqual({
    ok: true,
    data: partialResult(),
    meta: {
      command: "fixture",
      duration: "0ms",
      cli_controls: cliControls,
    },
  });
  expect(full.collected).toBe(1);
  const bare = await written(["--format", "json"], cliControls);
  expect(JSON.parse(bare.text)).toEqual(partialResult());
  expect(bare.collected).toBe(0);
  expect(
    JSON.parse((await written(["--format", "json", "--full-output"])).text),
  ).toEqual({
    ok: true,
    data: partialResult(),
    meta: { command: "fixture", duration: "0ms" },
  });
});

it.each(["yaml", "toon"] as const)(
  "keeps the requested %s format when the envelope shows the flags",
  async (format) => {
    const { text } = await written(
      ["--format", format, "--full-output"],
      cliControls,
    );
    const decoded = format === "yaml" ? parseYaml(text) : decodeToon(text);
    expect(decoded).toEqual({
      ok: true,
      data: {
        ...partialResult(),
        ...(format === "toon" ? { trailing: null } : {}),
      },
      meta: {
        command: "fixture",
        duration: "0ms",
        cli_controls: cliControls,
      },
    });
  },
);

it.each(["json", "jsonl", "yaml"] as const)(
  "retains collected controls when a %s filter cannot represent the selected array",
  async (format) => {
    const { text, collected } = await written(
      [
        "--format",
        format,
        "--full-output",
        "--filter-output",
        "unknowns[0],unknowns.length",
      ],
      cliControls,
    );
    expect(collected).toBe(1);
    const document = format === "yaml" ? parseYaml(text) : JSON.parse(text);
    const envelope = format === "jsonl" ? document.result : document;
    expect(envelope).toMatchObject({
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(envelope.meta).toEqual({
      command: "fixture",
      duration: "0ms",
      cli_controls: cliControls,
    });
  },
);

it.each([cliControls, undefined])(
  "omits success suggestions when TOON refuses a value with controls %j",
  async (controls) => {
    const { output, text } = captureResultOutput([
      "fixture",
      "--format",
      "toon",
      "--full-output",
    ]);
    if (output === undefined) throw new Error("Missing output surface");
    await output.write(
      { label: "\ud800" },
      {
        command: "fixture",
        duration: "0ms",
        cta: { description: "Next", commands: [{ command: "rea mcp" }] },
        cliControls: controls,
      },
    );
    expect(decodeToon(text())).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "invalid_request" }),
      meta: {
        command: "fixture",
        duration: "0ms",
        ...(controls === undefined ? {} : { cli_controls: controls }),
      },
    });
  },
);

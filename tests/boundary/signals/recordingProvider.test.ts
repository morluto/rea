import { sigrokProducer as fixture } from "../../support/process/sigrokProducer.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { signalDecodersSchema } from "../../../src/domain/signals/signalDecoders.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { runWithAnalysisOperationSnapshot } from "../../../src/domain/analysisOperationSnapshot.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import type { Result } from "../../../src/domain/result.js";
import { it, expect, onTestFinished } from "vitest";
import {
  expectResultError,
  expectResultValue,
} from "../../support/expectResultValue.js";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { SignalRecordingService } from "../../../src/application/signals/SignalRecordingService.js";
import { signalRecordingSchema } from "../../../src/domain/signals/signalRecording.js";
import { analysisErrorRemediationAction } from "../../../src/domain/analysisErrorPresentation.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { registerSignalCommands } from "../../../src/cli/signalCommands.js";
import { silentLogger } from "../../../src/logger.js";

const decodedReport = (result: Result<Evidence, unknown>) =>
  signalRecordingSchema.parse(expectResultValue(result).normalized_result);

const runCli = async (
  service: SignalRecordingService,
  args: readonly string[],
) => {
  const cli = createCommandCli();
  registerSignalCommands(cli, silentLogger, {}, service);
  const served = await serveInProcessCli(cli, [...args, "--format", "json"]);
  return { exitCode: served.exitCode, envelope: JSON.parse(served.stdout) };
};

const callMcp = async (
  service: SignalRecordingService,
  name: string,
  args: Readonly<Record<string, unknown>>,
) => {
  const harness = await createApplicationMcpHarness({
    serverOptions: { environment: {}, signalRecording: service },
  });
  onTestFinished(harness.close);
  return parseMcpToolError(
    await harness.client.callTool({ name, arguments: args }),
  ).error;
};

it("recovers the same recording with caller producer budgets and preserves inherited enforcement", async () => {
  const f = await fixture();
  const refused = await f.service.decode({
    path: f.path,
    decoders: "uart",
    producer_limits: { input_bytes: 1 },
  });
  expect(refused).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError" },
  });
  if (refused.ok) throw new Error("Expected input-budget refusal");
  expect(analysisErrorRemediationAction(refused.error)).toContain(
    "producer_limits.input_bytes",
  );
  const selected = {
    input_bytes: 1024,
    output_bytes: 2048,
    command_timeout_ms: 1000,
    address_space_bytes: 2147483648,
    file_bytes: 2097152,
    cpu_seconds: 45,
  };
  const recovered = await f.service.decode({
    path: f.path,
    decoders: "uart",
    producer_limits: selected,
  });
  if (!recovered.ok) throw recovered.error;
  const report = signalRecordingSchema.parse(recovered.value.normalized_result);
  expect(report.annotations_text).not.toBe("");
  expect(report.selection.producer_limits).toEqual(selected);
  expect(report.limits).toEqual({ ...selected, file_bytes: 1048576 });
  expect(report.resource_limiter.arguments).toContain("--cpu=45:45");
});

it("pages literal output without changing decoder arguments or normalizing text", async () => {
  const f = await fixture("many");
  for (const [options, first, count] of [
    [{}, 1, 50],
    [{ line_offset: 50, line_limit: 30 }, 51, 30],
    [{ line_limit: null }, 1, 90],
    [{ line_offset: 100 }, 101, 0],
  ] as const) {
    const result = await f.service.decode({
      path: f.path,
      decoders: "uart",
      ...options,
    });
    const report = decodedReport(result);
    expect(report.annotations_text).toBe(
      Array.from({ length: count }, (_, i) => `line ${first + i}\r\n`).join(""),
    );
    expect(report.output_window.total_lines).toBe(90);
    expect(report.output_window.returned_lines).toBe(count);
    expect(report.tool.arguments).toEqual([
      "--dont-scan",
      `--input-file=./${basename(f.path)}`,
      "--protocol-decoders=uart",
      "--protocol-decoder-samplenum",
    ]);
  }
});

it("decodes an immutable copy, preserves options and warnings, and releases its directory", async () => {
  const f = await fixture();
  const result = await f.service.decode({
    path: f.path,
    decoders: "uart:rx=RX:baudrate=9600",
    annotations: "uart=rx-data",
  });
  const report = decodedReport(result);
  expect(report.annotations_text).toBe("10-20 uart-1: 42\n");
  expect(report.diagnostics).toBe("producer warning\n");
  expect(report.tool.version_diagnostics).toBe("version warning\n");
  expect(report.selection.input_format).toBeNull();
  expect(report.tool.arguments).toEqual([
    "--dont-scan",
    "--input-file=./recorded bytes.vcd",
    "--protocol-decoders=uart:rx=RX:baudrate=9600",
    "--protocol-decoder-samplenum",
    "--protocol-decoder-annotations=uart=rx-data",
  ]);
  expect((await readdir(f.directory)).sort()).toEqual([
    "producer.mjs",
    "recorded bytes.vcd",
  ]);
});

it.each(["capture.csv", ".capture.csv", ".csv"])(
  "preserves the CSV filename hint from %s through the private copy",
  async (recordingName) => {
    const f = await fixture("csv-autodetect", false, recordingName);
    const result = await f.service.decode({
      path: f.path,
      decoders: "spi:clk=CLK:mosi=MOSI",
    });
    const report = decodedReport(result);
    expect(report.selection).toMatchObject({
      path: f.path,
      input_format: null,
    });
    expect(report.tool.arguments).toEqual([
      "--dont-scan",
      `--input-file=./${recordingName}`,
      "--protocol-decoders=spi:clk=CLK:mosi=MOSI",
      "--protocol-decoder-samplenum",
    ]);
  },
);

it("stages a long source basename without expanding it before decoding", async () => {
  const recordingName = `a.${"x".repeat(246)}`;
  expect(Buffer.byteLength(recordingName)).toBe(248);
  const f = await fixture("long-basename", false, recordingName);
  const result = await f.service.decode({
    path: f.path,
    decoders: "uart",
    input_format: "vcd",
  });
  const report = decodedReport(result);
  expect(report.artifact.path).toBe(f.path);
  expect(report.selection.input_format).toBe("vcd");
  expect(report.annotations_text).toBe("10-20 uart-1: 42\n");
  expect(report.tool.arguments).toContain(`--input-file=./${recordingName}`);
  expect(f.calls()).toBe(4);
  expect(await f.workspaces()).toEqual([]);
});

it.each([
  ["control.vcd", null],
  ["control.vcd", "vcd"],
  ["-", null],
  ["-", "vcd"],
] as const)(
  "opens the complete private recording for %s rather than stdin with input_format=%s",
  async (recordingName, inputFormat) => {
    const f = await fixture("input-operand", false, recordingName);
    const source = await readFile(f.path);
    const result = await f.service.decode({
      path: f.path,
      decoders: "uart",
      input_format: inputFormat,
    });
    const report = decodedReport(result);
    expect(report.artifact).toEqual({
      path: f.path,
      bytes: source.length,
      sha256: createHash("sha256").update(source).digest("hex"),
    });
    expect(report.selection).toMatchObject({
      path: f.path,
      input_format: inputFormat,
    });
    expect(report.annotations_text).toBe(`${source.toString("hex")}\n`);
    expect(report.tool.arguments).toContain(`--input-file=./${recordingName}`);
    expect(report.tool.arguments).not.toContain("--input-file=-");
    expect(Buffer.compare(await readFile(f.path), source)).toBe(0);
    expect((await readdir(f.directory)).sort()).toEqual(
      [recordingName, "producer.mjs"].sort(),
    );
  },
);

it("reports a refused annotation class as invalid caller input", async () => {
  const refusal =
    "Annotation 'nosuchclass' not found for protocol decoder 'uart'.";
  const f = await fixture("unknown-annotation");
  const error = expectResultError(
    await f.service.decode({
      path: f.path,
      decoders: "uart",
      annotations: "uart=rx-data:nosuchclass",
    }),
  );
  expect(error._tag).toBe("AnalysisInputError");
  expect(projectAnalysisError(error)).toMatchObject({
    code: "invalid_request",
    message: expect.stringContaining("inspect_signal_decoders"),
    details: {
      issues: [
        {
          path: ["annotations"],
          reason: "invalid_value",
          message: expect.stringContaining(refusal),
        },
      ],
      captured_output: {
        exit_code: 1,
        stderr: expect.stringContaining(refusal),
      },
    },
  });
  expect(error.cleanupIncomplete).toBe(false);
  expect(await f.workspaces()).toEqual([]);
});

it("reports an unknown input format through CLI and MCP without successful fallback Evidence", async () => {
  const f = await fixture("unknown-input-format");
  const refusal = "Error: unknown input module 'missingformat'.";
  const issueMessage = `sigrok-cli rejected the input_format selector: ${refusal} Use a supported sigrok input format name, or omit input_format to let sigrok-cli autodetect the recording.`;
  const rejection = {
    code: "invalid_request",
    message: expect.stringContaining(issueMessage),
    details: {
      issues: [
        {
          path: ["input_format"],
          reason: "invalid_value",
          message: expect.stringContaining(issueMessage),
        },
      ],
      captured_output: {
        exit_code: 1,
        stdout: "",
        stderr: expect.stringContaining(refusal),
      },
    },
  };
  const error = await callMcp(f.service, "decode_signal_recording", {
    path: f.path,
    decoders: "uart",
    input_format: "missingformat",
  });
  expect(error).toMatchObject({ ...rejection, category: "invalid_input" });
  const { exitCode, envelope } = await runCli(f.service, [
    "decode-signal-recording",
    f.path,
    "--decoders",
    "uart",
    "--input_format",
    "missingformat",
  ]);
  expect(exitCode).toBe(1);
  expect(envelope).not.toHaveProperty("evidence_id");
  expect(envelope).toMatchObject(rejection);
  for (const reported of [error, envelope])
    expect(JSON.stringify(reported)).not.toContain(
      "fixture: selected input format was not forwarded",
    );
  expect(f.calls()).toBe(8);
  expect(await f.workspaces()).toEqual([]);
});

it.each(["vcd:downsample=2", null])(
  "retains an unrelated input-option warning with selection %s",
  async (inputFormat) => {
    const f = await fixture("other-input-option-warning");
    const result = await f.service.decode({
      path: f.path,
      decoders: "uart",
      input_format: inputFormat,
    });
    const report = decodedReport(result);
    expect(report.selection.input_format).toBe(inputFormat);
    expect(report.annotations_text).toBe("10-20 uart-1: 42\n");
    expect(report.diagnostics).toBe("Unknown keyword: down_sample.\n");
    if (inputFormat !== null)
      expect(report.tool.arguments).toContain(`--input-format=${inputFormat}`);
    else
      expect(
        report.tool.arguments.some((argument) =>
          argument.startsWith("--input-format="),
        ),
      ).toBe(false);
  },
);

it("projects sigrok's zero-exit channel refusal through CLI and MCP with partial output", async () => {
  const decoders = "uart:rx=NONEXISTENT:baudrate=9600";
  const refusal = 'No channel with name "NONEXISTENT" found.';
  const f = await fixture("unknown-channel");
  const message = expect.stringContaining(
    `sigrok-cli rejected the decoders selector: ${refusal}`,
  );
  const rejection = {
    code: "invalid_request",
    message,
    details: {
      issues: [{ path: ["decoders"], reason: "invalid_value", message }],
      captured_output: {
        exit_code: 0,
        stdout: "1000-1105 uart-1: Start bit\n",
        stderr: expect.stringContaining(refusal),
      },
    },
  };
  expect(
    await callMcp(f.service, "decode_signal_recording", {
      path: f.path,
      decoders,
    }),
  ).toMatchObject({ ...rejection, category: "invalid_input" });
  expect(
    await runCli(f.service, [
      "decode-signal-recording",
      f.path,
      "--decoders",
      decoders,
    ]),
  ).toMatchObject({ exitCode: 1, envelope: rejection });
});

it.each([
  ["invalid-version-stdout", "configuration", ["stdout"], "decode"],
  ["invalid-version-stderr", "configuration", ["stderr"], "decode"],
  ["invalid-stdout", "producer", ["stdout"], "decode"],
  ["invalid-stderr", "producer", ["stderr"], "decode"],
  ["invalid-catalog-stdout", "producer", ["stdout"], "catalog"],
  ["invalid-help-stdout", "producer", ["stdout"], "help"],
] as const)(
  "returns an unreadable-output error for invalid UTF-8 in %s",
  async (mode, stage, streams, operation) => {
    const f = await fixture(mode);
    const error = expectResultError(
      operation === "decode"
        ? await f.service.decode({ path: f.path, decoders: "uart" })
        : await f.service.inspectDecoders(
            operation === "catalog" ? {} : { decoder: "uart" },
          ),
    );
    expect(error).toBeInstanceOf(AnalysisOutputError);
    expect(error.diagnostics).toEqual({
      stage,
      invalid_utf8_streams: streams,
    });
    expect(error.capturedOutput).toMatchObject({
      stdout: expect.any(String),
      stderr: expect.any(String),
    });
    expect(projectAnalysisError(error)).toMatchObject({
      code: "unreadable_output",
      details: {
        diagnostics: { stage, invalid_utf8_streams: streams },
        captured_output: {
          stdout: expect.any(String),
          stderr: expect.any(String),
        },
      },
    });
    expect(
      `${error.capturedOutput?.stdout}${error.capturedOutput?.stderr}`,
    ).toContain("�");
  },
);

it("keeps a literal replacement character distinct from invalid UTF-8", async () => {
  const f = await fixture("literal-replacement");
  const result = await f.service.decode({ path: f.path, decoders: "uart" });
  expect(decodedReport(result).annotations_text).toBe("10-20 uart-1: �\n");
});

it("reports an unknown decoder ID as the rejected field of each MCP operation", async () => {
  const f = await fixture("unknown-decoder");
  const refusal = "Failed to load protocol decoder nosuchdecoder.";
  for (const [name, args, field, recovery] of [
    [
      "inspect_signal_decoders",
      { decoder: "nosuchdecoder" },
      "decoder",
      "Omit decoder to list installed decoder IDs",
    ],
    [
      "decode_signal_recording",
      { path: f.path, decoders: "nosuchdecoder" },
      "decoders",
      "Use inspect_signal_decoders to list installed decoder IDs",
    ],
  ] as const) {
    const error = await callMcp(f.service, name, args);
    const message = `sigrok-cli rejected the ${field} selector: ${refusal} ${recovery}`;
    expect(error).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringContaining(message),
      recovery: { kind: "inspect_input_contract", operation: name },
      details: {
        operation: name,
        issues: [
          {
            path: [field],
            reason: "invalid_value",
            message: expect.stringContaining(message),
          },
        ],
        captured_output: {
          exit_code: 1,
          stderr: expect.stringContaining(refusal),
        },
      },
    });
  }
  expect(await f.workspaces()).toEqual([]);
});

it("reports an unknown decoder help selection as CLI invalid input", async () => {
  const f = await fixture("unknown-decoder");
  expect(
    await runCli(f.service, [
      "inspect-signal-decoders",
      "--decoder",
      "nosuchdecoder",
    ]),
  ).toMatchObject({
    exitCode: 1,
    envelope: {
      code: "invalid_request",
      message: expect.stringContaining("Omit decoder"),
      details: {
        operation: "inspect_signal_decoders",
        issues: [{ path: ["decoder"], reason: "invalid_value" }],
        captured_output: { exit_code: 1 },
      },
    },
  });
});

it("discovers decoders without reading a recording and retains installation provenance", async () => {
  const f = await fixture();
  for (const [input, expected] of [
    [
      { query: "UART" },
      {
        decoders: [
          { id: "uart", name: "Universal Asynchronous Receiver/Transmitter" },
        ],
        output_window: {
          examined: 2,
          matching: 1,
          returned: 1,
          has_more: false,
        },
      },
    ],
    [
      { decoder: "uart", query: "baud" },
      {
        help_lines: [
          { line_number: 3, text: "- baudrate: Baud rate (default 115200)" },
        ],
        output_window: { unit: "help-lines", examined: 4, matching: 1 },
      },
    ],
  ] as const) {
    const evidence = expectResultValue(await f.service.inspectDecoders(input));
    const report = signalDecodersSchema.parse(evidence.normalized_result);
    expect(report).toMatchObject(expected);
    expect(evidence.operation).toBe("inspect_signal_decoders");
    expect(report.tool.version_diagnostics).toBe("version warning\n");
    expect(report.tool.arguments).toContain("--dont-scan");
    expect(
      report.tool.arguments.some((arg) => arg.startsWith("--input-file")),
    ).toBe(false);
  }
  expect(await f.workspaces()).toEqual([]);
});

it.each(["bad-version", "nonzero", "overflow", "wait", "oversized-tool"])(
  "preserves discovery failure diagnostics: %s",
  async (mode) => {
    const f = await fixture(mode);
    const error = expectResultError(
      await f.service.inspectDecoders({}, { signal: f.controller.signal }),
    );
    expect(error).toMatchObject({
      operation: "inspect_signal_decoders",
    });
    if (mode === "bad-version")
      expect(error.capturedOutput).toMatchObject({
        stdout: "sigrok-cli 0.7.1\n",
        stderr: "version warning\n",
      });
    if (mode === "overflow") {
      expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
      if (!(error instanceof AnalysisResourceConstraintError))
        throw new Error("Expected command-output allowance refusal");
      expect(error).toMatchObject({
        resource: "memory",
        reportedLimits: { output_bytes: 4194304 },
        retryable: false,
      });
      expect(projectAnalysisError(error).details?.limit).toMatchObject({
        setting: "producer.output_bytes",
        parameter: "producer_limits.output_bytes",
        effective_value: 4194304,
        source: "default",
        update_mode: "runtime",
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
      });
      expect(projectAnalysisError(error).details?.refusal).toMatchObject({
        kind: "adjustable_budget",
        control: "producer_limits.output_bytes",
        setting: "producer.output_bytes",
        effective_value: 4194304,
        source: "default",
      });
    }
  },
);

it("applies a runtime producer.output_bytes override below the per-call field", async () => {
  const f = await fixture("overflow");
  const snapshot = (value: number) => ({
    revision: 1,
    overrides: { "producer.output_bytes": value },
  });
  const lowered = expectResultError(
    await runWithAnalysisOperationSnapshot(snapshot(1024), () =>
      f.service.inspectDecoders({}),
    ),
  );
  expect(projectAnalysisError(lowered).details?.limit).toMatchObject({
    setting: "producer.output_bytes",
    effective_value: 1024,
    source: "runtime",
  });
  const raised = expectResultError(
    await runWithAnalysisOperationSnapshot(snapshot(8 * 1024 * 1024), () =>
      f.service.inspectDecoders({}),
    ),
  );
  expect(raised).toBeInstanceOf(AnalysisOutputError);
  expect(raised.capturedOutput?.stdout).toHaveLength(5 * 1024 * 1024);
  const request = await runWithAnalysisOperationSnapshot(
    snapshot(8 * 1024 * 1024),
    () =>
      f.service.inspectDecoders({ producer_limits: { output_bytes: 2048 } }),
  );
  if (request.ok) throw new Error("Expected the per-call output refusal");
  expect(projectAnalysisError(request.error).details?.limit).toMatchObject({
    setting: "producer.output_bytes",
    effective_value: 2048,
    source: "request",
    update_mode: "parameter",
  });
  await f.service.close();
});

it("seeds producer.output_bytes from REA_PRODUCER_OUTPUT_BYTES and refuses an invalid seed until a runtime value repairs it", async () => {
  const seeded = await fixture("overflow", false, undefined, {
    REA_PRODUCER_OUTPUT_BYTES: "1024",
  });
  const refused = expectResultError(await seeded.service.inspectDecoders({}));
  expect(projectAnalysisError(refused).details?.limit).toMatchObject({
    setting: "producer.output_bytes",
    effective_value: 1024,
    source: "setting",
  });
  await seeded.service.close();

  const invalid = await fixture("overflow", false, undefined, {
    REA_PRODUCER_OUTPUT_BYTES: "0",
  });
  const rejected = expectResultError(await invalid.service.inspectDecoders({}));
  expect(rejected).toMatchObject({ _tag: "ConfigurationError" });
  const repaired = expectResultError(
    await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "producer.output_bytes": 2048 } },
      () => invalid.service.inspectDecoders({}),
    ),
  );
  expect(projectAnalysisError(repaired).details?.limit).toMatchObject({
    effective_value: 2048,
    source: "runtime",
  });
  const reset = expectResultError(await invalid.service.inspectDecoders({}));
  expect(reset).toMatchObject({ _tag: "ConfigurationError" });
  await invalid.service.close();
});

it("pages help output longer than one page record budget instead of refusing it", async () => {
  const f = await fixture("long-help");
  const result = await f.service.inspectDecoders({
    decoder: "uart",
    limit: null,
  });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    output_window: {
      unit: "help-lines",
      examined: 65540,
      returned: 65536,
      has_more: true,
      record_budget_reached: true,
    },
  });
  await f.service.close();
});

it("rejects ambiguous decoder selectors before launch and retains malformed help output", async () => {
  const f = await fixture();
  for (const decoder of ["uart:baudrate=1", "uart,spi", "uart\0"]) {
    expect(await f.service.inspectDecoders({ decoder })).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
  }
  expect(f.calls()).toBe(0);
  expect(await f.service.inspectDecoders({ decoder: "spi" })).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisOutputError",
      capturedOutput: { stdout: expect.stringContaining("ID: uart") },
    },
  });
});

it("classifies completed nonzero version probes as configuration failures for both signal operations", async () => {
  const f = await fixture("nonzero-version");
  for (const task of [
    () => f.service.decode({ path: f.path, decoders: "uart" }),
    () => f.service.inspectDecoders({}),
  ]) {
    const error = expectResultError(await task());
    expect(projectAnalysisError(error)).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringContaining("REA_SIGROK_COMMAND"),
      details: {
        captured_output: {
          exit_code: 1,
          stdout: expect.stringContaining("sigrok-cli 0.7.2"),
          stderr: "version warning\n",
        },
      },
    });
  }
  expect(f.calls()).toBe(6);
});

it("does not blame sigrok-cli alone when the limiter fails the version probe", async () => {
  const f = await fixture("limiter-refused");
  for (const [operation, task] of [
    [
      "decode_signal_recording",
      () => f.service.decode({ path: f.path, decoders: "uart" }),
    ],
    ["inspect_signal_decoders", () => f.service.inspectDecoders({})],
  ] as const) {
    const error = expectResultError(await task());
    expect(error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      providerId: "sigrok-recording",
      operation,
    });
    expect(projectAnalysisError(error)).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "sigrok-recording",
        operation,
        diagnostics: { version_probe_status_owner: "limiter-or-tool" },
        captured_output: {
          exit_code: 1,
          stdout: "",
          stderr: "prlimit: failed to execute sigrok-cli\n",
        },
      },
    });
  }
  expect(f.calls()).toBe(6);
});

it("refuses a limiter that is not util-linux prlimit before running sigrok-cli", async () => {
  const f = await fixture("foreign-limiter");
  for (const result of [
    await f.service.decode({ path: f.path, decoders: "uart" }),
    await f.service.inspectDecoders({}),
  ]) {
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        diagnostics: { configuration_key: "REA_SIGROK_PRLIMIT_COMMAND" },
        capturedOutput: { stdout: "prlimit (fixture) 1.0\n" },
      },
    });
    if (result.ok) throw new Error("Expected limiter refusal");
    expect(result.error.message).toContain(
      "Cannot establish the selected Linux resource limiter before running sigrok-cli.",
    );
  }
  expect(f.calls()).toBe(2);
});

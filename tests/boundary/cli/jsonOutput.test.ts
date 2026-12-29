import {
  captureOutput,
  captureResultOutput,
  failingDestination,
} from "../../support/cli/capturedOutput.js";
import {
  cliCommandForOperation,
  cliCommands,
  registerCliCommand,
} from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { constants } from "node:buffer";
import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";

import { estimateTokenCount } from "tokenx";
import { parse as parseYaml } from "yaml";
import { describe, expect, it, onTestFinished } from "vitest";

import { writeJsonOutput } from "../../../src/cli/jsonOutput.js";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import {
  CliOutcome,
  CliAnalysisFailure,
  cliAnalysisFailure,
  cliOutcomeFromResult,
  logCliCommand,
  cliFailureOutcome,
} from "../../../src/cliLogging.js";
import { z } from "zod";
import { registerContractCommand } from "../../../src/cli/contractCommand.js";
import { publishCliEvidenceOutcome } from "../../../src/cli/analysisEvidenceDelivery.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { MANAGED_TOOL_CONTRACTS } from "../../../src/contracts/managed/managedToolContracts.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { deadlineParameterLimit } from "../../../src/domain/analysisResourceLimits.js";
import { analysisParameterLimitSchema } from "../../../src/domain/analysisSettingDefinitions.js";
import { silentLogger } from "../../../src/logger.js";

const missingArtifact = {
  code: "target_unavailable",
  category: "unavailable",
  message: "The selected artifact is missing.",
  retryable: false,
  remediation: { action: "Check that the path exists." },
  details: { source: "artifact-open" },
} as const;

const registerDeliveryFailure = (
  cli: ReturnType<typeof createCommandCli>,
  operation: "inspect_managed_artifact" | "inspect_managed_members",
  outcome: CliOutcome<JsonValue>,
) =>
  registerContractCommand(
    cli,
    silentLogger,
    contractNamed(MANAGED_TOOL_CONTRACTS, operation),
    {
      description: "Inspect a managed fixture",
      sessionTarget: { description: "Fixture path" },
      omit: { path: "Selected as the first argument" },
      evidenceDelivery: true,
    },
    async (
      _input,
      { delivery, sessionTarget, signal, operation: selected },
    ) => {
      if (!delivery || sessionTarget === undefined)
        throw new Error("Missing fixture delivery");
      expect(selected).toBe(operation);
      expect(sessionTarget).toBe(
        operation === "inspect_managed_members" ? "fixture.dll" : "missing.dll",
      );
      return publishCliEvidenceOutcome(outcome, {
        operation,
        signal,
        callerInputPath: sessionTarget,
        ...delivery,
      });
    },
  );

const capturedResultOutput = (argv: readonly string[], missing: string) => {
  const { output, text: readText } = captureResultOutput(argv);
  if (output === undefined) throw new Error(missing);
  return { output, readText };
};

const collect = async (
  value: unknown,
  format: "json" | "jsonl" = "json",
  terminal = true,
): Promise<string> => {
  const chunks: Buffer[] = [];
  const destination = new Writable({
    write(chunk: unknown, _encoding, callback) {
      if (!Buffer.isBuffer(chunk)) {
        callback(new TypeError("Expected a UTF-8 output buffer"));
        return;
      }
      chunks.push(chunk);
      callback();
    },
  });
  if (terminal) Object.defineProperty(destination, "isTTY", { value: true });
  await writeJsonOutput(value, destination, format);
  return Buffer.concat(chunks).toString("utf8");
};

it("waits for pending raw output before exit", async () => {
  const document = JSON.stringify({
    code: "VALIDATION_ERROR",
    message: "x".repeat(8192),
  });
  let complete = false;
  const destination = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      if (chunk.length === 0) {
        callback();
        return;
      }
      setImmediate(() => {
        complete = true;
        callback();
      });
    },
  });
  const output = createCliResultOutput(
    parseCliOutputArguments(["--format", "json"]),
    destination,
  );
  if (output === undefined) throw new Error("Expected valid output controls");
  destination.write(document);
  expect(complete).toBe(false);
  await output.finish();
  expect(complete).toBe(true);
  expect(destination.writableEnded).toBe(false);
});

it("waits for a formatted write even when the host has finished its raw output", async () => {
  const destination = new PassThrough();
  destination.cork();
  const output = createCliResultOutput(
    parseCliOutputArguments(["--format", "json"]),
    destination,
    () => Promise.resolve(),
  );
  if (output === undefined) throw new Error("Expected valid output controls");
  const write = output.write(
    { result: "value" },
    { command: "fixture", duration: "0ms" },
  );
  await new Promise<void>((done) => setImmediate(done));
  expect(destination.writableLength).toBeGreaterThan(0);
  let finished = false;
  const finish = output.finish().then(() => {
    finished = true;
  });
  await new Promise<void>((done) => setImmediate(done));
  const finishedBeforeRelease = finished;
  destination.uncork();
  await Promise.all([write, finish]);
  expect(finishedBeforeRelease).toBe(false);
});

const serveLoggedFixture = async <Value>(
  argv: string[],
  value: Value,
  expectedExitCode?: number,
  isFailure?: (value: Value) => boolean | "completedReport",
) => {
  const { output, readText } = capturedResultOutput(
    argv,
    "Missing JSON output surface",
  );
  const cli = createCommandCli(output);
  registerCliCommand(cli, "fixture", {
    run: () =>
      logCliCommand(silentLogger, "fixture", async () => value, isFailure),
  });
  const previousExitCode = process.exitCode;
  try {
    await cli.serve(argv, { stdout: () => undefined });
    expect(process.exitCode).toBe(expectedExitCode ?? previousExitCode);
  } finally {
    process.exitCode = previousExitCode;
  }
  return readText();
};

describe("incremental CLI JSON", () => {
  it.each([
    1e-7,
    "",
    { empty: [], object: {}, nested: [{ value: null }] },
    { 'quoted"key': '\u0000\b\t\n\f\r\\"', unicode: "雪𝟠\ud800\udfff" },
    { text: `${"x".repeat(8191)}𝟠${"y".repeat(8191)}\ud800` },
  ])("matches native JSON encoding for %j", async (value) => {
    expect(await collect(value)).toBe(`${JSON.stringify(value, null, 2)}\n`);
  });

  it("preserves shared objects without interpreting them as cycles", async () => {
    const shared = { value: "shared" };
    const value = { copies: [shared, shared] };
    expect(await collect(value)).toBe(`${JSON.stringify(value, null, 2)}\n`);
  });

  it("indents JSON only for a terminal and writes piped JSON compactly", async () => {
    const value = { nested: [{ value: null }], text: "雪𝟠" };
    expect(await collect(value, "json", true)).toBe(
      `${JSON.stringify(value, null, 2)}\n`,
    );
    expect(await collect(value, "json", false)).toBe(
      `${JSON.stringify(value)}\n`,
    );
  });

  it("writes compact JSONL records and preserves an empty record set", async () => {
    const value = [{ text: "first\nrecord" }, { text: "雪𝟠" }];
    expect(await collect(value, "jsonl")).toBe(
      `${value.map((item) => JSON.stringify(item)).join("\n")}\n`,
    );
    expect(await collect([], "jsonl")).toBe("");
  });

  it("bounds escaped leaf writes and waits for a slow destination", async () => {
    const leaf = `\u0000雪𝟠`.repeat(32 * 1024);
    const chunks: Buffer[] = [];
    let largestChunk = 0;
    const destination = new Writable({
      highWaterMark: 1,
      write(chunk: unknown, _encoding, callback) {
        if (!Buffer.isBuffer(chunk)) {
          callback(new TypeError("Expected UTF-8 bytes"));
          return;
        }
        largestChunk = Math.max(largestChunk, chunk.length);
        setTimeout(() => {
          chunks.push(chunk);
          callback();
        }, 1);
      },
    });
    Object.defineProperty(destination, "isTTY", { value: true });
    await writeJsonOutput({ leaf }, destination);
    expect(largestChunk).toBeLessThan(Buffer.byteLength(leaf));
    const actual = Buffer.concat(chunks).toString("utf8");
    const expected = `${JSON.stringify({ leaf }, null, 2)}\n`;
    expect(actual.length).toBe(expected.length);
    expect(actual === expected).toBe(true);
    expect(destination.writableEnded).toBe(false);
  });

  it("waits for the final write even when it fits the destination buffer", async () => {
    let completed = false;
    const destination = new Writable({
      write(_chunk, _encoding, callback) {
        setTimeout(() => {
          completed = true;
          callback();
        }, 5);
      },
    });
    await writeJsonOutput({ result: "small" }, destination);
    expect(completed).toBe(true);
  });

  it.each([false, true])(
    "propagates a failed destination (deferred: %s)",
    async (deferred) => {
      const cause = new Error("Fixture destination failed");
      const destination = new Writable({
        write(_chunk, _encoding, callback) {
          if (deferred) setTimeout(() => callback(cause), 5);
          else callback(cause);
        },
      });
      await expect(
        writeJsonOutput({ result: "small" }, destination),
      ).rejects.toBe(cause);
    },
  );

  it("leaves a reusable destination open without adding error listeners", async () => {
    const destination = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const listeners = destination.listenerCount("error");
    await writeJsonOutput({ result: "first" }, destination);
    await writeJsonOutput({ result: "second" }, destination);
    expect(destination.listenerCount("error")).toBe(listeners);
    expect(destination.writableEnded).toBe(false);
  });

  it("rejects a cycle at the serialization boundary", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    await expect(collect(cycle)).rejects.toThrow("circular reference");
  });

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, new Date(0)])(
    "rejects non-JSON input %s",
    async (value) => {
      await expect(collect(value)).rejects.toThrow("ordinary JSON");
    },
  );
});

describe("CLI command output wrapping", () => {
  it("delivers a registered command through the result owner", async () => {
    const { output, readText } = capturedResultOutput(
      ["--format", "json", "--full-output"],
      "Missing structured output surface",
    );

    const cli = createCommandCli(output);
    registerCliCommand(cli, "fixture", {
      run: () => new CliOutcome({ kind: "command-result" }),
    });

    let fallback = "";
    await cli.serve(["fixture", "--format", "json", "--full-output"], {
      stdout: (text) => {
        if (!output.handled) fallback += text;
      },
    });

    expect(output.handled).toBe(true);
    expect(fallback).toBe("");
    expect(JSON.parse(readText())).toMatchObject({
      ok: true,
      data: { kind: "command-result" },
      meta: { command: "fixture" },
    });
  });
});

describe("CLI failure documents", () => {
  it.each([false, true])(
    "builds only the requested failure document (full output %s)",
    async (full) => {
      const { output, readText } = capturedResultOutput(
        ["--format", "json", ...(full ? ["--full-output"] : [])],
        "Missing structured output surface",
      );
      let reads = 0;
      const failure = new CliAnalysisFailure(
        {
          ...missingArtifact,
          get message() {
            reads += 1;
            return missingArtifact.message;
          },
        },
        {
          label: "Analysis failed",
          source: { path: 'missing雪"file.dll', reason: "read-failed" },
        },
      );
      expect(failure.envelopeBytes).toBe(
        Buffer.byteLength(
          JSON.stringify({
            error: "Analysis failed",
            ...missingArtifact,
            input_path: 'missing雪"file.dll',
            input_reason: "read-failed",
          }),
        ) - Buffer.byteLength(JSON.stringify(missingArtifact)),
      );
      expect(reads).toBe(0);
      await output.write(failure, {
        command: "inspect-managed-artifact",
        duration: "0ms",
      });
      await output.finish();
      const document = JSON.parse(readText());
      expect(full ? document.error : document).toEqual(
        full ? failure.failurePayload : failure.value,
      );
      expect(reads).toBe(1);
    },
  );

  it.each(["json", "yaml", "toon", "md"] as const)(
    "places typed analysis failures in the full-output error envelope (%s)",
    async (format) => {
      const source = { path: "missing.dll", reason: "read-failed" } as const;
      const argv = [
        "inspect-managed-artifact",
        "missing.dll",
        "--format",
        format,
        "--full-output",
        "--filter-output",
        "message",
      ];
      const { output, readText } = capturedResultOutput(
        argv,
        "Missing structured output surface",
      );
      const cli = createCommandCli(output);
      registerDeliveryFailure(
        cli,
        "inspect_managed_artifact",
        new CliAnalysisFailure(missingArtifact, {
          label: "Analysis failed",
          source,
        }),
      );
      let fallback = "";
      const previousExitCode = process.exitCode;
      try {
        await cli.serve(argv, {
          stdout: (text) => {
            if (!output.handled) fallback += text;
          },
        });
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previousExitCode;
      }

      const text = readText();
      expect(output.handled).toBe(true);
      expect(fallback).toBe("");
      if (format === "json" || format === "yaml") {
        const document = format === "json" ? JSON.parse(text) : parseYaml(text);
        expect(document).toMatchObject({
          ok: false,
          error: {
            code: missingArtifact.code,
            category: missingArtifact.category,
            message: missingArtifact.message,
            retryable: false,
            remediation: missingArtifact.remediation,
            details: {
              ...missingArtifact.details,
              input_path: source.path,
              input_reason: source.reason,
            },
          },
          meta: { command: "inspect-managed-artifact" },
        });
        expect(() =>
          analysisErrorProjectionSchema.parse(document.error),
        ).not.toThrow();
        expect(document).not.toHaveProperty("data");
      } else {
        expect(text).toContain("false");
        expect(text).toContain(missingArtifact.code);
        expect(text).not.toContain("true");
      }
    },
  );

  it.each([
    {
      name: "custom command failure",
      value: {
        status: "failed",
        message: "Update was not applied.",
        remediation: "Check the package manager, then retry.",
        details: { stage: "install" },
      },
      isFailure: (): boolean => true,
    },
    {
      name: "unhealthy doctor result",
      value: { healthy: false, checks: [{ name: "provider", ok: false }] },
      isFailure: (): "completedReport" => "completedReport",
    },
  ])("preserves $name as a full-output error payload", async (scenario) => {
    const text = await serveLoggedFixture(
      ["fixture", "--json", "--full-output"],
      scenario.value,
      1,
      scenario.isFailure,
    );
    expect(JSON.parse(text)).toMatchObject({
      ok: false,
      error: scenario.value,
    });
  });
});

it.each([
  { flags: ["--json", "--filter-output", "healthy"], expected: "false" },
  {
    flags: ["--json", "--filter-output", "checks[0].name"],
    expected: { checks: [{ name: "provider" }] },
  },
  {
    flags: ["--json", "--filter-output", "checks[0].name", "--token-count"],
    expected: String(estimateTokenCount('{"checks":[{"name":"provider"}]}\n')),
  },
  {
    flags: ["--json", "--full-output", "--filter-output", "healthy"],
    expected: { ok: false, error: false },
  },
  {
    flags: [
      "--json",
      "--full-output",
      "--filter-output",
      "checks[0].name",
      "--token-count",
    ],
    expected: "<60",
  },
  {
    flags: ["--json", "--full-output", "--filter-output", "scope_checks"],
    expected: { ok: false },
  },
  {
    flags: ["--json", "--full-output", "--filter-output", "checks"],
    expected: { ok: false, error: { checks: [{ name: "provider" }] } },
    selectsDetail: true,
  },
])(
  "applies $flags to an unhealthy doctor report and keeps exit 1",
  async ({ flags, expected, selectsDetail }) => {
    const text = (
      await serveLoggedFixture(
        ["fixture", ...flags],
        {
          healthy: false,
          checks: [{ name: "provider", ok: false, detail: "x".repeat(400) }],
        },
        1,
        () => "completedReport",
      )
    ).trim();
    if (selectsDetail !== true) expect(text).not.toContain("x".repeat(400));
    if (expected.toString().startsWith("<"))
      expect(Number(text)).toBeLessThan(Number(String(expected).slice(1)));
    else if (typeof expected === "string") expect(text).toBe(expected);
    else expect(JSON.parse(text)).toMatchObject(expected);
  },
);

describe("full-output token windows", () => {
  it("preserves token-window metadata when truncating a TOON failure", async () => {
    const argv = [
      "inspect-managed-artifact",
      "missing.dll",
      "--format",
      "toon",
      "--full-output",
      "--token-limit",
      "3",
    ];
    const { output, readText } = capturedResultOutput(
      argv,
      "Missing TOON output surface",
    );
    const cli = createCommandCli(output);
    registerDeliveryFailure(
      cli,
      "inspect_managed_artifact",
      cliAnalysisFailure(missingArtifact),
    );
    const previousExitCode = process.exitCode;
    try {
      await cli.serve(argv, { stdout: () => undefined });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
    const text = readText();
    expect(text).toContain("[truncated: showing tokens 0–3 of");
    expect(text).toMatch(/nextOffset:?\s*3/);
    expect(text).toContain("ok: false");
  });
});

describe("logger classification handoff", () => {
  const sourceError = {
    code: "target_unavailable",
    category: "unavailable",
    message: "Source data describes a missing target.",
    retryable: false,
    remediation: { action: "Use the value as source data." },
  } as const;
  it.each([{ healthy: false }, sourceError, { error: sourceError }])(
    "delivers successful command data without reserving failure fields: %j",
    async (value) => {
      const text = await serveLoggedFixture(
        ["fixture", "--json", "--full-output"],
        value,
      );
      expect(JSON.parse(text)).toMatchObject({ ok: true, data: value });
    },
  );

  it.each([true, false])(
    "preserves a contract's typed verdict for identical data (success %s)",
    async (ok) => {
      const argv = ["inspect-fixture", "--json", "--full-output"];
      const { output, readText } = capturedResultOutput(
        argv,
        "Missing fixture output",
      );
      const cli = createCommandCli(output);
      const document = {
        ...sourceError,
        details: {
          partial_observation: {
            operation: "inspect_fixture",
            limit: deadlineParameterLimit("worker_timeout_ms", 5, 1_000),
          },
        },
      };
      registerContractCommand(
        cli,
        silentLogger,
        {
          name: "inspect_fixture",
          inputSchema: z.strictObject({
            worker_timeout_ms: z.number().int().optional(),
          }),
          outputSchema: z.looseObject({
            limit: analysisParameterLimitSchema.optional(),
          }),
        },
        { command: "inspect-fixture", description: "Inspect a fixture" },
        async () =>
          cliOutcomeFromResult(
            ok ? { ok: true, value: document } : { ok: false, error: document },
          ),
      );
      const previous = process.exitCode;
      try {
        process.exitCode = 0;
        await cli.serve(argv, { stdout: () => undefined });
        expect(process.exitCode).toBe(ok ? 0 : 1);
        const envelope = JSON.parse(readText());
        expect(envelope).toMatchObject(
          ok ? { ok: true, data: document } : { ok: false, error: document },
        );
        expect(envelope.meta.cli_controls).toEqual(
          ok ? undefined : { worker_timeout_ms: "--worker-timeout-ms" },
        );
      } finally {
        process.exitCode = previous;
      }
    },
  );

  it("exits nonzero for an explicit failure without a logging wrapper", async () => {
    const argv = ["fixture", "--json", "--full-output"];
    const { output, readText } = capturedResultOutput(
      argv,
      "Missing fixture output",
    );
    const cli = createCommandCli(output);
    registerCliCommand(cli, "fixture", {
      run: () => cliOutcomeFromResult({ ok: false, error: sourceError }),
    });
    const previous = process.exitCode;
    try {
      process.exitCode = 0;
      await cli.serve(argv, { stdout: () => undefined });
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(readText())).toMatchObject({
        ok: false,
        error: sourceError,
      });
    } finally {
      process.exitCode = previous;
    }
  });

  it("honors an explicit success for data containing error-shaped fields", async () => {
    const result = {
      error: sourceError,
      source: "captured-metadata",
    };
    const text = await serveLoggedFixture(
      ["fixture", "--json", "--full-output"],
      result,
      undefined,
      () => false,
    );
    expect(JSON.parse(text)).toMatchObject({
      ok: true,
      data: result,
    });
  });
});

describe("full-output token counts", () => {
  it("counts the full failure payload before applying output filters", async () => {
    const failure = {
      code: "target_unavailable",
      category: "unavailable",
      message: "The selected artifact is missing.",
      retryable: false,
      remediation: { action: "Check that the path exists." },
      details: { source: "artifact-open" },
    } as const;
    const argv = [
      "inspect-managed-artifact",
      "missing.dll",
      "--json",
      "--full-output",
      "--token-count",
      "--filter-output",
      "message",
    ];
    const { output, readText } = capturedResultOutput(
      argv,
      "Missing JSON output surface",
    );
    await output.write(cliFailureOutcome(failure), {
      command: "inspect-managed-artifact",
      duration: "0ms",
    });
    expect(output.handled).toBe(true);
    expect(readText()).toBe(
      `${estimateTokenCount(JSON.stringify({ ok: false, error: failure, meta: { command: "inspect-managed-artifact", duration: "0ms" } }) + "\n")}\n`,
    );
  });
  it("counts the exact emitted JSON representation and selected document", async () => {
    const metadata = { command: "fixture", duration: "0ms" };
    for (const terminal of [false, true]) {
      for (const flags of [
        [],
        ["--full-output"],
        ["--filter-output", "missing"],
        ["--filter-output", "raw_result"],
        ["--format", "jsonl"],
      ]) {
        const argv = ["fixture", "--json", ...flags];
        const render = async (count: boolean) => {
          const { destination, text: readText } = captureOutput();
          Object.defineProperty(destination, "isTTY", { value: terminal });
          const output = createCliResultOutput(
            parseCliOutputArguments([
              ...argv,
              ...(count ? ["--token-count"] : []),
            ]),
            destination,
          );
          if (output === undefined) throw new Error("Missing output surface");
          await output.write(
            { rows: ["hello", "雪😀"], raw_result: null },
            metadata,
          );
          return readText();
        };
        const document = await render(false);
        const expected = flags.includes("jsonl")
          ? document
              .split("\n")
              .filter(Boolean)
              .reduce(
                (total, line) => total + estimateTokenCount(`${line}\n`),
                0,
              )
          : estimateTokenCount(document);
        expect(Number((await render(true)).trim())).toBe(expected);
      }
    }
  });

  it("normalizes exhausted failure window display coordinates", async () => {
    const { output, readText } = capturedResultOutput(
      [
        "fixture",
        "--format",
        "toon",
        "--full-output",
        "--token-offset",
        "100000",
        "--token-limit",
        "3",
      ],
      "Missing output surface",
    );
    await output.write(
      cliFailureOutcome({
        code: "target_unavailable",
        category: "unavailable",
        message: "Missing target",
        retryable: false,
        remediation: { action: "Select an available target." },
      }),
      { command: "fixture", duration: "0ms" },
    );
    const text = readText();
    expect(text).toMatch(/showing tokens (\d+)–\1 of \1/);
    expect(text).not.toContain("nextOffset");
    expect(text).toContain("ok: false");
  });
});

describe("CLI result output surface", () => {
  it("keeps ownership after a failed write so no second document is emitted", async () => {
    const cause = new Error("Fixture destination failed");
    const destination = failingDestination(cause);
    const output = createCliResultOutput(
      parseCliOutputArguments(["--json"]),
      destination,
    );
    if (output === undefined) throw new Error("Missing JSON output surface");
    await expect(
      output.write(
        { result: "small" },
        { command: "fixture", duration: "1ms" },
      ),
    ).rejects.toBe(cause);
    expect(output.handled).toBe(true);
    expect(output.failed).toBe(true);
  });

  it("streams a managed command failure past the string limit and measures its error envelope for token counting", async () => {
    const previous = process.exitCode;
    onTestFinished(() => {
      process.exitCode = previous;
    });
    process.exitCode = 0;
    const leaf = "x".repeat(64 * 1024);
    const count = Math.ceil(constants.MAX_STRING_LENGTH / leaf.length) + 1;
    const value = { methods: Array.from({ length: count }, () => leaf) };
    const expected = createHash("sha256");
    const encodedLeaf = JSON.stringify(leaf);
    const prefix = '{\n  "methods": [\n    ';
    const separator = ",\n    ";
    const suffix = "\n  ]\n}\n";
    expected.update(prefix);
    for (let index = 0; index < count; index += 1) {
      if (index > 0) expected.update(separator);
      expected.update(encodedLeaf);
    }
    expected.update(suffix);
    const expectedCharacters =
      prefix.length +
      count * encodedLeaf.length +
      (count - 1) * separator.length +
      suffix.length;
    expect(expectedCharacters).toBeGreaterThan(constants.MAX_STRING_LENGTH);

    const actual = createHash("sha256");
    let bytes = 0;
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        actual.update(chunk);
        callback();
      },
    });
    Object.defineProperty(destination, "isTTY", { value: true });
    const argv = ["inspect-managed-members", "fixture.dll", "--json"];
    const output = createCliResultOutput(
      parseCliOutputArguments(argv),
      destination,
    );
    if (output === undefined) throw new Error("Missing JSON output surface");
    const cli = createCommandCli(output);
    const outcome = new CliOutcome(value, { kind: "command" });
    registerDeliveryFailure(cli, "inspect_managed_members", outcome);
    let outputExitCode = 0;
    let fallbackBytes = 0;
    await cli.serve(argv, {
      stdout: (text) => {
        if (!output.handled) fallbackBytes += text.length;
      },
      exit: (code) => {
        outputExitCode = code;
      },
    });
    expect(process.exitCode).toBe(1);
    expect(outputExitCode).toBe(0);
    expect(fallbackBytes).toBe(0);
    expect(bytes).toBe(expectedCharacters);
    expect(actual.digest("hex")).toBe(expected.digest("hex"));

    const tokenArgv = [...argv, "--token-count", "--full-output"];
    const { output: tokenOutput, readText: readTokenText } =
      capturedResultOutput(tokenArgv, "Missing token-count output surface");
    const tokenCli = createCommandCli(tokenOutput);
    registerDeliveryFailure(tokenCli, "inspect_managed_members", outcome);
    await tokenCli.serve(tokenArgv, {
      stdout: (text) => {
        if (!tokenOutput.handled) fallbackBytes += text.length;
      },
      exit: (code) => {
        outputExitCode = code;
      },
    });
    expect(outputExitCode).toBe(1);
    expect(fallbackBytes).toBe(0);
    const report = JSON.parse(readTokenText());
    expect(report).toMatchObject({
      ok: false,
      error: {
        code: "resource_constraint",
        remediation: {
          action: expect.stringMatching(
            /completed report or Evidence record.*complete CLI JSON can stream.*Remove --token-count/u,
          ),
        },
        details: {
          refusal: {
            kind: "fixed_ceiling",
            operation: "inspect-managed-members",
            allowance: "The JavaScript runtime single-string length limit",
            allowance_kind: "output",
          },
          reported_limits: {
            formatted_characters:
              count * encodedLeaf.length +
              (count - 1) +
              '{"methods":[]}'.length +
              1 +
              JSON.stringify({ ok: false, error: null, meta: report.meta })
                .length -
              4,
            max_string_characters: constants.MAX_STRING_LENGTH,
          },
        },
      },
      meta: { command: "inspect-managed-members" },
    });
  });
});

describe("streamed CLI filtered selections", () => {
  it.each([
    ["raw_result", "json", "null\n"],
    ["raw_result", "jsonl", "JSONL_BOUNDARY_ERROR"],
    ["nested.value", "json", '{"nested":{"value":null}}\n'],
    ["missing", "json", "{}\n"],
    ["count", "json", "0\n"],
    ["enabled", "json", "false\n"],
  ] as const)(
    "keeps the selected value of --filter-output %s in %s",
    async (filter, format, expected) => {
      const { output, readText } = capturedResultOutput(
        ["--format", format, "--filter-output", filter],
        "Missing JSON output surface",
      );
      await output.write(
        { raw_result: null, nested: { value: null }, count: 0, enabled: false },
        { command: "fixture", duration: "1ms" },
      );
      const text = readText();
      if (expected === "JSONL_BOUNDARY_ERROR")
        expect(JSON.parse(text)).toMatchObject({
          $rea: "jsonl/v1",
          type: "error",
          result: { code: "invalid_request", category: "invalid_input" },
        });
      else expect(text).toBe(expected);
    },
  );
});

it("refreshes the operation lookup after registering another command", () => {
  const cli = createCommandCli();
  registerCliCommand(cli, "existing", { run: () => new CliOutcome(undefined) });
  const commands = cliCommands(cli);
  const lookup = () =>
    cliCommandForOperation("fixture_late_operation", commands, "rea");
  expect(lookup()).toBeUndefined();
  registerCliCommand(
    cli,
    "fixture-late-operation",
    { run: () => new CliOutcome(undefined) },
    {
      operations: [{ name: "fixture_late_operation", flags: {} }],
    },
  );
  expect(lookup()).toBe("rea fixture-late-operation");
});

it("rejects JSON delivery when the output closes without a write acknowledgement", async () => {
  const destination = new Writable({
    write() {
      this.destroy();
    },
  });
  const result = writeJsonOutput({ ok: true }, destination);
  const outcome = await Promise.race([
    result.catch((cause: unknown) => cause),
    new Promise<string>((resolve) => setImmediate(resolve, "pending")),
  ]);
  expect(outcome).toBeInstanceOf(Error);
  expect(destination.listenerCount("error")).toBe(0);
  expect(destination.listenerCount("close")).toBe(0);
});

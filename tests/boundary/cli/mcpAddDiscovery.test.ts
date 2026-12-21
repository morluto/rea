import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { createCli } from "../../../src/cli.js";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

cliTest.for([
  { kind: "report", flags: ["--token-limit", "1"] },
  { kind: "schema", flags: ["--schema", "--token-offset", "0"] },
])(
  "mcp add omits the full $kind for an empty TOON window",
  async ({ flags }, { cli }) => {
    const home = await createTestTempDirectory("rea-mcp-window-");
    const environment = await registrationEnvironment(home);
    const result = await cli.run({
      arguments: [
        "mcp",
        "add",
        "--agent",
        "cursor",
        "--command",
        "node example.js",
        "--format",
        "toon",
        "--filter-output",
        "missing",
        ...flags,
      ],
      cwd: home,
      environment,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  },
);

cliTest(
  "mcp add keeps help and version available with JSON Lines selected",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-jsonl-discovery-");
    const environment = await registrationEnvironment(home);
    for (const flag of ["--help", "-h", "--version"]) {
      const result = await cli.run({
        arguments: ["mcp", "add", "--format=jsonl", flag],
        cwd: home,
        environment,
      });
      expect(result.exitCode, flag).toBe(0);
      if (flag === "--version")
        expect(result.stdout).toMatch(/^\d+\.\d+\.\d+/u);
      else expect(result.stdout).toContain("Usage: rea mcp add");
    }
  },
);

cliTest(
  "mcp add rejects JSON Lines before creating or replacing settings",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-jsonl-");
    const environment = await registrationEnvironment(home);
    const path = join(home, ".cursor", "mcp.json");
    const run = (...flags: string[]) =>
      cli.run({
        arguments: [
          "mcp",
          "add",
          "--agent",
          "cursor",
          "--command",
          "node example.js",
          ...flags,
        ],
        cwd: home,
        environment,
      });
    const rejected = {
      exitCode: 1,
      json: {
        $rea: "jsonl/v1",
        type: "error",
        result: {
          error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
          remediation: { action: expect.stringContaining("--format json") },
        },
      },
    };
    const first = await run("--format=jsonl");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(first).toMatchObject(rejected);
    await mkdir(join(home, ".cursor"), { recursive: true });
    const original = '{"existing":true}\n';
    await writeFile(path, original);
    expect(
      await run("--format", "jsonl", "--filter-output", "clients"),
    ).toMatchObject(rejected);
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(access(path + ".rea.backup")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await run("--schema", "--format=jsonl")).toMatchObject(rejected);
    expect((await run("--help")).stdout).toContain(
      "--format <toon|json|yaml|md>",
    );
    expect(await run("--format=jsonl", "--json")).toMatchObject({
      exitCode: 0,
      json: { ok: true, clients: [{ client: "cursor", status: "configured" }] },
    });
  },
);

cliTest(
  "packaged mcp add advertises named schemas without changing settings",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-discovery-");
    const path = join(home, ".config", "amp", "settings.json");
    const environment = await registrationEnvironment(home);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment,
      });
    const schema = await run([
      "mcp",
      "add",
      "--agent",
      "amp",
      "--schema",
      "--json",
    ]);
    expect(schema.exitCode, schema.stderr).toBe(0);
    const named = z
      .object({
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.record(z.string(), z.unknown()),
      })
      .parse(schema.json);
    expect(named.inputSchema.$schema).toBe(
      "https://json-schema.org/draft/2020-12/schema",
    );
    expect(named.outputSchema.$schema).toBe(
      "https://json-schema.org/draft/2020-12/schema",
    );
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const input = ajv.compile(named.inputSchema);
    const output = ajv.compile(named.outputSchema);
    expect(input({ agent: ["amp"] }), JSON.stringify(input.errors)).toBe(true);
    expect(input({ agent: "amp" })).toBe(false);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    for (const format of ["csv", "tsv"]) {
      const result = await run([
        "mcp",
        "add",
        "--agent",
        "amp",
        "--schema",
        "--format",
        format,
        "--filter-output",
        "clients",
        "--columns",
        "client",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" },
      });
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const invalidFormat = await run([
      "mcp",
      "add",
      "--agent",
      "amp",
      "--format",
      "--schema",
    ]);
    expect(invalidFormat.exitCode).toBe(1);
    expect(invalidFormat.stdout).not.toContain("inputSchema");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(home, ".config", "amp"), { recursive: true });
    const original = '{"existing":true}\n';
    await writeFile(path, original);
    for (const flag of ["--schema", "--version", "--help"]) {
      const result = await run([
        "mcp",
        "add",
        "--agent",
        "amp",
        "--no-global",
        "--timings",
        flag,
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("rea_timings");
      expect(await readFile(path, "utf8")).toBe(original);
    }
    const registered = await run(["mcp", "add", "--agent", "amp", "--json"]);
    expect(registered.exitCode, registered.stderr).toBe(0);
    expect(output(registered.json), JSON.stringify(output.errors)).toBe(true);
    expect(registered.json).toMatchObject({
      ok: true,
      clients: [{ client: "amp", status: "configured" }],
    });
    expect(
      JSON.parse(await readFile(path, "utf8"))["amp.mcpServers"].rea,
    ).toBeDefined();
  },
);

cliTest(
  "mcp add applies output controls to its registration document",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-output-");
    const environment = await registrationEnvironment(home);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment,
      });
    const filtered = await run([
      "mcp",
      "add",
      "--agent",
      "amp",
      "--json",
      "--filter-output",
      "ok",
    ]);
    expect(filtered.exitCode, filtered.stderr).toBe(0);
    expect(filtered.json).toBe(true);
    const schema = await run([
      "mcp",
      "add",
      "--schema",
      "--json",
      "--filter-output",
      "outputSchema.type",
    ]);
    expect(schema.exitCode, schema.stderr).toBe(0);
    expect(schema.json).toEqual({ outputSchema: { type: "object" } });
    const failure = await run([
      "mcp",
      "add",
      "--agent",
      "not-a-client",
      "--json",
      "--filter-output",
      "message",
    ]);
    expect(failure.exitCode).toBe(1);
    expect(failure.json).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.any(String),
      fieldErrors: [{ path: "agent" }],
    });
    const path = join(home, ".config", "amp", "settings.json");
    await writeFile(path, "{malformed");
    const partial = await run([
      "--timings",
      "mcp",
      "add",
      "--agent",
      "amp",
      "--json",
      "--filter-output",
      "ok",
    ]);
    expect(partial.exitCode).toBe(1);
    expect(JSON.parse(partial.stderr)).toMatchObject({
      rea_timings: { version: 1, command_ms: expect.any(Number) },
    });
    expect(partial.json).toMatchObject({
      ok: false,
      clients: [
        {
          client: "amp",
          status: "failed",
          error: { reason: expect.any(String) },
        },
      ],
    });
    await writeFile(path, "{}");
    const counted = await run([
      "mcp",
      "add",
      "--agent",
      "amp",
      "--token-count",
    ]);
    expect(counted.exitCode, counted.stderr).toBe(0);
    expect(counted.stdout.trim()).toMatch(/^\d+$/u);
    const windowed = await run([
      "mcp",
      "add",
      "--agent",
      "amp",
      "--token-limit",
      "2",
    ]);
    expect(windowed.exitCode, windowed.stderr).toBe(0);
    expect(windowed.stdout).toMatch(
      /\[truncated: showing tokens 0–2 of \d+\]/u,
    );
  },
);

cliTest(
  "mcp add reports timing on stderr for registration and validation failures",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-timing-");
    const clock = "let tick = 0; performance.now = () => ++tick;";
    const environment = await registrationEnvironment(home, {
      NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(clock).toString("base64")}`,
    });
    const run = (...flags: string[]) =>
      cli.run({
        arguments: [
          "mcp",
          "add",
          "--agent",
          "cursor",
          "--command",
          "node example.js",
          "--json",
          "--timings",
          ...flags,
        ],
        cwd: home,
        environment,
      });
    const success = await run("--full-output");
    expect(success.exitCode, success.stderr).toBe(0);
    expect(success.json).toMatchObject({
      ok: true,
      meta: {
        command: "mcp add",
        duration: expect.stringMatching(/^[1-9]\d*ms$/u),
      },
    });
    const failed = await run("--bad-flag");
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({ code: "VALIDATION_ERROR" });
    const disabled = await run("--bad-flag", "--no-timings");
    expect(disabled).toMatchObject({
      exitCode: 1,
      stdout: failed.stdout,
      stderr: "",
    });
    for (const result of [success, failed]) {
      expect(result.stderr.trim().split("\n")).toHaveLength(1);
      const record = JSON.parse(result.stderr);
      expect(record).toMatchObject({
        rea_timings: { version: 1, command_ms: expect.any(Number) },
      });
      expect(record.rea_timings.command_ms).toBeGreaterThan(0);
    }
  },
);

it("includes the supplied stdout writer in mcp add timing", async () => {
  const argv = [
    "mcp",
    "add",
    "--agent",
    "cursor",
    "--bad-flag",
    "--json",
    "--timings",
  ];
  const delivery = phaseGate();
  const destination = new Writable({
    write(_chunk, _encoding, callback) {
      void delivery.hold(undefined).then(() => callback());
    },
  });
  const output = createCliResultOutput(
    parseCliOutputArguments(argv),
    destination,
  );
  if (output === undefined) throw new Error("Expected valid output options");
  const cli = createCli({}, output);
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const fallback = vi.fn();
  const exit = vi.fn();
  const registration = cli.serve(argv, { stdout: fallback, exit });
  try {
    await delivery.reached(registration, "MCP registration stdout write");
    expect(stderr).not.toHaveBeenCalled();
    now = 300;
    delivery.release(undefined);
    await registration;
    expect(fallback).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ rea_timings: { version: 1, command_ms: 200 } })}\n`,
    );
  } finally {
    delivery.release(undefined);
    await registration.catch(() => {});
    stderr.mockRestore();
    clock.mockRestore();
    destination.destroy();
  }
});

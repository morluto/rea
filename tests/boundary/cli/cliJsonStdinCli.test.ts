import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { waitForExit } from "../../support/process/processFixture.js";

const probe = pathToFileURL(
  resolve("tests/fixtures/cliJsonStdinProbe.mjs"),
).href;

cliTest(
  "keeps the JSON location and guidance for a named input",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "compare-process-captures",
        '{\n"label":"private-value"\n"next":true}',
        "{}",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).not.toContain("private-value");
    expect(result.json).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/line 3, column 1.*comma/iu),
      details: {
        issues: [
          {
            path: ["left"],
            reason: "invalid_format",
            expected: "JSON",
            message: expect.stringContaining("capture Evidence JSON"),
            observed: { line: 3, column: 1 },
          },
        ],
      },
    });
    expect(result.json).not.toHaveProperty("input_path");
    expect(result.json).not.toHaveProperty("error");
  },
);

cliTest.for(["inline", "file", "stdin"] as const)(
  "locates the first syntax error in %s JSON without echoing the request",
  async (source, { cli }) => {
    const input = '{\r\n  "label": "private-value"\r\n  "next": false,\r\n}';
    let argument = source === "stdin" ? "-" : input;
    if (source === "file") {
      argument = join(
        await createTestTempDirectory("rea-json-"),
        "request.json",
      );
      await writeFile(argument, input);
    }
    const result = await cli.run({
      arguments: ["compare-wasm-interfaces", argument, "--json"],
      ...(source === "stdin" ? { input } : {}),
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).not.toContain("private-value");
    expect(result.stderr).not.toContain("private-value");
    const message = expect.stringMatching(/line 3, column 3.*comma/iu);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      message,
      ...(source === "inline"
        ? {}
        : { input_path: argument, input_reason: "invalid-json" }),
      details: {
        issues: [
          {
            path: [],
            reason: "invalid_format",
            expected: "JSON",
            message,
            observed: { line: 3, column: 3 },
          },
        ],
      },
    });
  },
);

cliTest.for([
  [
    Buffer.from("\uFEFF{}"),
    expect.stringMatching(/byte-order mark.*UTF-8 without a byte-order mark/iu),
  ],
  [Buffer.from([0xf0, 0x28, 0x8c, 0xbc]), "JSON input is not valid UTF-8"],
  [
    Buffer.from('{"secret-value":'),
    expect.stringMatching(/line 1, column 17.*JSON value/u),
  ],
] as const)(
  "projects piped JSON failures through the public CLI (%j)",
  async ([input, message], { cli }) => {
    const result = await cli.run({
      arguments: ["compare-wasm-interfaces", "-", "--json"],
      input,
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      input_path: "-",
      input_reason: "invalid-json",
      details: { issues: [{ message }] },
    });
    expect(result.stdout).not.toContain("secret-value");
  },
);

cliTest.for([false, true])(
  "admits piped JSON against real heap headroom (snapshot: %s)",
  async (snapshot, { processes }) => {
    const child = processes.spawn(
      process.execPath,
      [
        resolve("scripts/rea.mjs"),
        ...(snapshot
          ? ["environment-serve", "-", "--evidence", "{}"]
          : ["compare-wasm-interfaces", "-"]),
        "--json",
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--max-old-space-size=256 --import=${probe}`,
          REA_LOG_LEVEL: "silent",
        },
      },
    );
    let stdout = "",
      stderr = "";
    let writeFailure: unknown;
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stdin.on("error", (cause) => {
      writeFailure = cause;
    });
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    await expect.poll(() => stderr.includes("REA_TEST_STDIN_READ")).toBe(true);
    const input = `[${"[],".repeat(2_499_999)}[]]`;
    child.stdin.end(input);
    expect(await waitForExit(child, 10_000), stderr).toBe(true);
    await closed;
    if (writeFailure !== undefined)
      expect(writeFailure).toMatchObject({
        code:
          process.platform === "win32"
            ? expect.stringMatching(/^(?:EPIPE|EOF)$/u)
            : "EPIPE",
        syscall: "write",
      });
    const result = {
      exitCode: child.exitCode,
      stderr,
      json: JSON.parse(stdout) as unknown,
    };
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "resource_constraint",
      input_path: "-",
      input_reason: "too-large",
      details: {
        resource: "memory",
        reported_limits: {
          input_path: "-",
          required_heap_bytes: expect.any(Number),
          available_heap_bytes: expect.any(Number),
        },
      },
    });
    const limits = (
      result.json as {
        details: {
          reported_limits: {
            input_bytes: number;
            required_heap_bytes: number;
            available_heap_bytes: number;
          };
        };
      }
    ).details.reported_limits;
    expect(limits.input_bytes).toBeGreaterThan(0);
    expect(limits.input_bytes).toBeLessThan(Buffer.byteLength(input));
    expect(limits.required_heap_bytes).toBeGreaterThan(
      limits.available_heap_bytes,
    );
  },
);

cliTest.skipIf(process.platform === "win32").for(
  [
    "capture-browser-scenario",
    "capture-electron-scenario",
    "compare-wasm-interfaces",
  ].flatMap((command) =>
    (
      [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const
    ).map(([signal, exitCode]) => ({ command, signal, exitCode })),
  ),
)(
  "$command cancels an idle stdin reader on $signal",
  async ({ command, signal, exitCode }, { processes }) => {
    const child = processes.spawn(
      process.execPath,
      [resolve("scripts/rea.mjs"), command, "-", "--json"],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${probe}`,
          REA_LOG_LEVEL: "silent",
        },
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    await expect.poll(() => stderr.includes("REA_TEST_STDIN_READ")).toBe(true);
    child.kill(signal);
    expect(await waitForExit(child, 5_000), stderr).toBe(true);
    await closed;
    expect(child.exitCode, stderr).toBe(exitCode);
    expect(JSON.parse(stdout)).toMatchObject({ code: "cancelled" });
  },
);

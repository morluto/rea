import { PassThrough } from "node:stream";
import { expect, it } from "vitest";

import {
  classifyCliEntrypoint,
  parseCliGlobalArguments,
} from "./cliBuiltinArguments.js";
import { runOneShotCli } from "./cliOneShot.js";

it.each([
  [["mcp"], { kind: "mcp-stdio" }],
  [["--mcp"], { kind: "mcp-stdio" }],
  ...[
    ["mcp", "doctor", "--json"],
    ["--json", "mcp", "doctor"],
    ["mcp", "--json", "doctor"],
  ].map((args) => [args, { kind: "mcp-doctor", arguments: ["--json"] }]),
  ...[
    ["--format", "json", "mcp", "doctor"],
    ["mcp", "--format=json", "doctor"],
  ].map((args) => [
    args,
    { kind: "mcp-doctor", arguments: ["--format", "json"] },
  ]),
  [["mcp", "doctor", "--http"], { kind: "mcp-doctor", arguments: ["--http"] }],
  ...[
    ["mcp", "--http", "--port", "0"],
    ["--mcp", "--http"],
    ["mcp", "-h", "--http"],
    ["mcp", "--host", "127.0.0.1", "--http"],
  ].map((args) => [args, { kind: "mcp-http" }]),
  ...[
    ["--filter-output", "mcp", "doctor"],
    ["mcp", "add"],
    ["mcp", "add", "--http"],
    ["mcp", "--", "--http"],
  ].map((args) => [args, { kind: "cli" }]),
] as [string[], object][])("routes %j", (args, expected) => {
  expect(classifyCliEntrypoint(args, {})).toMatchObject(expected);
});

it.each([
  [["--json", "doctor"]],
  [
    ["--format=json", "doctor"],
    ["--format", "json", "doctor"],
  ],
  [["--filter-output", "healthy", "doctor"]],
  [["--token-limit", "10", "doctor"]],
  [["--token-offset", "1", "doctor"]],
])("finds the doctor command in %j", (args, normalized = args) => {
  const parsed = parseCliGlobalArguments(args);
  expect(parsed.command).toEqual(["doctor"]);
  expect(parsed.arguments).toEqual(normalized);
});

it.each([
  { args: ["--filter-output", "doctor", "providers"] },
  { args: ["providers", "doctor"] },
  { args: ["--format", "", "doctor"] },
  { args: ["--filter-output", "", "doctor"] },
  { args: ["--token-limit", "", "doctor"] },
  { args: ["--token-offset", "", "doctor"] },
  { args: ["--unknown", "doctor"] },
  { args: ["--version", "doctor"] },
  { args: ["--", "doctor"] },
  { args: ["doctor"], completion: "bash" },
])(
  "refuses an invalid log level for $args (completion $completion)",
  async ({ args, completion }) => {
    const written = { stdout: "", stderr: "" };
    let exitCode = 0;
    await runOneShotCli(args, {
      environment: { REA_LOG_LEVEL: "invalid-level", COMPLETE: completion },
      runtime: {
        packageName: "rea-fixture",
        packageVersion: "1.0.0",
        versions: process.versions,
        platform: process.platform,
        architecture: process.arch,
      },
      stdoutIsTerminal: false,
      resultDestination: new PassThrough(),
      closedStdoutStatus: 141,
      writeStdout: (text) => {
        written.stdout += text;
      },
      writeStderr: (text) => {
        written.stderr += text;
      },
      stdoutClosed: () => false,
      exitCode: () => exitCode,
      setExitCode: (code) => {
        exitCode = code;
      },
      ownCliResources: () => {
        throw new Error("The command runtime was loaded");
      },
      exit: (code) => {
        exitCode = code;
      },
      exitRequested: () => false,
    });
    expect(exitCode).toBe(1);
    expect(written.stdout).toBe("");
    expect(written.stderr).toContain("REA_LOG_LEVEL");
  },
);

it.each([
  [["--version", "--json", "--no-retain"]],
  [["--no-retain", "--version", "--json"]],
  [["--version", "--no-retain", "--json"]],
] as [string[]][])("keeps the JSON version report for %j", async (args) => {
  const written = { stdout: "", stderr: "" };
  let exitCode = 0;
  await runOneShotCli(args, {
    environment: {},
    runtime: {
      packageName: "rea-fixture",
      packageVersion: "1.0.0",
      versions: process.versions,
      platform: process.platform,
      architecture: process.arch,
    },
    stdoutIsTerminal: false,
    resultDestination: new PassThrough(),
    closedStdoutStatus: 141,
    writeStdout: (text) => {
      written.stdout += text;
    },
    writeStderr: (text) => {
      written.stderr += text;
    },
    stdoutClosed: () => false,
    exitCode: () => exitCode,
    setExitCode: (code) => {
      exitCode = code;
    },
    ownCliResources: () => {
      throw new Error("The command runtime was loaded");
    },
    exit: (code) => {
      exitCode = code;
    },
    exitRequested: () => false,
  });
  expect(exitCode).toBe(0);
  expect(written.stderr).toBe("");
  expect(JSON.parse(written.stdout)).toMatchObject({
    name: "rea-fixture",
    version: "1.0.0",
    runtime: { id: "node", version: process.versions.node },
    platform: process.platform,
    architecture: process.arch,
  });
});

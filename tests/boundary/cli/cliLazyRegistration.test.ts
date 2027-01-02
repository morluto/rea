import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cliOptionValueFlags } from "../../../src/cli/argvParser.js";
import { cliCommands } from "../../../src/cli/commandRegistry.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import {
  CLI_COMMAND_REGISTRATIONS,
  CLI_REGISTRATION_ORDER,
  type CliCommandRegistrationId,
} from "../../../src/cli/cliCommandRegistrations.js";
import { createCliShell } from "../../../src/cli/cliShell.js";
import type { CliInstance } from "../../../src/cli/types.js";

import { createDirectAnalysis } from "../../../src/composition/directAnalysis.js";
import { SerialTaskQueue } from "../../../src/kernel/SerialTaskQueue.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const ENVIRONMENT = { PATH: process.env.PATH };
const COMPLETE_CLI_IMPORT = "REA_TEST_CLI_ENTRY_RESOLVED";
const RESULT_OUTPUT_IMPORT = "REA_TEST_CLI_RESULT_OUTPUT_RESOLVED";
const monitorCompleteCli = (recording?: Readonly<Record<string, string>>) =>
  `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  if (resolved.url.endsWith("/dist/cli-runtime/cli.js")) process.stderr.write(${JSON.stringify(`${COMPLETE_CLI_IMPORT}\n`)});
  if (resolved.url.endsWith("/dist/cli-runtime/cliResultOutput.js")) process.stderr.write(${JSON.stringify(`${RESULT_OUTPUT_IMPORT}\n`)});
  return resolved;
}, load(url, context, next) {
  const recording = ${JSON.stringify(recording ?? null)};
  if (recording !== null && url.endsWith("/dist/recordedCliCommandRegistrations.js"))
    return { format: "module", shortCircuit: true, source: "export const RECORDED_CLI_COMMAND_REGISTRATIONS = " + JSON.stringify(recording) + "; export const RECORDED_CLI_OPTION_VALUE_FLAGS = undefined; export const recordedCliRootCommands = () => undefined;" };
  return next(url, context);
} });`)}`;

const topLevelNames = (cli: CliInstance): readonly string[] =>
  cliCommands(cli).map(({ name }) => name);

const createRegistrarCli = async (
  id: CliCommandRegistrationId,
): Promise<CliInstance> => {
  const registration = CLI_COMMAND_REGISTRATIONS[id];
  return createCliShell({
    selectedEnvironment: ENVIRONMENT,
    registrations: [{ registration, module: await registration.load() }],
    createAnalysis: createDirectAnalysis,
  });
};

const help = async (cli: CliInstance, path: string) =>
  serveInProcessCli(cli, [...path.split(" "), "--help"]);

const recordedModule = async () =>
  (await import(
    pathToFileURL(resolve("dist/recordedCliCommandRegistrations.js")).href
  )) as {
    RECORDED_CLI_COMMAND_REGISTRATIONS: Record<string, string>;
    RECORDED_CLI_OPTION_VALUE_FLAGS: Record<string, readonly string[]>;
  };

const recordedRegistrations = async (): Promise<Record<string, string>> =>
  (await recordedModule()).RECORDED_CLI_COMMAND_REGISTRATIONS;

describe("lazy CLI registration", () => {
  let recorded: Record<string, string> = {};
  let complete!: CliInstance;
  const registrars = new Map<CliCommandRegistrationId, CliInstance>();

  beforeAll(async () => {
    recorded = await recordedRegistrations();
    complete = createCli(ENVIRONMENT);
    for (const id of CLI_REGISTRATION_ORDER) {
      registrars.set(id, await createRegistrarCli(id));
    }
  });

  it("records every top-level command under the one registrar that defines it", () => {
    expect(Object.keys(recorded).sort()).toEqual(
      [...topLevelNames(complete)].sort(),
    );
    for (const id of CLI_REGISTRATION_ORDER) {
      const alone = registrars.get(id)!;
      expect(
        [...topLevelNames(alone)].sort(),
        `${id} registers what the recording assigns it`,
      ).toEqual(
        Object.entries(recorded)
          .filter(([, owner]) => owner === id)
          .map(([name]) => name)
          .sort(),
      );
    }
  });

  it("records each command's value-taking flags from its definition", async () => {
    const { RECORDED_CLI_OPTION_VALUE_FLAGS: recordedFlags } =
      await recordedModule();
    const expected = Object.fromEntries(
      cliCommands(complete).flatMap(({ name, definition }) => {
        const flags = cliOptionValueFlags(definition);
        return flags.length === 0 ? [] : [[name, flags] as const];
      }),
    );
    expect(recordedFlags).toEqual(expected);
    expect(recordedFlags["instrument-with-frida"]).toContain("--argument");
  });

  it("gives each command the same definition alone as in the complete CLI", async () => {
    for (const id of CLI_REGISTRATION_ORDER) {
      const alone = registrars.get(id)!;
      for (const path of topLevelNames(alone)) {
        const page = await help(alone, path);
        expect(page.exitCode, path).toBe(0);
        expect(page.stdout, path).toContain(`Usage: rea ${path}`);
        expect(page, path).toEqual(await help(complete, path));
      }
    }
  });
});

describe("lazy CLI execution", () => {
  let compileCacheRoot = "";
  let compileCache = "";

  beforeAll(async () => {
    compileCacheRoot = (
      await createTestWorkspace("rea-cli-lazy-compile-cache-")
    ).root;
    compileCache = join(compileCacheRoot, "node-compile");
  });

  afterAll(async () => {
    if (compileCacheRoot !== "") {
      await removeTestWorkspace(compileCacheRoot);
    }
  });

  processTest(
    "runs a recorded command without loading the complete CLI",
    async ({ processes }) => {
      const home = await createTestTempDirectory("rea-cli-lazy-home-");
      const run = (arguments_: readonly string[]) =>
        processes.run(
          process.execPath,
          [
            `--import=${monitorCompleteCli()}`,
            join("scripts", "rea.mjs"),
            ...arguments_,
          ],
          {
            env: {
              ...ENVIRONMENT,
              HOME: home,
              NODE_COMPILE_CACHE: compileCache,
            },
          },
        );
      const lazy = await run([
        "--format=json",
        "list-cutter-sessions",
        "--timings=false",
      ]);
      expect(lazy.exitCode, lazy.stderr).toBe(0);
      expect(JSON.parse(lazy.stdout)).toMatchObject({ sessions: [] });
      expect(lazy.stderr).not.toContain(COMPLETE_CLI_IMPORT);
      expect(lazy.stderr).toContain(RESULT_OUTPUT_IMPORT);
      for (const args of [["--version"], ["--version", "--timings"]]) {
        const version = await run(args);
        expect(version.exitCode, version.stderr).toBe(0);
        expect(version.stdout).toBe(`${PRODUCT_IDENTITY.packageVersion}\n`);
        expect(version.stderr).not.toContain(COMPLETE_CLI_IMPORT);
        expect(version.stderr).not.toContain(RESULT_OUTPUT_IMPORT);
      }
      const retired = await run(["doctor", "--mcp", "--json", "--full-output"]);
      expect(retired.exitCode, retired.stderr).toBe(1);
      expect(JSON.parse(retired.stdout)).toMatchObject({
        ok: false,
        error: { code: "MCP_MODE_REMOVED" },
        meta: {
          command: "doctor",
          cta: { commands: [{ command: "rea mcp" }] },
        },
      });
      expect(retired.stderr).not.toContain(COMPLETE_CLI_IMPORT);
    },
  );

  processTest(
    "falls back to the complete CLI when the recorded registrar is unavailable",
    async ({ processes }) => {
      const name = "list-cutter-sessions";
      const hook = monitorCompleteCli({ [name]: "removed-registrar" });
      const home = await createTestTempDirectory("rea-cli-stale-recording-");
      const result = await processes.run(
        process.execPath,
        [`--import=${hook}`, join("scripts", "rea.mjs"), name, "--json"],
        {
          env: { ...ENVIRONMENT, HOME: home, NODE_COMPILE_CACHE: compileCache },
        },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ sessions: [] });
      expect(result.stderr).toContain(COMPLETE_CLI_IMPORT);
    },
  );

  processTest(
    "rejects each registrar's command the same way in a fresh lazy process",
    async ({ processes }) => {
      const recorded = await recordedRegistrations();
      const firstNames = new Map<string, string>();
      for (const [name, id] of Object.entries(recorded))
        if (!firstNames.has(id)) firstNames.set(id, name);
      expect([...firstNames.keys()].sort()).toEqual(
        [...CLI_REGISTRATION_ORDER].sort(),
      );
      const home = await createTestTempDirectory("rea-cli-lazy-fresh-");
      const complete = createCli(ENVIRONMENT);
      const invocation = (name: string) => [
        name,
        "--rea-test-unknown-option",
        "--json",
      ];
      const names = [...firstNames.values()];
      const diagnostics = new Map<string, unknown>();
      const launches = Math.min(4, availableParallelism());
      for (let start = 0; start < names.length; start += launches)
        await Promise.all(
          names.slice(start, start + launches).map(async (name) => {
            const result = await processes.run(
              process.execPath,
              [
                `--import=${monitorCompleteCli()}`,
                join("scripts", "rea.mjs"),
                ...invocation(name),
              ],
              {
                env: {
                  ...ENVIRONMENT,
                  HOME: home,
                  NODE_COMPILE_CACHE: compileCache,
                },
              },
            );
            expect(result.exitCode, name).toBe(1);
            expect(result.stderr, name).not.toContain(COMPLETE_CLI_IMPORT);
            const diagnostic: unknown = JSON.parse(result.stdout);
            expect(diagnostic, name).toMatchObject({
              code: "PARSE_ERROR",
              message: expect.stringContaining("--rea-test-unknown-option"),
              retryable: false,
            });
            diagnostics.set(name, diagnostic);
          }),
        );
      for (const name of names) {
        const expected = await serveInProcessCli(complete, invocation(name));
        expect(expected.exitCode, name).toBe(1);
        expect(diagnostics.get(name), name).toEqual(
          JSON.parse(expected.stdout),
        );
      }
    },
  );
});

interface LazyDiscoveryCase {
  readonly label: string;
  readonly exitCode?: number;
  readonly arguments: readonly string[];
  readonly assertOutput: (stdout: string) => void;
}

const assertScopedHelp = (stdout: string): void => {
  expect(stdout).toContain("Usage: rea list-cutter-sessions");
  expect(stdout).not.toContain("\nCommands:\n");
};

const assertRootHelp = (stdout: string): void => {
  expect(stdout).toContain("\nCommands:\n");
};

const llmsCommandRows = (stdout: string): readonly string[] =>
  stdout.split("\n").filter((line) => line.startsWith("| `rea "));

const assertRootIndex = (stdout: string): void => {
  expect(stdout).toContain("`rea inspect-keyed-archive <path> [archive]`");
  expect(stdout).toContain("`rea demangle-swift <path> <symbols...>`");
};

const ROOT_DISCOVERY_CASES: readonly LazyDiscoveryCase[] = [
  { label: "bare rea", arguments: [], assertOutput: assertRootHelp },
  { label: "--help", arguments: ["--help"], assertOutput: assertRootHelp },
  { label: "-h", arguments: ["-h"], assertOutput: assertRootHelp },
  {
    label: "root help with an explicit format",
    arguments: ["--help", "--format", "json"],
    assertOutput: assertRootHelp,
  },
  {
    label: "implicit root help with output switches",
    arguments: ["--json", "--timings=false"],
    assertOutput: assertRootHelp,
  },
  {
    label: "unknown command --help",
    arguments: ["unknown-command-xyz", "--help"],
    assertOutput: assertRootHelp,
  },
  { label: "--llms", arguments: ["--llms"], assertOutput: assertRootIndex },
  {
    label: "root index with output switches",
    arguments: ["--no-retain", "--llms", "--timings=false"],
    assertOutput: assertRootIndex,
  },
  {
    label: "JSON index",
    arguments: ["--llms", "--json"],
    assertOutput: (stdout) => {
      expect(JSON.parse(stdout)).toMatchObject({
        version: "incur.v1",
        globals: { properties: { timings: { type: "boolean" } } },
        commands: expect.arrayContaining([
          { name: "analyze", description: expect.any(String) },
        ]),
      });
    },
  },
  {
    label: "filtered JSON index",
    arguments: ["--llms", "--json", "--filter-output", "commands[0,2].name"],
    assertOutput: (stdout) => {
      expect(JSON.parse(stdout)).toEqual({
        commands: [{ name: expect.any(String) }, { name: expect.any(String) }],
      });
    },
  },
  {
    label: "filtered index error",
    arguments: [
      "--llms",
      "--json",
      "--filter-output=commands[0],commands.length",
    ],
    exitCode: 1,
    assertOutput: (stdout) => {
      expect(JSON.parse(stdout)).toMatchObject({
        ok: false,
        error: { code: "INVALID_OUTPUT_FILTER" },
      });
    },
  },
  {
    label: "explicit JSON Lines index",
    arguments: ["--format=jsonl", "--llms"],
    assertOutput: (stdout) => {
      expect(stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(stdout)).toMatchObject({ version: "incur.v1" });
    },
  },
  {
    label: "index token count",
    arguments: ["--token-count", "--llms"],
    assertOutput: (stdout) => {
      expect(stdout).toMatch(/^[1-9]\d*\n$/);
    },
  },
  {
    label: "index token window",
    arguments: ["--llms", "--token-offset", "20", "--token-limit=40"],
    assertOutput: (stdout) => {
      expect(stdout).toContain("[truncated: showing tokens 20–60 of ");
    },
  },
];

const LAZY_DISCOVERY_CASES: readonly LazyDiscoveryCase[] = [
  {
    label: "builtin completions --help",
    arguments: ["completions", "--help"],
    assertOutput: (stdout) => {
      expect(stdout).toContain("Usage: rea completions");
    },
  },
  {
    label: "Zsh completion script",
    arguments: ["completions", "zsh"],
    assertOutput: (stdout) => {
      expect(stdout).toContain("#compdef rea");
    },
  },
  {
    label: "MCP help",
    arguments: ["mcp", "--help"],
    assertOutput: (stdout) => {
      expect(stdout).toContain("Usage: rea mcp <command>");
      expect(stdout).toContain("doctor");
    },
  },
  {
    label: "--help",
    arguments: ["list-cutter-sessions", "--help"],
    assertOutput: assertScopedHelp,
  },
  {
    label: "-h",
    arguments: ["list-cutter-sessions", "-h"],
    assertOutput: assertScopedHelp,
  },
  {
    label: "--schema",
    arguments: ["list-cutter-sessions", "--schema", "--json"],
    assertOutput: (stdout) => {
      const schema = JSON.parse(stdout) as Record<string, unknown>;
      expect(schema).toMatchObject({
        options: { type: "object" },
        globals: { properties: { timings: { type: "boolean" } } },
      });
      expect(Object.keys(schema).sort()).toEqual([
        "globals",
        "options",
        "outputSchemas",
      ]);
      expect(schema.outputSchemas).toEqual({
        "list-cutter-sessions": expect.objectContaining({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: expect.objectContaining({ sessions: expect.any(Object) }),
        }),
      });
    },
  },
  {
    label: "--llms-full",
    arguments: ["list-cutter-sessions", "--llms-full"],
    assertOutput: (stdout) => {
      const headings = stdout
        .split("\n")
        .filter((line) => line.startsWith("# rea "));
      expect(headings).toEqual(["# rea list-cutter-sessions"]);
    },
  },
];

const SCOPED_INDEX_CASES: readonly LazyDiscoveryCase[] = [
  {
    label: "command --llms",
    arguments: ["list-cutter-sessions", "--llms"],
    assertOutput: (stdout) => {
      const rows = llmsCommandRows(stdout);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain("`rea list-cutter-sessions`");
    },
  },
  {
    label: "scoped index with output switches",
    arguments: ["analyze", "--llms", "--json", "--full-output", "--timings"],
    assertOutput: (stdout) => {
      expect(JSON.parse(stdout)).toEqual({
        version: "incur.v1",
        commands: [{ name: "analyze", description: expect.any(String) }],
        globals: expect.any(Object),
      });
    },
  },
  {
    label: "filtered command index",
    arguments: [
      "--llms",
      "analyze",
      "--json",
      "--filter-output=commands[0].name",
    ],
    assertOutput: (stdout) => {
      expect(JSON.parse(stdout)).toEqual({ commands: [{ name: "analyze" }] });
    },
  },
  {
    label: "MCP --llms",
    arguments: ["mcp", "--llms"],
    assertOutput: assertRootIndex,
  },
  {
    label: "completions --llms",
    arguments: ["completions", "--llms"],
    assertOutput: assertRootIndex,
  },
  {
    label: "prefixed MCP --llms",
    arguments: ["rea", "mcp", "--llms"],
    assertOutput: assertRootIndex,
  },
];

const runMonitoredDiscoveryCli = (
  processes: TestProcesses,
  cliArguments: readonly string[],
  options: {
    readonly home: string;
    readonly compileCache: string;
    readonly completionIndex?: number;
    readonly shell?: string;
    readonly recording?: Readonly<Record<string, string>>;
  },
) =>
  processes.run(
    process.execPath,
    [
      `--import=${monitorCompleteCli(options.recording)}`,
      join("scripts", "rea.mjs"),
      ...cliArguments,
    ],
    {
      env: {
        ...ENVIRONMENT,
        HOME: options.home,
        NODE_COMPILE_CACHE: options.compileCache,
        ...(options.completionIndex === undefined
          ? {}
          : {
              COMPLETE: options.shell ?? "bash",
              _COMPLETE_INDEX: String(options.completionIndex),
            }),
      },
    },
  );

describe("lazy CLI discovery", () => {
  const processExitCodeQueue = new SerialTaskQueue();
  const expectedFromFullCli = (args: readonly string[]) =>
    processExitCodeQueue.run(() =>
      serveInProcessCli(createCli(ENVIRONMENT), args),
    );

  let compileCacheRoot = "";
  let compileCache = "";

  beforeAll(async () => {
    compileCacheRoot = (
      await createTestWorkspace("rea-cli-lazy-discovery-cache-")
    ).root;
    compileCache = join(compileCacheRoot, "node-compile");
  });

  afterAll(async () => {
    if (compileCacheRoot !== "") {
      await removeTestWorkspace(compileCacheRoot);
    }
  });

  processTest.concurrent.for([
    { words: ["--json", "demangle-s"], index: 2, expected: "demangle-swift" },
    ...["setup", "doctor"].flatMap((name) => [
      { words: [name, "--client", "cur"], index: 3, expected: "cursor" },
      {
        words: [name, "--client", "codex", "--client", "cur"],
        index: 5,
        expected: "cursor",
      },
      {
        words: [name, "--client=gem"],
        index: 2,
        expected: "--client=gemini_cli",
      },
    ]),
    { words: ["setup", "--skill-client", "sha"], index: 3, expected: "shared" },
    {
      words: ["setup", "--skill-client=codeb"],
      index: 2,
      expected: "--skill-client=codebuddy",
    },
    { words: ["--format", "ya"], index: 2, expected: "yaml" },
    {
      words: ["cutter-command", "--json-"],
      index: 2,
      expected: "--json-output",
    },
    {
      words: ["mcp", "d"],
      index: 2,
      expected: "doctor",
    },
    {
      words: ["cutter-command", "--json-"],
      index: 1,
      expected: "cutter-command",
    },
  ])(
    "completes $expected from $words before the cursor",
    async ({ words, index, expected }, { processes, onTestFinished }) => {
      const home = await createTestTempDirectory(
        "rea-cli-completion-",
        onTestFinished,
      );
      const result = await runMonitoredDiscoveryCli(
        processes,
        ["--", "rea", ...words],
        { home, compileCache, completionIndex: index },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe(expected);
      expect(result.stderr).not.toContain(COMPLETE_CLI_IMPORT);
    },
  );

  processTest(
    "keeps command descriptions and builtins in root completion with or without recorded rows",
    async ({ processes }) => {
      const home = await createTestTempDirectory("rea-root-completion-");
      const args = ["--", "rea", ""];
      const options = { home, compileCache, completionIndex: 1, shell: "zsh" };
      const recorded = await runMonitoredDiscoveryCli(processes, args, options);
      const fallback = await runMonitoredDiscoveryCli(processes, args, {
        ...options,
        recording: {},
      });
      expect(fallback.exitCode, fallback.stderr).toBe(0);
      expect(fallback.stderr).toContain(COMPLETE_CLI_IMPORT);
      expect(recorded.exitCode, recorded.stderr).toBe(0);
      expect(recorded.stderr).not.toContain(COMPLETE_CLI_IMPORT);
      expect(recorded.stdout).toContain("setup:");
      expect(recorded.stdout).toContain("mcp:");
      expect(recorded.stdout).toContain("completions:");
      expect(recorded.stdout).toBe(fallback.stdout);
    },
  );

  processTest.concurrent.for([...ROOT_DISCOVERY_CASES, ...SCOPED_INDEX_CASES])(
    "uses recorded rows for $label",
    async (
      { arguments: args, assertOutput, exitCode = 0 },
      { processes, onTestFinished },
    ) => {
      const home = await createTestTempDirectory(
        "rea-root-help-",
        onTestFinished,
      );
      const expected = await expectedFromFullCli(args);
      expect(expected.exitCode).toBe(exitCode);
      assertOutput(expected.stdout);
      const recorded = await runMonitoredDiscoveryCli(processes, args, {
        home,
        compileCache,
      });
      expect(recorded.exitCode, recorded.stderr).toBe(exitCode);
      expect(recorded.stdout).toBe(expected.stdout);
      expect(recorded.stderr).not.toContain(COMPLETE_CLI_IMPORT);
      if (args.includes("--llms"))
        expect(recorded.stderr).not.toContain(RESULT_OUTPUT_IMPORT);
    },
  );

  processTest.concurrent.for([
    { label: "root help", args: ["--help"] },
    { label: "a scoped index", args: ["analyze", "--llms"] },
  ])(
    "falls back to the full CLI for $label without recorded rows",
    async ({ args }, { processes, onTestFinished }) => {
      const home = await createTestTempDirectory(
        "rea-root-help-",
        onTestFinished,
      );
      const expected = await expectedFromFullCli(args);
      const fallback = await runMonitoredDiscoveryCli(processes, args, {
        home,
        compileCache,
        recording: {},
      });
      expect(fallback.exitCode, fallback.stderr).toBe(0);
      expect(fallback.stdout).toBe(expected.stdout);
      expect(fallback.stderr).toContain(COMPLETE_CLI_IMPORT);
    },
  );

  processTest.concurrent.for([
    { label: "command typo", args: ["doctr", "--json"] },
    { label: "builtin typo", args: ["mc", "--json"] },
    { label: "unknown schema", args: ["mc", "--schema", "--json"] },
    { label: "unknown --llms scope", args: ["doctr", "--llms", "--json"] },
    {
      label: "unknown --llms-full scope",
      args: ["doctr", "--llms-full", "--json"],
    },
    {
      label: "sensitive name",
      args: ["doctr", "--sensitive-value", "doctr", "--json"],
    },
  ])(
    "matches the full CLI for $label without loading command implementations",
    async ({ args }, { processes, onTestFinished }) => {
      const home = await createTestTempDirectory(
        "rea-cli-suggestion-",
        onTestFinished,
      );
      const recorded = await runMonitoredDiscoveryCli(processes, args, {
        home,
        compileCache,
      });
      const expected = await expectedFromFullCli(args);
      expect(recorded.exitCode, recorded.stderr).toBe(1);
      expect(recorded.stderr).not.toContain(COMPLETE_CLI_IMPORT);
      expect(expected.exitCode).toBe(1);
      expect(JSON.parse(recorded.stdout)).toMatchObject({
        code: "COMMAND_NOT_FOUND",
      });
      expect(recorded.stdout).toBe(expected.stdout);
    },
  );

  processTest.concurrent.for(LAZY_DISCOVERY_CASES)(
    "answers $label without loading the complete CLI",
    async (
      { arguments: cliArguments, assertOutput },
      { processes, onTestFinished },
    ) => {
      const home = await createTestTempDirectory(
        "rea-cli-lazy-discovery-",
        onTestFinished,
      );
      const result = await runMonitoredDiscoveryCli(processes, cliArguments, {
        home,
        compileCache,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      assertOutput(result.stdout);
      expect(result.stderr).not.toContain(COMPLETE_CLI_IMPORT);
    },
  );
});

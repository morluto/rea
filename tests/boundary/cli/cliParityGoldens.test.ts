import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const GOLDEN_DIRECTORY = new URL("../../fixtures/cli-parity/", import.meta.url);
const RECORD = process.env.REA_RECORD_CLI_PARITY === "1";

const SAMPLE = Buffer.from("REA\x00\x01\x02parity-golden\n", "latin1");
const SENSITIVE = "secret-literal";

interface ParityCase {
  readonly name: string;
  readonly arguments: (workspace: TestWorkspace) => readonly string[];
  readonly complete?: "bash" | "zsh" | "fish" | "nushell";
  readonly terminal?: boolean;
  readonly environment?: (workspace: TestWorkspace) => NodeJS.ProcessEnv;
}

const sample = (workspace: TestWorkspace) => workspace.path("sample.bin");
const entropy = (
  workspace: TestWorkspace,
  ...rest: readonly string[]
): readonly string[] => ["inspect-byte-entropy", sample(workspace), ...rest];
const SELECTION = [
  "--filter-output",
  "normalized_result.window,normalized_result.blocks,normalized_result.thresholds",
] as const;
const BLOCKS = ["--filter-output", "normalized_result.blocks"] as const;
const WINDOW = ["--filter-output", "normalized_result.window"] as const;
const fixed =
  (...arguments_: readonly string[]) =>
  (): readonly string[] =>
    arguments_;
const entropyDiscoveryCase = (
  name: string,
  ...flags: readonly string[]
): ParityCase => ({
  name,
  arguments: fixed("inspect-byte-entropy", ...flags),
});
const completion = (
  shell: NonNullable<ParityCase["complete"]>,
  name: string,
  ...words: readonly string[]
): ParityCase => ({
  name: `complete-${shell}-${name}`,
  complete: shell,
  arguments: fixed("--", "rea", ...words),
});

const terminal = (
  name: string,
  arguments_: ParityCase["arguments"],
  environment: ParityCase["environment"] = () => ({ NO_UPDATE_NOTIFIER: "1" }),
): ParityCase => ({
  name: `terminal-${name}`,
  terminal: true,
  arguments: arguments_,
  environment,
});
const UPDATE_CACHE = "update-cache";
const NEWER_VERSION = "999.0.0";

const TERMINAL_CASES: readonly ParityCase[] = [
  terminal("help-root-bare", fixed()),
  terminal("error-invalid-completion-shell", fixed("completions", "bogus")),
  terminal("error-command-update", fixed("doctor", "--update")),
  terminal("help-command", fixed("inspect-byte-entropy", "--help")),
  terminal("output", (w) => entropy(w, ...WINDOW)),
  terminal("output-explicit-format", (w) =>
    entropy(w, ...WINDOW, "--format", "json"),
  ),
  terminal("output-full-output", (w) => entropy(w, ...WINDOW, "--full-output")),
  terminal("error-unknown-command", fixed("no-such-command")),
  terminal("error-unknown-flag", (w) => entropy(w, "--no-such-flag")),
  terminal("error-refined-number", (w) => entropy(w, "--block-size", "100")),
  terminal("error-refined-number-json", (w) =>
    entropy(w, "--block-size", "100", "--json"),
  ),
  terminal("setup-dry-run", fixed("setup", "--dry-run")),
  terminal("update-notice", fixed("no-such-command"), (w) => ({
    XDG_CACHE_HOME: w.path(UPDATE_CACHE),
    npm_config_registry: "http://127.0.0.1:9/",
  })),
];

const CASES: readonly ParityCase[] = [
  { name: "help-root-bare", arguments: fixed() },
  { name: "help-root", arguments: fixed("--help") },
  { name: "help-root-short", arguments: fixed("-h") },
  {
    name: "help-root-with-format",
    arguments: fixed("--help", "--format", "json"),
  },
  { name: "version", arguments: fixed("--version") },
  entropyDiscoveryCase("version-after-command", "--version"),
  entropyDiscoveryCase("help-contract-command", "--help"),
  {
    name: "help-contract-optional-positional",
    arguments: fixed("instructions", "--help"),
  },
  {
    name: "help-contract-long-description",
    arguments: fixed("decompile", "--help"),
  },
  { name: "help-contract-defaults", arguments: fixed("read-bytes", "--help") },
  { name: "help-hand-built-setup", arguments: fixed("setup", "--help") },
  { name: "help-hand-built-doctor", arguments: fixed("doctor", "--help") },
  { name: "help-hand-built-guidance", arguments: fixed("guidance", "--help") },
  {
    name: "help-hand-built-capture-process",
    arguments: fixed("capture-process", "--help"),
  },
  {
    name: "help-hand-built-environment-build",
    arguments: fixed("environment-build", "--help"),
  },
  { name: "help-update", arguments: fixed("update", "--help") },
  { name: "help-mcp", arguments: fixed("mcp", "--help") },
  { name: "help-mcp-without-subcommand", arguments: fixed("mcp", "--json") },
  {
    name: "help-after-unknown-command",
    arguments: fixed("no-such-command", "--help"),
  },
  { name: "help-mcp-add", arguments: fixed("mcp", "add", "--help") },
  { name: "help-mcp-doctor", arguments: fixed("mcp", "doctor", "--help") },
  { name: "help-completions", arguments: fixed("completions", "--help") },
  { name: "help-completions-bare", arguments: fixed("completions") },
  entropyDiscoveryCase("schema-command", "--schema"),
  entropyDiscoveryCase("schema-command-json", "--schema", "--format", "json"),
  entropyDiscoveryCase("schema-command-md", "--schema", "--format", "md"),
  {
    name: "schema-unknown-command",
    arguments: fixed("inspect-byte-entropi", "--schema"),
  },
  entropyDiscoveryCase("llms-command", "--llms"),
  entropyDiscoveryCase("llms-command-json", "--llms", "--format", "json"),
  entropyDiscoveryCase("discovery-llms-over-help", "--llms", "--help"),
  entropyDiscoveryCase("discovery-llms-over-version", "--llms", "--version"),
  entropyDiscoveryCase(
    "discovery-llms-full-over-llms",
    "--llms",
    "--llms-full",
  ),
  entropyDiscoveryCase(
    "discovery-version-over-schema",
    "--schema",
    "--version",
  ),
  entropyDiscoveryCase("discovery-help-over-schema", "--schema", "--help"),
  entropyDiscoveryCase(
    "llms-full-command-yaml",
    "--llms-full",
    "--format",
    "yaml",
  ),
  entropyDiscoveryCase("llms-full-command", "--llms-full"),

  { name: "completions-bash", arguments: fixed("completions", "bash") },
  { name: "completions-zsh", arguments: fixed("completions", "zsh") },
  { name: "completions-fish", arguments: fixed("completions", "fish") },
  { name: "completions-nushell", arguments: fixed("completions", "nushell") },
  {
    name: "completions-unknown-shell",
    arguments: fixed("completions", "powershell"),
  },
  completion("bash", "command-prefix", "inspect-byte-e"),
  completion("bash", "option-prefix", "inspect-byte-entropy", "--bl"),
  completion("bash", "mcp-subcommands", "mcp", ""),
  completion("bash", "completion-shells", "completions", ""),
  completion("bash", "format-values", "inspect-byte-entropy", "--format", ""),
  completion("bash", "enum-values", "instructions", "--target-format", ""),
  completion("bash", "global-prefix", "inspect-byte-entropy", "--tok"),
  completion("bash", "group-prefix", "mc"),
  completion("bash", "short-aliases", "setup", "-"),
  completion(
    "bash",
    "hand-built-enum-values",
    "setup",
    "--tool-catalog-profile",
    "",
  ),
  completion("bash", "aliased-option-value", "mcp", "add", "-c", ""),
  completion(
    "bash",
    "boolean-before-subcommand",
    "inspect-byte-entropy",
    "--json",
    "",
  ),
  completion("bash", "after-separator", "inspect-byte-entropy", "--", ""),
  completion("zsh", "mcp-doctor-options", "mcp", "doctor", "--"),
  completion("zsh", "described-commands", "inspect-pe-"),
  completion("zsh", "format-values", "inspect-byte-entropy", "--format", ""),
  completion("fish", "described-commands", "inspect-pe-"),
  completion("nushell", "described-commands", "inspect-pe-"),

  { name: "error-unknown-command", arguments: fixed("no-such-command") },
  { name: "error-empty-command", arguments: fixed("") },
  {
    name: "error-unknown-command-full-output",
    arguments: fixed("no-such-command", "--full-output", "--json"),
  },
  {
    name: "error-unknown-command-token-limit",
    arguments: fixed("no-such-command", "--token-limit", "6"),
  },
  { name: "error-unknown-mcp-subcommand", arguments: fixed("mcp", "bogus") },
  {
    name: "error-invalid-completion-shell",
    arguments: fixed("completions", "bogus"),
  },
  {
    name: "error-invalid-completion-shell-json",
    arguments: fixed("completions", "bogus", "--json"),
  },
  { name: "error-command-update", arguments: fixed("doctor", "--update") },
  {
    name: "error-command-update-json",
    arguments: fixed("doctor", "--update", "--json"),
  },
  {
    name: "error-missing-positional",
    arguments: fixed("inspect-byte-entropy"),
  },
  { name: "error-extra-positional", arguments: (w) => entropy(w, "extra") },
  {
    name: "error-unknown-flag",
    arguments: (w) => entropy(w, "--no-such-flag"),
  },
  {
    name: "error-missing-flag-value",
    arguments: (w) => entropy(w, "--block-size"),
  },
  {
    name: "error-invalid-number",
    arguments: (w) => entropy(w, "--block-size", "abc"),
  },
  {
    name: "error-refined-number",
    arguments: (w) => entropy(w, "--block-size", "100"),
  },
  {
    name: "error-refined-number-json",
    arguments: (w) => entropy(w, "--block-size", "100", "--format", "json"),
  },
  {
    name: "error-refined-number-md",
    arguments: (w) => entropy(w, "--block-size", "100", "--format", "md"),
  },
  {
    name: "error-refined-number-full-output",
    arguments: (w) =>
      entropy(w, "--block-size", "100", "--json", "--full-output"),
  },
  {
    name: "error-separator",
    arguments: (w) => entropy(w, "--", "--block-size"),
  },
  {
    name: "error-separator-before-help",
    arguments: (w) => entropy(w, "--json", "--", "--help"),
  },
  {
    name: "error-format-invalid",
    arguments: (w) => entropy(w, "--format", "bogus"),
  },
  { name: "error-format-missing", arguments: (w) => entropy(w, "--format") },
  {
    name: "error-delimited-without-columns",
    arguments: (w) => entropy(w, ...BLOCKS, "--format", "csv"),
  },
  {
    name: "error-jsonl-not-collection",
    arguments: (w) => entropy(w, ...BLOCKS, "--format", "jsonl"),
  },
  {
    name: "error-sensitive-output-value",
    arguments: (w) => [
      "inspect-web-network-capture",
      w.path("capture.har"),
      "--format",
      SENSITIVE,
      "--sensitive-value",
      SENSITIVE,
    ],
  },
  {
    name: "error-sensitive-positional",
    arguments: (w) => [
      "inspect-web-network-capture",
      w.path("capture.har"),
      "har",
      SENSITIVE,
      "--sensitive-value",
      SENSITIVE,
    ],
  },

  { name: "output-toon", arguments: (w) => entropy(w, ...SELECTION) },
  {
    name: "output-json",
    arguments: (w) => entropy(w, ...SELECTION, "--format", "json"),
  },
  {
    name: "output-json-switch",
    arguments: (w) => entropy(w, ...SELECTION, "--json"),
  },
  {
    name: "output-json-equals",
    arguments: (w) =>
      entropy(w, `--filter-output=${SELECTION[1]}`, "--format=json"),
  },
  {
    name: "output-yaml",
    arguments: (w) => entropy(w, ...SELECTION, "--format", "yaml"),
  },
  {
    name: "output-md",
    arguments: (w) => entropy(w, ...SELECTION, "--format", "md"),
  },
  {
    name: "output-csv",
    arguments: (w) =>
      entropy(
        w,
        ...BLOCKS,
        "--columns",
        "offset,length,entropy",
        "--format",
        "csv",
      ),
  },
  {
    name: "output-tsv",
    arguments: (w) =>
      entropy(w, ...BLOCKS, "--columns", "offset,entropy", "--format", "tsv"),
  },
  {
    name: "output-full-output",
    arguments: (w) => entropy(w, ...WINDOW, "--full-output"),
  },
  {
    name: "output-full-output-json",
    arguments: (w) => entropy(w, ...WINDOW, "--full-output", "--json"),
  },
  {
    name: "output-token-count",
    arguments: (w) => entropy(w, ...WINDOW, "--token-count"),
  },
  {
    name: "output-token-limit",
    arguments: (w) => entropy(w, ...SELECTION, "--token-limit", "5"),
  },
  {
    name: "output-token-offset",
    arguments: (w) =>
      entropy(w, ...SELECTION, "--token-limit", "5", "--token-offset", "5"),
  },
  {
    name: "output-timings",
    arguments: (w) => entropy(w, ...WINDOW, "--timings"),
  },
];

const SAME_OUTPUT: Readonly<Record<string, string>> = {
  "complete-bash-aliased-option-value": "complete-bash-after-separator",
  "complete-bash-boolean-before-subcommand": "complete-bash-after-separator",
  "discovery-help-over-schema": "help-contract-command",
  "discovery-llms-full-over-llms": "llms-full-command",
  "discovery-llms-over-help": "llms-command",
  "discovery-llms-over-version": "llms-command",
  "discovery-version-over-schema": "version",
  "help-after-unknown-command": "help-root",
  "help-completions-bare": "help-completions",
  "help-mcp-without-subcommand": "help-mcp",
  "help-root-bare": "help-root",
  "help-root-short": "help-root",
  "help-root-with-format": "help-root",
  "output-json-equals": "output-json",
  "output-json-switch": "output-json",
  "terminal-error-invalid-completion-shell": "error-invalid-completion-shell",
  "terminal-help-command": "help-contract-command",
  "terminal-help-root-bare": "help-root",
  "terminal-output-full-output": "output-full-output",
  "version-after-command": "version",
};
const goldenName = ({ name }: ParityCase): string => SAME_OUTPUT[name] ?? name;
const recordedOutput = (golden: string): string =>
  golden.slice(golden.indexOf("\n") + 1);

const ROOT_HELP_ROWS: ReadonlySet<string> = new Set([
  "address-to-file-offset",
  "build-reconstruction-obligation-ledger",
  "decompile",
  "inspect-byte-entropy",
  "setup",
  "xrefs",
]);
const ELIDED_ROWS = "  <registered command rows elided>";

const elideRootCommandRows = (stdout: string): string => {
  const lines = stdout.split("\n");
  const start = lines.indexOf("Commands:");
  if (start < 0) return stdout;
  const end = lines.indexOf("", start);
  const rows = lines.slice(start + 1, end);
  const parsed = rows.map((row) => /^ {2}(\S+)( +)\S/u.exec(row));
  expect(parsed.every((match) => match !== null)).toBe(true);
  const names = parsed.map((match) => match![1]!);
  expect(names).toEqual([...names].sort());
  const width = Math.max(...names.map((name) => name.length));
  for (const match of parsed)
    expect(match![1]!.length + match![2]!.length).toBe(width + 2);
  const kept: string[] = [];
  rows.forEach((row, index) => {
    if (ROOT_HELP_ROWS.has(names[index]!))
      kept.push(`  ${names[index]!}  ${row.slice(width + 4)}`);
    else if (kept.at(-1) !== ELIDED_ROWS) kept.push(ELIDED_ROWS);
  });
  return [...lines.slice(0, start + 1), ...kept, ...lines.slice(end)].join(
    "\n",
  );
};

const visible = (text: string): string =>
  text.replace(
    // oxlint-disable-next-line no-control-regex -- the completion protocol separates records with control bytes.
    /[\x00-\x08\x0b-\x1f\x7f]/gu,
    (character) =>
      `<0x${character.charCodeAt(0).toString(16).padStart(2, "0")}>`,
  );

const normalize = (text: string, workspace: TestWorkspace): string =>
  visible(
    text
      .split(workspace.root)
      .join("<workspace>")
      .split(`rea@${PRODUCT_IDENTITY.packageVersion}`)
      .join("rea@<version>")
      .replace(/^\d+\.\d+\.\d+(?:-[\w.]+)?\n$/u, (line) =>
        line === `${PRODUCT_IDENTITY.packageVersion}\n` ? "<version>\n" : line,
      )
      .split(`from ${PRODUCT_IDENTITY.packageVersion} to`)
      .join("from <version> to")
      .replace(/(duration"?:\s*"?)\d+ms/gu, "$1<ms>ms")
      .replace(/("command_ms":)\d+/gu, "$1<ms>"),
  );

const render = (
  testCase: ParityCase,
  workspace: TestWorkspace,
  result: { exitCode: number | null; stdout: string; stderr: string },
): string => {
  const command = testCase
    .arguments(workspace)
    .map((argument) =>
      argument === "" || /\s/u.test(argument)
        ? JSON.stringify(argument)
        : argument,
    );
  const stdout = result.stdout.startsWith(
    `rea@${PRODUCT_IDENTITY.packageVersion} `,
  )
    ? elideRootCommandRows(result.stdout)
    : result.stdout;
  return [
    `$ ${testCase.complete === undefined ? "" : `COMPLETE=${testCase.complete} `}rea ${command.join(" ")}`.trimEnd() +
      (testCase.terminal === true ? "  # stdout is a terminal" : ""),
    `exit: ${result.exitCode}`,
    "--- stdout",
    `${normalize(stdout, workspace)}<end>`,
    "--- stderr",
    `${normalize(result.stderr, workspace)}<end>`,
    "",
  ]
    .join("\n")
    .split(workspace.root)
    .join("<workspace>");
};

describe("CLI parity goldens", () => {
  let workspace: TestWorkspace;
  beforeAll(async () => {
    workspace = await createTestWorkspace("rea-cli-parity-");
    await workspace.write("sample.bin", SAMPLE);
    await workspace.write(
      `${UPDATE_CACHE}/incur/updates/${PRODUCT_IDENTITY.packageName}.json`,
      `${JSON.stringify({ registryKey: createHash("sha256").update("http://127.0.0.1:9/").digest("hex"), checkedAt: Date.now(), latest: NEWER_VERSION })}\n`,
    );
  });
  afterAll(async () => {
    await removeTestWorkspace(workspace.root);
  });

  cliTest(
    "inspects a literal flag-shaped filename after --",
    async ({ cli }) => {
      await workspace.write("--json", SAMPLE);
      const result = await cli.run({
        arguments: ["inspect-byte-entropy", "--format", "json", "--", "--json"],
        cwd: workspace.root,
      });
      expect(result.exitCode, result.stdout).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        operation: "inspect_byte_entropy",
        caller_input_path: "--json",
        normalized_result: { artifact: { bytes: SAMPLE.length } },
      });
    },
  );

  cliTest("every golden belongs to a case", async () => {
    const files = (await readdir(GOLDEN_DIRECTORY)).filter((file) =>
      file.endsWith(".txt"),
    );
    const cases = [...CASES, ...TERMINAL_CASES];
    const names = cases.map(({ name }) => name);
    const owners = names.filter((name) => !Object.hasOwn(SAME_OUTPUT, name));
    expect(names).toEqual(expect.arrayContaining(Object.keys(SAME_OUTPUT)));
    expect(owners).toEqual(expect.arrayContaining(Object.values(SAME_OUTPUT)));
    const expected = [...new Set(cases.map(goldenName))]
      .map((name) => `${name}.txt`)
      .sort();
    if (RECORD)
      expect(files.filter((file) => !expected.includes(file))).toEqual([]);
    else expect(files.sort()).toEqual(expected);
  });

  const check = async (testCase: ParityCase, cli: TestCli): Promise<void> => {
    const result = await cli.run({
      arguments: testCase.arguments(workspace),
      cwd: workspace.root,
      environment: {
        ...workspace.environment,
        ...testCase.environment?.(workspace),
        ...(testCase.complete === undefined
          ? {}
          : { COMPLETE: testCase.complete }),
      },
      ...(testCase.terminal === true ? { terminal: true } : {}),
    });
    const actual = render(testCase, workspace, result);
    const golden = new URL(`${goldenName(testCase)}.txt`, GOLDEN_DIRECTORY);
    if (goldenName(testCase) !== testCase.name) {
      if (!RECORD)
        expect(recordedOutput(actual)).toBe(
          recordedOutput(await readFile(golden, "utf8")),
        );
      return;
    }
    if (RECORD) {
      await mkdir(GOLDEN_DIRECTORY, { recursive: true });
      await writeFile(golden, actual, "utf8");
      return;
    }
    expect(actual).toBe(await readFile(golden, "utf8"));
  };

  cliTest.for(CASES)("$name", (testCase, { cli }) => check(testCase, cli));
  cliTest.skipIf(process.platform === "win32").for(TERMINAL_CASES)(
    "$name",
    (testCase, { cli }) => check(testCase, cli),
  );
});

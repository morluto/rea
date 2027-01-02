import { createCommandCli } from "../../support/cli/commandCli.js";
import { delimiter, resolve } from "node:path";
import { z } from "zod";
import { expect, it } from "vitest";

import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCliShell } from "../../../src/cli/cliShell.js";
import { createCliCompletions } from "../../../src/cli/completions.js";
import { formatCommandHelp } from "../../../src/cli/help.js";
import {
  completeWords,
  type CompletionShell,
} from "../../../src/cli/completionProtocol.js";
import { writeCommandStub } from "../../fixtures/shellStub.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const registry = () => {
  const cli = createCommandCli();
  registerCliCommand(cli, "instructions", {
    options: z.object({
      dryRun: z.boolean().optional(),
      noDryRun: z.string().optional(),
      procedure: z.string().optional(),
      provider: z.array(z.enum(["desktop_build", "other"])).default([]),
      labels: z.array(z.string()).optional(),
      fail_on: z.enum(["warning", "error"]).optional(),
      evidence_output: z.string().optional(),
      targetFormat: z.enum(["dos-com", "raw-binary"]).optional(),
    }),
    alias: { targetFormat: "f" },
    run: () => {
      throw new Error("Completion must not execute a command");
    },
  });
  return cli;
};
const completionOutput = (
  shell: CompletionShell,
  words: string[],
  index = words.length - 1,
  transport: Readonly<NodeJS.ProcessEnv> = {},
) => {
  let text = "";
  const callback = createCliCompletions(registry(), {
    ...transport,
    COMPLETE: shell,
    _COMPLETE_INDEX: String(index),
  });
  expect(
    callback.complete(["--", ...words], {
      stdout: (value) => {
        text += value;
      },
    }),
  ).toBe(true);
  return text;
};
const complete = (words: string[], index = words.length - 1) => {
  const text = completionOutput("bash", words, index);
  return text === ""
    ? []
    : text
        .split("\v")
        .map((value) => (value.endsWith("\x01") ? value.slice(0, -1) : value));
};

const completeInstructions = (...words: string[]) =>
  complete(["rea", "instructions", ...words]);

const completeBash = (
  line: string,
  fragment: string,
  words: readonly string[],
  index = words.length,
) =>
  completionOutput("bash", ["rea", ...words], index, {
    _COMPLETE_BASH_LINE: `rea ${line}`,
    _COMPLETE_BASH_FRAGMENT: fragment,
  });

it("suggests finite input choices without offering transformed output", () => {
  const options = z.object({
    mode: z.union([z.literal(["one", "two"]), z.enum(["two", "three"])]),
    source: z
      .enum(["upper", "lower"])
      .transform(() => "result" as const)
      .pipe(z.literal("result")),
    mapped: z.transform(() => "internal" as const).pipe(z.literal("internal")),
    free: z.union([z.literal("default"), z.string()]),
  });
  const commands = new Map([["choose", { options }]]);
  const choices = (flag: string) =>
    completeWords(commands, ["choose", flag, ""], 2, {
      schema: z.object({}),
    }).map(({ value }) => value);
  expect(choices("--mode")).toEqual(["one", "two", "three"]);
  expect(choices("--source")).toEqual(["upper", "lower"]);
  expect(choices("--free")).toEqual([]);
  expect(choices("--mapped")).toEqual([]);
  const help = formatCommandHelp("choose", { options });
  expect(help).toContain("--mode <one|two|three>");
  expect(help).toContain("--source <upper|lower>");
  expect(help).not.toContain("result");
});

it("resolves enabled builtin scopes in the same tree as registered commands", () => {
  expect(complete(["rea", "mcp", "d"])).toEqual(["doctor"]);
  expect(complete(["rea", "mcp"], 2)).toEqual(["add", "doctor"]);
  expect(complete(["rea", ""])).toEqual(["instructions", "mcp", "completions"]);
  expect(complete(["rea", "completions", "b"])).toEqual(["bash"]);
  expect(complete(["rea", "mcp", "add", "--c"])).toEqual(["--command"]);
});

it("offers mcp add --agent client IDs and aliases", () => {
  const add = ["rea", "mcp", "add"];
  const values = complete([...add, "--agent", ""]);
  expect(values).toEqual(
    expect.arrayContaining([
      "antigravity",
      "claude-code",
      "claude-desktop",
      "github-copilot-cli",
      "kilo-code",
      "gemini",
      "kilocode",
    ]),
  );
  expect(values).not.toContain("claude_code");
  expect(complete([...add, "--agent", "clau"])).toEqual([
    "claude-code",
    "claude-desktop",
  ]);
  expect(complete([...add, "--agent=clau"])).toEqual([
    "--agent=claude-code",
    "--agent=claude-desktop",
  ]);
  expect(
    completionOutput("zsh", [...add, "--agent", "clau"]).split("\n"),
  ).toEqual(expect.arrayContaining(["claude-code", "claude-desktop"]));
});

it("offers only document formats for mcp add", () => {
  const add = ["rea", "mcp", "add"];
  const formats = ["toon", "json", "yaml", "md"];
  expect(complete([...add, "--format", ""])).toEqual(formats);
  expect(complete([...add, "--format="])).toEqual(
    formats.map((format) => `--format=${format}`),
  );
  expect(
    completeBash("mcp add --format=c", "c", [
      "mcp",
      "add",
      "--format",
      "=",
      "c",
    ]),
  ).toBe("");
  expect(complete([...add, "--filter-output", "clients", "--col"])).toEqual([]);
  expect(complete([...add, "--fi"])).toEqual(["--filter-output"]);
  expect(completeInstructions("--col")).toEqual(["--columns"]);
  expect(completeInstructions("--format=c")).toEqual(["--format=csv"]);
});

it.for([
  { args: ["--llms"] },
  { args: ["--llms-full"] },
  { args: ["--version"] },
  { args: ["--schema"] },
  { args: ["instructions", "--schema"] },
  { args: ["mcp", "add", "--llms-full"] },
  { args: ["mcp", "add", "--help"] },
  { args: ["mcp", "add", "-h"] },
  { args: ["mcp", "add", "--schema", "--help"] },
  { args: ["mcp", "add", "--version"] },
])("completes only document formats for $args", ({ args }) => {
  const before = ["rea", ...args];
  const formats = ["toon", "json", "yaml", "md", "jsonl"];
  expect(complete([...before, "--format", ""])).toEqual(formats);
  expect(complete([...before, "--format="])).toEqual(
    formats.map((format) => `--format=${format}`),
  );
  expect(complete([...before, "--col"])).toEqual([]);
});

it("distinguishes discovery flags from values and registration reports", () => {
  expect(completeInstructions("--procedure", "--schema", "--col")).toEqual([
    "--columns",
  ]);
  expect(
    completeInstructions("--filter-output", "--llms", "--format=c"),
  ).toEqual(["--format=csv"]);
  expect(complete(["rea", "mcp", "add", "--schema", "--format=jsonl"])).toEqual(
    [],
  );
});

it("uses canonical global flag metadata and retains command options and enum hints", () => {
  expect(completeInstructions("--", "--he")).toEqual([]);
  expect(completeInstructions("--he")).toEqual(["--help"]);
  expect(completeInstructions("--for")).toEqual(["--format"]);
  expect(completeInstructions("--tok")).toEqual(
    expect.arrayContaining([
      "--token-count",
      "--token-limit",
      "--token-offset",
    ]),
  );
  expect(completeInstructions("--proc")).toEqual(["--procedure"]);
  expect(completeInstructions("--target-format", "--he")).toEqual(["--help"]);
  expect(completeInstructions("--target-format", "")).toEqual([
    "dos-com",
    "raw-binary",
  ]);
  expect(complete(["rea", "mcp", "doctor", "--format", ""])).toEqual([
    "toon",
    "json",
    "yaml",
    "md",
    "jsonl",
  ]);
  expect(complete(["rea", "mcp", "doctor", "--t"])).toEqual(["--timings"]);
  expect(complete(["rea", "mcp", "doctor", "-h"])).toEqual(["-h"]);
  expect(complete(["rea", "--filter-output", "mcp", ""])).toEqual([
    "instructions",
    "mcp",
    "completions",
  ]);
  expect(completeInstructions("--")).not.toContain("--incur-update-check");
  expect(completeInstructions("--")).not.toContain("--mcp");
});

it("completes canonical and legacy underscore-key options", () => {
  const command = ["rea", "instructions"];
  for (const flag of ["--fail-on", "--fail_on"]) {
    expect(complete([...command, flag, "w"])).toEqual(["warning"]);
    expect(complete([...command, `${flag}=w`])).toEqual([`${flag}=warning`]);
  }
  expect(complete([...command, "--fail"])).toEqual(["--fail-on"]);
  expect(complete([...command, "--evidence"])).toEqual(["--evidence_output"]);
});

it("completes one enum value per occurrence of a repeatable option", () => {
  expect(completeInstructions("--provider", "")).toEqual([
    "desktop_build",
    "other",
  ]);
  expect(completeInstructions("--provider", "desk")).toEqual(["desktop_build"]);
  expect(completeInstructions("--provider=other", "--provider=desk")).toEqual([
    "--provider=desktop_build",
  ]);
  expect(
    completeBash("instructions --provider=desk", "desk", [
      "instructions",
      "--provider",
      "=",
      "desk",
    ]),
  ).toBe("desktop_build");
  expect(completeInstructions("--provider=desk=more")).toEqual([]);
  expect(completeInstructions("--labels=desk")).toEqual([]);
});

it("distinguishes enum flags from values consumed by a previous option", () => {
  for (const flag of ["--target-format", "-f"]) {
    expect(completeInstructions("--procedure", flag, "r")).toEqual([]);
    expect(completeInstructions("--procedure", flag, flag, "r")).toEqual([
      "raw-binary",
    ]);
  }
});

it.each(["--help", "-h", "--timings", "--format=json", "--format", "--"])(
  "keeps %s when it belongs to a command option",
  (value) => {
    expect(
      completeInstructions("--procedure", value, "--target-format", "r"),
    ).toEqual(["raw-binary"]);
    expect(
      completeInstructions("--procedure", value, "--target-format=r"),
    ).toEqual(["--target-format=raw-binary"]);
  },
);

it("only offers format names for a pending --format value", () => {
  const formats = (value: string) =>
    complete(["rea", "mcp", "doctor", "--format", value]);
  expect(formats("--j")).toEqual([]);
  expect(formats("-")).toEqual([]);
  expect(formats("--format=j")).toEqual([]);
  expect(formats("")).toEqual(["toon", "json", "yaml", "md", "jsonl"]);
  expect(formats("j")).toEqual(["json", "jsonl"]);
});

it("does not offer output formats after --format was consumed as text", () => {
  expect(completeInstructions("--procedure", "--format", "j")).toEqual([]);
  expect(completeInstructions("--format", "j")).toEqual(["json", "jsonl"]);
});

it("still removes actual global options before resolving the pending flag", () => {
  expect(
    complete([
      "rea",
      "--format",
      "json",
      "instructions",
      "--help",
      "--target-format",
      "r",
    ]),
  ).toEqual(["raw-binary"]);
  expect(
    completeInstructions(
      "--format",
      "json",
      "--timings",
      "--target-format",
      "r",
    ),
  ).toEqual(["raw-binary"]);
});

it.for(["zsh", "fish"] as const)(
  "signals %s filename fallback only after a terminator",
  (shell) => {
    const words = ["rea", "instructions", "--", "--nonexistent"];
    const transport = {
      [`_COMPLETE_${shell.toUpperCase()}_FILE_FALLBACK`]: "1",
    };
    expect(completionOutput(shell, words)).toBe("");
    expect(completionOutput(shell, words, 3, transport)).toBe(
      ":rea-file-fallback",
    );
    expect(
      completionOutput(
        shell,
        ["rea", "instructions", "--procedure", "--", "--format=j"],
        4,
        transport,
      ),
    ).toBe("--format=json\n--format=jsonl");
  },
);

it("completes whole-word inline values with their option spelling", () => {
  expect(
    JSON.parse(
      completionOutput("nushell", ["rea", "instructions", "--format=j"]),
    ),
  ).toEqual([{ value: "--format=json" }, { value: "--format=jsonl" }]);
  expect(completeInstructions("--target-format=")).toEqual([
    "--target-format=dos-com",
    "--target-format=raw-binary",
  ]);
  expect(completeInstructions("--targetFormat=r")).toEqual([]);
  expect(completeInstructions("-f", "r")).toEqual(["raw-binary"]);
  expect(completeInstructions("-f=r")).toEqual([]);
  expect(completeInstructions("example.f", "--target-format=r")).toEqual([
    "--target-format=raw-binary",
  ]);
  expect(completeInstructions("--no-dry-run", "--target-format=r")).toEqual([
    "--target-format=raw-binary",
  ]);
  expect(
    completeInstructions("example.bin", "--procedure", "--target-format=r"),
  ).toEqual([]);
  expect(
    completeInstructions("--procedure", "--target-format", "--target-format=r"),
  ).toEqual(["--target-format=raw-binary"]);
  for (const word of [
    "--unknown=j",
    "--procedure=j",
    "--help=t",
    "--format=j=",
  ])
    expect(completeInstructions(word)).toEqual([]);
  expect(completeInstructions("--", "--format=j")).toEqual([]);
  expect(
    JSON.parse(
      completionOutput("nushell", [
        "rea",
        "instructions",
        "--filter-output",
        "--format=j",
      ]),
    ),
  ).toEqual([]);
});

it("signals native Nushell fallback after the end-of-options marker", () => {
  expect(
    completionOutput("nushell", ["rea", "instructions", "--", "sam"]),
  ).toBe("null");
  expect(
    JSON.parse(
      completionOutput("nushell", [
        "rea",
        "instructions",
        "--procedure",
        "--",
        "--format=j",
      ]),
    ),
  ).toEqual([{ value: "--format=json" }, { value: "--format=jsonl" }]);
});

it.each([
  ["mcp doctor --hel", "", ["mcp", "doctor", "--hel"], "--help"],
  ["mcp doctor --format=y", "y", ["mcp", "doctor", "--format=yZZ"], "yaml"],
  [
    "mcp doctor --format=y",
    "--format=y",
    ["mcp", "doctor", "--format=yZZ"],
    "--format=yaml",
  ],
  ["mcp d", "d", ["mcp", "dZZ"], "doctor"],
  ["mcp doctor --hel", "--hel", ["mcp", "doctor", "--helZZ"], "--help"],
  ["mcp doctor --format y", "y", ["mcp", "doctor", "--format", "yZZ"], "yaml"],
  [
    "mcp doctor --format=y",
    "y",
    ["mcp", "doctor", "--format", "=", "yZZ"],
    "yaml",
  ],
])(
  "completes only the Bash text through the cursor in %s",
  (line, fragment, words, expected) => {
    expect(completeBash(line, fragment, words)).toBe(expected);
  },
);

it("preserves command scope and the replacement fragment in Bash inline words", () => {
  expect(
    completeBash("--filter-output=mcp instructions --target-format=r", "r", [
      "--filter-output",
      "=",
      "mcp",
      "instructions",
      "--target-format",
      "=",
      "r",
    ]),
  ).toBe("raw-binary");
  expect(
    completeBash("--filter-output=instructions mcp doctor --format=c", "c", [
      "--filter-output",
      "=",
      "instructions",
      "mcp",
      "doctor",
      "--format",
      "=",
      "c",
    ]),
  ).toBe("");
  expect(
    completeBash("instructions --filter-output=--format=y", "y", [
      "instructions",
      "--filter-output",
      "=",
      "--format",
      "=",
      "y",
    ]),
  ).toBe("");
  expect(
    completeBash("instructions --target-format=", "", [
      "instructions",
      "--target-format",
      "=",
    ]),
  ).toBe("dos-com\vraw-binary");
  expect(
    completeBash("instructions --target-format = r", "r", [
      "instructions",
      "--target-format",
      "=",
      "r",
    ]),
  ).toBe("");
  expect(
    completeBash(
      "--filter-output /tmp/word instructions --target-format=r",
      "r",
      [
        "--filter-output",
        "C:/Temp/word",
        "instructions",
        "--target-format",
        "=",
        "r",
      ],
    ),
  ).toBe("");
  expect(
    completeBash("providers \u00a0--he", "\u00a0--he", [
      "providers",
      "\u00a0--he",
    ]),
  ).toBe("");
});

it.each([
  [
    'instructions --provider="desk',
    "desk",
    ["instructions", "--provider", "=", '"desk'],
    "desktop_build",
  ],
  ["providers --format 'y", "y", ["providers", "--format", "'y"], "yaml"],
  [
    'providers --format="',
    "",
    ["providers", "--format", "=", '"'],
    "toon\vjson\vyaml\vmd\vjsonl\vcsv\vtsv",
  ],
  [
    'instructions --procedure "--format=y',
    "--format=y",
    ["instructions", "--procedure", '"--format=y'],
    "",
  ],
  ['providers --format=j"s', "s", ["providers", "--format", "=", 'j"s'], ""],
  [
    "providers --filter-output foo=--format=j",
    "j",
    ["providers", "--filter-output", "foo", "=", "--format", "=", "j"],
    "",
  ],
  [
    "--filter-output foo:providers mcp doctor --format c",
    "c",
    [
      "--filter-output",
      "foo",
      ":",
      "providers",
      "mcp",
      "doctor",
      "--format",
      "c",
    ],
    "",
  ],
  [
    "providers --format=j",
    "j",
    ["providers", "--format", "=", "j"],
    "json\vjsonl",
  ],
  ["providers --format j", "j", ["providers", "--format", "j"], "json\vjsonl"],
  [
    "instructions>/dev/null --target-format=r",
    "r",
    ["instructions", ">", "/dev/null", "--target-format", "=", "r"],
    "raw-binary",
  ],
] as const)(
  "preserves Bash word boundaries in %s",
  (line, fragment, words, expected) => {
    expect(completeBash(line, fragment, words)).toBe(expected);
  },
);

it("does not suggest flags inside a spaced Bash filter value", () => {
  const line = "providers --filter-output --he";
  expect(
    completeBash(line, "--he", ["providers", "--filter-output", "--hello"]),
  ).toBe("");
  expect(
    completeBash(
      line,
      "--he",
      ["providers", "--filter-output", "--he", ":", "llo"],
      4,
    ),
  ).toBe("");
});

it("offers Bash enum values when the cursor is just after the equals sign", () => {
  expect(
    completeBash("providers --format=", "", ["providers", "--format=y"]),
  ).toBe("toon\vjson\vyaml\vmd\vjsonl\vcsv\vtsv");
  expect(
    completeBash("providers --format=", "", [
      "providers",
      "--format",
      "=",
      "y",
    ]),
  ).toBe("toon\vjson\vyaml\vmd\vjsonl\vcsv\vtsv");
});

it("serves the Bash script through both public generation routes", async () => {
  const ordinary = await serveInProcessCli(createCommandCli(), [
    "completions",
    "bash",
  ]);
  const protocol = await serveInProcessCli(
    createCliShell({
      selectedEnvironment: { COMPLETE: "bash" },
      registrations: [],
    }),
    [],
  );
  expect(ordinary.exitCode).toBe(0);
  expect(ordinary.stdout).toContain('export COMPLETE="bash"');
  expect(protocol.exitCode).toBe(0);
  expect(protocol.stdout.trimEnd()).toBe(ordinary.stdout.trimEnd());

  const help = await serveInProcessCli(createCommandCli(), [
    "completions",
    "bash",
    "--help",
  ]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("Usage: rea completions");
  expect(help.stdout).not.toContain('export COMPLETE="bash"');
});

it("refuses a second shell", async () => {
  const reply = await serveInProcessCli(createCommandCli(), [
    "completions",
    "bash",
    "fish",
  ]);
  expect(reply.exitCode).toBe(1);
  expect(reply.stdout).toContain("completions expects exactly one shell");
});

workspaceCliTest(
  "honors structured output for completion argument errors",
  async ({ processes, workspace }) => {
    const run = (args: string[]) =>
      processes.run(process.execPath, [resolve("scripts/rea.mjs"), ...args], {
        env: { ...process.env, ...workspace.environment },
      });

    for (const args of [
      ["--json", "completions", "bogus"],
      ["completions", "bogus", "--json"],
    ]) {
      const reply = await run(args);
      expect(reply.exitCode).toBe(1);
      expect(reply.stderr).toBe("");
      expect(JSON.parse(reply.stdout)).toEqual({
        code: "INVALID_SHELL",
        message: "Unknown shell 'bogus'. Supported: bash, fish, nushell, zsh",
      });
    }

    const missing = await run(["completions", "--schema", "--json"]);
    expect(missing.exitCode, missing.stderr).toBe(1);
    const failure = {
      code: "PARSE_ERROR",
      message: expect.stringContaining("rea completions --help"),
    };
    expect(JSON.parse(missing.stdout)).toMatchObject(failure);
    const prefixed = await run([
      "rea",
      "completions",
      "--schema",
      "--json",
      "--full-output",
    ]);
    expect(prefixed.exitCode, prefixed.stderr).toBe(1);
    expect(JSON.parse(prefixed.stdout)).toMatchObject({
      ok: false,
      error: failure,
      meta: { command: "rea completions" },
    });

    const extraShell = await run(["completions", "bash", "fish", "--json"]);
    expect(extraShell.exitCode).toBe(1);
    expect(extraShell.stderr).toBe("");
    expect(JSON.parse(extraShell.stdout)).toMatchObject({
      code: "PARSE_ERROR",
    });

    const lines = await run(["completions", "bogus", "--format", "jsonl"]);
    expect(lines.exitCode).toBe(1);
    expect(lines.stderr).toBe("");
    expect(JSON.parse(lines.stdout)).toMatchObject({
      type: "error",
      ok: false,
      result: { code: "INVALID_SHELL" },
    });

    const script = await run(["completions", "bash"]);
    expect(script.exitCode).toBe(0);
    expect(script.stderr).toBe("");
    expect(script.stdout).toContain('export COMPLETE="bash"');
  },
);

workspaceCliTest(
  "explains zsh completion initialization in public help",
  async ({ processes, workspace }) => {
    const environment = {
      ...process.env,
      ...workspace.environment,
      REA_LOG_LEVEL: "silent",
      REA_TEST_NODE: process.execPath,
      REA_TEST_DISPATCHER: resolve("scripts/rea.mjs"),
    };
    for (const arguments_ of [
      ["completions", "--help"],
      ["completions"],
      ["completions", "--schema", "--help"],
    ]) {
      const help = await processes.run(
        process.execPath,
        [resolve("scripts/rea.mjs"), ...arguments_],
        { env: environment },
      );
      expect(help.exitCode, help.stderr).toBe(0);
      expect(help.stdout).toContain(
        "initialize completion with `autoload -Uz compinit; compinit` before evaluating the zsh hook",
      );
    }
  },
);

workspaceCliTest.skipIf(process.platform !== "darwin")(
  "registers zsh completion after compinit",
  async ({ processes, workspace }) => {
    const environment = {
      ...process.env,
      ...workspace.environment,
      REA_LOG_LEVEL: "silent",
      REA_TEST_NODE: process.execPath,
      REA_TEST_DISPATCHER: resolve("scripts/rea.mjs"),
    };
    const result = await processes.run(
      "zsh",
      [
        "-f",
        "-c",
        `
rea() { "$REA_TEST_NODE" "$REA_TEST_DISPATCHER" "$@"; }
autoload -Uz compinit
compinit -i -D
eval "$(rea completions zsh)" || exit
print -r -- "association=\${+_comps[rea]}"
`,
      ],
      { env: environment },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("association=1\n");
  },
);

workspaceCliTest.skipIf(process.platform === "win32")(
  "uses native Zsh filename completion only when no REA suggestion matches",
  async ({ processes, workspace, skip }) => {
    try {
      const version = await processes.run("zsh", ["--version"]);
      expect(version.exitCode, version.stderr).toBe(0);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        skip("Zsh is not installed");
      throw cause;
    }

    await Promise.all([
      workspace.write("sample file.txt", ""),
      workspace.write("yarrow.txt", ""),
      workspace.write("inspect-byte-entry.txt", ""),
      workspace.write("--nonexistent-file.txt", ""),
      workspace.write(
        "completion.zsh",
        `
rea() { "$REA_TEST_NODE" "$REA_TEST_DISPATCHER" "$@"; }
autoload -Uz compinit
compinit -i -D
hook=$(rea completions zsh) && eval "$hook" || exit 1
report_completion() {
  local -a tokens=( "\${(@Q)\${(z)BUFFER}}" )
  print -r -- "REA_TAB:\${(j:|:)tokens}:END"
  BUFFER=''
  zle accept-line
}
zle -N report_completion
bindkey -e
bindkey '^X' report_completion
PS1='rea-test-ready> '
RPS1=''
`,
      ),
    ]);

    const result = await processes.run(
      "zsh",
      [
        "-f",
        "-c",
        `
zmodload zsh/zpty || exit 1
zpty rea_session zsh -f || exit 1
trap 'zpty -d rea_session' EXIT
zpty -w rea_session 'source ./completion.zsh'
zpty -r rea_session output '*rea-test-ready> ' || exit 1
for input in "$@"; do
  # Tab completes, then Ctrl-X reports the parsed line without running it.
  zpty -w -n rea_session "$input"$'\\t\\x18'
  zpty -r rea_session output '*REA_TAB:*:END' || exit 1
  print -r -- "\${\${output##*REA_TAB:}%:END}"
done
`,
        "zsh",
        "rea inspect-byte-entropy sam",
        "rea inspect-byte-entropy --format y",
        "rea inspect-byte-entropy --for\ty",
        "rea inspect-byte-ent",
        "rea inspect-byte-entropy --nonexistent",
        "rea instructions --procedure -- --nonexistent",
        "rea inspect-byte-entropy -- --nonexistent",
      ],
      {
        cwd: workspace.root,
        env: {
          ...process.env,
          ...workspace.environment,
          TERM: "xterm",
          REA_LOG_LEVEL: "silent",
          REA_TEST_NODE: process.execPath,
          REA_TEST_DISPATCHER: resolve("scripts/rea.mjs"),
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      "rea|inspect-byte-entropy|sample file.txt",
      "rea|inspect-byte-entropy|--format|yaml",
      "rea|inspect-byte-entropy|--format|yaml",
      "rea|inspect-byte-entropy",
      "rea|inspect-byte-entropy|--nonexistent",
      "rea|instructions|--procedure|--|--nonexistent",
      "rea|inspect-byte-entropy|--|--nonexistent-file.txt",
    ]);
  },
);

workspaceCliTest.skipIf(process.platform === "win32")(
  "runs generated Bash completion with valid MCP scope and incomplete global values through the public launcher",
  async ({ processes, workspace }) => {
    const result = await processes.run(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        `
rea() { "$REA_TEST_NODE" "$REA_TEST_DISPATCHER" "$@"; }
eval "$(rea completions bash)" || exit
COMP_WORDS=(rea mcp "")
COMP_CWORD=2
_incur_complete_rea || exit
printf 'mcp=%s\\n' "\${COMPREPLY[*]}"
COMP_WORDS=(rea instructions --format "")
COMP_CWORD=3
_incur_complete_rea || exit
printf 'format=%s\\n' "\${COMPREPLY[*]}"
COMP_LINE='rea instructions --format=j'
COMP_POINT=\${#COMP_LINE}
COMP_WORDS=(rea instructions --format = j)
COMP_CWORD=4
_incur_complete_rea rea j = || exit
printf 'inline=%s\\n' "\${COMPREPLY[*]}"
COMP_LINE='rea instructions --format='
COMP_POINT=\${#COMP_LINE}
COMP_WORDS=(rea instructions --format =)
COMP_CWORD=3
_incur_complete_rea rea '' --format || exit
printf 'empty-inline=%s\\n' "\${COMPREPLY[*]}"
COMP_LINE='rea instructions --format = j'
COMP_POINT=\${#COMP_LINE}
COMP_WORDS=(rea instructions --format = j)
COMP_CWORD=4
_incur_complete_rea rea j = || exit
printf 'separate-equals=%s\\n' "\${COMPREPLY[*]}"
COMP_LINE='rea mcp dZZ'
COMP_POINT=9
COMP_WORDS=(rea mcp dZZ)
COMP_CWORD=2
_incur_complete_rea rea d mcp || exit
printf 'cursor=%s\\n' "\${COMPREPLY[*]}"
COMP_LINE='rea mcp doctor --'
COMP_POINT=\${#COMP_LINE}
COMP_WORDS=(rea mcp doctor --)
COMP_CWORD=3
_incur_complete_rea || exit
printf 'doctor=%s\\n' "\${COMPREPLY[*]}"
`,
      ],
      {
        env: {
          ...process.env,
          ...workspace.environment,
          REA_LOG_LEVEL: "silent",
          REA_TEST_NODE: process.execPath,
          REA_TEST_DISPATCHER: resolve("scripts/rea.mjs"),
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("mcp=add doctor\n");
    expect(result.stdout).toContain("format=toon json yaml md jsonl csv tsv\n");
    expect(result.stdout).toContain("inline=json jsonl\n");
    expect(result.stdout).toContain(
      "empty-inline=toon json yaml md jsonl csv tsv\n",
    );
    expect(result.stdout).toContain("separate-equals=\n");
    expect(result.stdout).toContain("cursor=doctor\n");
    expect(result.stdout).toContain(
      "doctor=--format --json --full-output --help --timings\n",
    );
  },
);

workspaceCliTest.skipIf(process.platform === "win32")(
  "falls back to filenames in Fish without mixing them into explicit candidates",
  async ({ processes, workspace, skip }) => {
    try {
      const version = await processes.run("fish", ["--version"]);
      expect(version.exitCode, version.stderr).toBe(0);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        skip("Fish is not installed");
      throw cause;
    }

    for (const path of [
      "sample file.txt",
      "yaml-backup",
      "inspect-byte-entropy-draft",
      "--nonexistent-file.txt",
      "--nonexistent second.txt",
      "--nonexistent-dir/example",
      "--help",
    ])
      await workspace.write(path, "fixture");
    const result = await processes.run(
      "fish",
      [
        "--no-config",
        "-c",
        `
function rea
    "$REA_TEST_NODE" "$REA_TEST_DISPATCHER" $argv
end
rea completions fish | source; or exit 1
printf 'path=%s\n' (complete -C 'rea inspect-byte-entropy sam')
printf 'format=%s\n' (complete -C 'rea inspect-byte-entropy --format y')
printf 'unmatched=%s\n' (complete -C 'rea inspect-byte-entropy --nonexistent')
printf 'value=%s\n' (complete -C 'rea instructions --procedure -- --nonexistent')
printf 'terminated=%s\n' (complete -C 'rea inspect-byte-entropy -- --nonexistent')
printf 'empty=%s\n' (complete -C 'rea inspect-byte-entropy -- ' | string match -- '--help')
complete -C 'rea inspect-byte-ent'
`,
      ],
      {
        cwd: workspace.root,
        env: {
          ...process.env,
          ...workspace.environment,
          REA_LOG_LEVEL: "silent",
          REA_TEST_NODE: process.execPath,
          REA_TEST_DISPATCHER: resolve("scripts/rea.mjs"),
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("path=sample file.txt\n");
    expect(result.stdout).toContain("format=yaml\n");
    expect(result.stdout).toContain("unmatched=\n");
    expect(result.stdout).toContain("value=\n");
    expect(result.stdout).toContain("terminated=--nonexistent-file.txt\n");
    expect(result.stdout).toContain("terminated=--nonexistent second.txt\n");
    expect(result.stdout).toContain("terminated=--nonexistent-dir/\n");
    expect(result.stdout).toContain("empty=--help\n");
    expect(result.stdout).toContain("inspect-byte-entropy\t");
    expect(result.stdout).not.toContain("yaml-backup");
    expect(result.stdout).not.toContain("inspect-byte-entropy-draft");
  },
);

workspaceCliTest.skipIf(process.platform === "win32")(
  "falls back to native filenames in Nushell without mixing them into explicit candidates",
  async ({ processes, workspace, skip }) => {
    try {
      const version = await processes.run("nu", ["--version"]);
      expect(version.exitCode, version.stderr).toBe(0);
      const [major, minor = 0] = version.stdout.trim().split(".").map(Number);
      if (major === 0 && minor < 118)
        skip("This test uses the Nushell 0.118 commandline completion API");
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        skip("Nushell is not installed");
      throw cause;
    }

    const launcher = resolve("scripts/rea.mjs");
    const hook = await processes.run(process.execPath, [
      launcher,
      "completions",
      "nushell",
    ]);
    expect(hook.exitCode, hook.stderr).toBe(0);
    await writeCommandStub(
      workspace.path("rea"),
      '#!/bin/sh\nexec "$REA_TEST_NODE" "$REA_TEST_DISPATCHER" "$@"\n',
    );
    for (const path of [
      "sample file.txt",
      "inspect-byte-entropy-draft",
      "--format=yaml-backup",
      "--nonexistent-fixture",
    ])
      await workspace.write(path, "fixture");

    const result = await processes.run(
      "nu",
      [
        "--no-config-file",
        "-c",
        `${hook.stdout}
$env.config.completions.external.enable = true
$env.config.completions.external.completer = $_incur_complete_rea
{
  path: ('rea inspect-byte-entropy sam' | commandline complete),
  after_options: ('rea inspect-byte-entropy -- sam' | commandline complete),
  dash_after_options: ('rea inspect-byte-entropy -- --nonexistent' | commandline complete),
  command: ('rea inspect-byte-ent' | commandline complete),
  format: ('rea inspect-byte-entropy --format=y' | commandline complete),
  flag: ('rea inspect-byte-entropy --nonexistent' | commandline complete)
} | to json --raw
`,
      ],
      {
        cwd: workspace.root,
        env: {
          ...process.env,
          ...workspace.environment,
          PATH: [workspace.root, process.env.PATH].join(delimiter),
          REA_LOG_LEVEL: "silent",
          REA_TEST_NODE: process.execPath,
          REA_TEST_DISPATCHER: launcher,
        },
      },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      path: ["`sample file.txt`"],
      after_options: ["`sample file.txt`"],
      dash_after_options: ["`--nonexistent-fixture`"],
      command: ["inspect-byte-entropy"],
      format: ["--format=yaml"],
      flag: [],
    });
  },
);

it("defaults an omitted cursor to the last word and rejects malformed indices", () => {
  const words = ["rea", "mcp", "d"];
  const invoke = (input: string[], cursor?: string) => {
    const callback = createCliCompletions(registry(), {
      COMPLETE: "bash",
      ...(cursor === undefined ? {} : { _COMPLETE_INDEX: cursor }),
    });
    let text = "";
    callback.complete(["--", ...input], {
      stdout: (value) => {
        text += value;
      },
    });
    return text;
  };
  expect(complete(words)).toEqual(["doctor"]);
  expect(invoke(words)).toBe(completionOutput("bash", words, 2));
  expect(invoke([""], "")).toBe("");
  for (const cursor of ["2e0", " 2 ", "0x2"])
    expect(invoke(words, cursor)).toBe("");
});
